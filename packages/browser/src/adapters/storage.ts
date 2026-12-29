import { type IStorage, InnerLog } from '@shipbook/core';

const ASIDE_KEY = 'shipbook.aside.';

interface Item {
  id?: number;
  arrayKey: string;
  // Tells whether an item that was put aside is in the database too.
  uid?: string;
  data: object;
}

/**
 * Browser storage adapter using IndexedDB for efficient large-scale storage
 * Gracefully handles all errors to never crash the host application
 */
class BrowserStorage implements IStorage {
  private dbName = 'ShipbookDB';
  private version = 2;
  private db: IDBDatabase | null = null;
  private initPromise: Promise<void> | null = null;
  private initFailed = false;
  private left = false;
  private readonly pageId = Math.random().toString(36).slice(2);
  private count = 0;
  // The items each transaction saves or deletes, until it is done.
  private unfinished = new Map<IDBTransaction, Item[]>();

  // Store name - only need one for arrays
  private readonly ARRAY_STORE = 'arrays';

  constructor() {
    // A server imports the SDK too, to render the page.
    if (typeof document === 'undefined') return;
    window.addEventListener('pagehide', () => {
      this.left = true;
      // A page that ends never learns which of them went through; the next page finds out.
      this.unfinished.forEach(items => this.putAside(items));
      this.unfinished.clear();
    });
    window.addEventListener('pageshow', () => { this.left = false; });
  }

  // In localStorage, which is written at once: an IndexedDB transaction does not outlive its page.
  private putAside(items: Item[]): boolean {
    try {
      // A name for each time, since another tab may write at the same moment.
      const name = `${ASIDE_KEY}${Date.now()}.${String(this.count++).padStart(9, '0')}.${this.pageId}`;
      localStorage.setItem(name, JSON.stringify(items));
      return true;
    } catch (error) {
      InnerLog.e('putAside error', error);
      return false;
    }
  }

  private asideNames(): string[] {
    try {
      return Object.keys(localStorage).filter(name => name.startsWith(ASIDE_KEY)).sort();
    } catch {
      return [];
    }
  }

  private readAside(names: string[]): Item[] {
    return names.flatMap(name => JSON.parse(localStorage.getItem(name) ?? '[]') as Item[]);
  }

  // Puts what was put aside behind what is in the database, without the items that are there already.
  private async restoreAside(db: IDBDatabase): Promise<void> {
    const names = this.asideNames();
    if (!names.length) return;
    try {
      const tx = db.transaction([this.ARRAY_STORE], 'readwrite');
      const store = tx.objectStore(this.ARRAY_STORE);
      tx.oncomplete = () => names.forEach(name => localStorage.removeItem(name));
      const stored = new Set((await this.promisifyRequest<Item[]>(store.getAll())).map(({ uid }) => uid));
      this.readAside(names).filter(({ uid }) => !stored.has(uid)).forEach(({ arrayKey, uid, data }) => store.add({ arrayKey, uid, data }));
    } catch (error) {
      InnerLog.e('restoreAside error', error);
    }
  }

  /**
   * Wraps IndexedDB request into a Promise
   */
  private promisifyRequest<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Waits for a transaction to complete
   */
  private waitForTx(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /**
   * Opens and initializes the IndexedDB database
   */
  private async openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.version);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        const oldVersion = (event as IDBVersionChangeEvent).oldVersion;

        // Create array store with auto-increment and indexes for logs
        if (!db.objectStoreNames.contains(this.ARRAY_STORE)) {
          const arrayStore = db.createObjectStore(this.ARRAY_STORE, {
            keyPath: 'id',
            autoIncrement: true
          });
          arrayStore.createIndex('arrayKey', 'arrayKey', { unique: false });
        }

        // Migration from version 1 to 2: remove timestamp index
        if (oldVersion < 2 && db.objectStoreNames.contains(this.ARRAY_STORE)) {
          const transaction = (event.target as IDBOpenDBRequest).transaction;
          if (transaction) {
            const store = transaction.objectStore(this.ARRAY_STORE);
            if (store.indexNames.contains('timestamp')) {
              store.deleteIndex('timestamp');
            }
          }
        }
      };
    });
  }

  /**
   * Ensures database is initialized before use
   */
  private async ensureDB(): Promise<IDBDatabase | null> {
    if (this.initFailed) return null;
    if (this.db) return this.db;

    // Initialize only once, even if called multiple times
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          const db = await this.openDatabase();
          // Asked for before anything this page saves, so the rows stay behind the token or login they were saved after.
          this.restoreAside(db);
          this.db = db;
        } catch (error) {
          InnerLog.e('Failed to initialize IndexedDB', error);
          this.initFailed = true;
        }
      })();
    }

    await this.initPromise.catch(() => {});
    return this.db;
  }

  async setItem(key: string, value: string): Promise<void> {
    try {
      localStorage.setItem(key, value);
    } catch (error) {
      InnerLog.e('setItem error', error);
    }
  }

  async getItem(key: string): Promise<string | null> {
    try {
      return localStorage.getItem(key);
    } catch (error) {
      InnerLog.e('getItem error', error);
      return null;
    }
  }

  async removeItem(key: string): Promise<void> {
    try {
      localStorage.removeItem(key);
    } catch (error) {
      InnerLog.e('removeItem error', error);
    }
  }

  async setObj(key: string, value: object): Promise<void> {
    try {
      await this.setItem(key, JSON.stringify(value));
    } catch (error) {
      InnerLog.e('setObj error', error);
    }
  }

  async getObj<T = object>(key: string): Promise<T | undefined> {
    try {
      const value = await this.getItem(key);
      if (!value) return undefined;
      return JSON.parse(value) as T;
    } catch (error) {
      InnerLog.e('getObj error', error);
      return undefined;
    }
  }

  async pushArrayObj(key: string, value: object | object[], leaving = false): Promise<void> {
    // The browser reports the requests of a page that left as failed, and those with keepalive arrive all the same.
    if (this.left && !leaving) return;
    try {
      const items: Item[] = [value].flat().map(data => ({ arrayKey: key, uid: `${this.pageId}.${this.count++}`, data }));
      if (leaving && this.putAside(items)) return;

      const db = await this.ensureDB();
      if (!db) return;

      // Sanitize items to ensure they can be cloned by IndexedDB
      // JSON.parse(JSON.stringify()) removes functions, symbols, and other non-cloneable properties
      const sanitizedItems = JSON.parse(JSON.stringify(items)) as Item[];

      const tx = db.transaction([this.ARRAY_STORE], 'readwrite');
      const store = tx.objectStore(this.ARRAY_STORE);

      // Add all items without awaiting to keep transaction alive
      for (const item of sanitizedItems) {
        store.add(item);
      }

      // Fire-and-forget: don't wait for transaction to complete
      // Log errors if they occur
      tx.onerror = () => InnerLog.e('pushArrayObj transaction error', tx.error);
      this.unfinished.set(tx, sanitizedItems);
      tx.oncomplete = tx.onabort = () => { this.unfinished.delete(tx); };
    } catch (error) {
      InnerLog.e('pushArrayObj error', error);
    }
  }

  async popAllArrayObj(key: string): Promise<object[]> {
    try {
      const db = await this.ensureDB();
      if (!db) {
        const names = this.asideNames();
        const items = this.readAside(names);
        names.forEach(name => localStorage.removeItem(name));
        return items.map(({ data }) => data);
      }
      // The page may not live to send them.
      if (this.left) return [];
      this.restoreAside(db);

      // Get and delete all items in a single transaction to avoid race conditions
      const tx = db.transaction([this.ARRAY_STORE], 'readwrite');
      const store = tx.objectStore(this.ARRAY_STORE);
      const index = store.index('arrayKey');

      // Get all items
      const items = await this.promisifyRequest<Item[]>(index.getAll(key));
      if (this.left) return [];

      // Delete all items by their primary key (id)
      // Don't await individual deletes to keep transaction alive
      for (const item of items) {
        store.delete(item.id!);
      }

      // Wait for transaction to complete
      this.unfinished.set(tx, items);
      await this.waitForTx(tx);

      // Not there any more when the page left meanwhile, and put them aside.
      return this.unfinished.delete(tx) ? items.map(({ data }) => data) : [];
    } catch (error) {
      InnerLog.e('popAllArrayObj error', error);
      return [];
    }
  }

  async arraySize(key: string): Promise<number> {
    try {
      const db = await this.ensureDB();
      if (!db) return 0;

      const tx = db.transaction([this.ARRAY_STORE], 'readonly');
      const store = tx.objectStore(this.ARRAY_STORE);
      const index = store.index('arrayKey');
      return await this.promisifyRequest(index.count(key));
    } catch (error) {
      InnerLog.e('arraySize error', error);
      return 0;
    }
  }
}

export const storage = new BrowserStorage();
