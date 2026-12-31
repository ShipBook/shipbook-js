type Item = { id: number; arrayKey: string; uid: string; data: object };
type Asked = { result?: unknown; onsuccess?: () => void };

const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

// Runs one transaction after the other, each answer in a task of its own, as IndexedDB does.
class Database {
  items: Item[] = [];
  private lastId = 0;
  private queue: { page: Page; run: () => void }[] = [];

  add(page: Page, run: () => void) {
    this.queue.push({ page, run });
    if (this.queue.length === 1) setImmediate(run);
  }

  next() {
    this.queue.shift();
    if (this.queue.length) setImmediate(this.queue[0].run);
  }

  // What a page has not committed goes with it.
  end(page: Page) {
    const [running] = this.queue;
    this.queue = this.queue.filter(transaction => transaction.page !== page);
    if (this.queue.length && this.queue[0] !== running) setImmediate(this.queue[0].run);
  }

  nextId() { return ++this.lastId; }
}

class Page {
  ended = false;
  // Stops at a transaction's commit, or right after it, before the page is told.
  hold?: 'before' | 'after';
  private held?: () => void;

  constructor(private database: Database) {}

  end() {
    this.ended = true;
    this.database.end(this);
  }

  resume() {
    this.hold = undefined;
    this.held?.();
  }

  transaction() {
    const { database } = this;
    const tx: { oncomplete?: () => void } = {};
    const requests: (() => void)[] = [];
    const changes: (() => void)[] = [];
    const run = () => {
      if (this.ended) return;
      const request = requests.shift();
      if (request) {
        request();
        setImmediate(run);
        return;
      }
      if (this.hold === 'before') {
        this.held = run;
        return;
      }
      changes.forEach(change => change());
      if (this.hold !== 'after') tx.oncomplete?.();
      database.next();
    };
    const ask = (answer: () => unknown) => {
      const request: Asked = {};
      requests.push(() => { request.result = answer(); request.onsuccess?.(); });
      return request;
    };
    const ofKey = (key: string) => database.items.filter(({ arrayKey }) => arrayKey === key);
    const store = {
      add: (item: Omit<Item, 'id'>) => { changes.push(() => database.items.push({ ...item, id: database.nextId() })); },
      delete: (id: number) => { changes.push(() => { database.items = database.items.filter(item => item.id !== id); }); },
      getAll: () => ask(() => [...database.items]),
      index: () => ({ getAll: (key: string) => ask(() => ofKey(key)), count: (key: string) => ask(() => ofKey(key).length) })
    };
    database.add(this, run);
    return Object.assign(tx, { objectStore: () => store });
  }
}

describe('BrowserStorage', () => {
  const globals = globalThis as Record<string, unknown>;
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const row = (id: string) => ({ id });
  let database: Database;
  let local: Record<string, unknown>;

  // A new document of the site: the SDK is loaded again, and what the browser keeps is there.
  const openPage = async ({ hasDatabase = true } = {}) => {
    const page = new Page(database);
    const window = new EventTarget();
    const open = () => {
      const request: Asked = { result: page };
      setImmediate(() => request.onsuccess?.());
      return request;
    };
    setGlobal('window', window);
    setGlobal('document', {});
    setGlobal('indexedDB', hasDatabase ? { open } : undefined);
    jest.resetModules();
    const { storage } = await import('../src/adapters/storage');
    const fire = (name: string) => window.dispatchEvent(new Event(name));
    return {
      storage,
      page,
      fire,
      leave: () => {
        fire('pagehide');
        page.end();
      }
    };
  };
  const popAsNextPage = async () => (await openPage()).storage.popAllArrayObj('rows');

  beforeEach(() => {
    database = new Database();
    // Its methods are not listed by Object.keys, as in a browser.
    local = Object.create({
      getItem(key: string) { return (this as Record<string, unknown>)[key] ?? null; },
      setItem(key: string, value: string) { (this as Record<string, unknown>)[key] = value; },
      removeItem(key: string) { delete (this as Record<string, unknown>)[key]; }
    }) as Record<string, unknown>;
    setGlobal('localStorage', local);
  });

  afterEach(() => {
    for (const name of ['window', 'document', 'indexedDB', 'localStorage']) delete globals[name];
  });

  it('what a leaving page pushes is written before the call returns, and the next page pops it once, after the older rows', async () => {
    local.appSetting = 'dark';
    const page = await openPage();
    await page.storage.pushArrayObj('rows', [row('older')]);
    await settle();
    page.storage.pushArrayObj('rows', [row('last'), row('very last')], true);
    page.page.end();

    const next = await openPage();
    expect(await next.storage.popAllArrayObj('rows')).toEqual([row('older'), row('last'), row('very last')]);
    expect(await next.storage.popAllArrayObj('rows')).toEqual([]);
    expect(Object.keys(local)).toEqual(['appSetting']);
  });

  it('a page that lives on pops it itself, once', async () => {
    const { storage } = await openPage();
    await storage.arraySize('rows');
    storage.pushArrayObj('rows', row('hidden'), true);

    expect(await storage.popAllArrayObj('rows')).toEqual([row('hidden')]);
    expect(await storage.popAllArrayObj('rows')).toEqual([]);
  });

  it('rows of the page before go in front of what the next page pushes', async () => {
    const page = await openPage();
    page.storage.pushArrayObj('rows', [row('of the page before')], true);
    page.leave();
    const next = await openPage();
    await next.storage.pushArrayObj('rows', [row('of the next page')]);

    expect(await next.storage.popAllArrayObj('rows')).toEqual([row('of the page before'), row('of the next page')]);
  });

  it('two tabs that leave together both keep their rows', async () => {
    const [first, second] = [await openPage(), await openPage()];
    first.storage.pushArrayObj('rows', row('of the first'), true);
    second.storage.pushArrayObj('rows', row('of the second'), true);

    const rows = await popAsNextPage();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([row('of the first'), row('of the second')]));
  });

  it.each(['before', 'after'] as const)('rows whose save is not done when the page leaves are there once, if it ends %s the commit', async hold => {
    const page = await openPage();
    await page.storage.pushArrayObj('rows', [row('older')]);
    await settle();
    page.page.hold = hold;
    await page.storage.pushArrayObj('rows', [row('just written')]);
    await settle();
    page.leave();

    expect(await popAsNextPage()).toEqual([row('older'), row('just written')]);
    expect(await popAsNextPage()).toEqual([]);
  });

  it.each(['before', 'after'] as const)('rows a pop has read when the page leaves are not handed over, and are there once for the next page, if it ends %s the commit', async hold => {
    const page = await openPage();
    await page.storage.pushArrayObj('rows', [row('waiting')]);
    await settle();
    page.page.hold = hold;
    const popped = jest.fn();
    page.storage.popAllArrayObj('rows').then(popped);
    await settle();
    page.leave();
    await settle();
    expect(popped).not.toHaveBeenCalled();

    expect(await popAsNextPage()).toEqual([row('waiting')]);
    expect(await popAsNextPage()).toEqual([]);
  });

  it('a pop that ends only after the page left hands nothing over, and a page that comes back pops the rows once', async () => {
    const { storage, page, fire } = await openPage();
    await storage.pushArrayObj('rows', [row('waiting')]);
    await settle();
    page.hold = 'before';
    const underWay = storage.popAllArrayObj('rows');
    await settle();
    fire('pagehide');
    page.resume();
    expect(await underWay).toEqual([]);

    fire('pageshow');
    expect(await storage.popAllArrayObj('rows')).toEqual([row('waiting')]);
    expect(await storage.popAllArrayObj('rows')).toEqual([]);
  });

  it('a page that has left takes nothing out of the storage and saves no failed request, and one that comes back does again', async () => {
    const { storage, fire } = await openPage();
    await storage.pushArrayObj('rows', [row('waiting')]);
    await settle();
    const underWay = storage.popAllArrayObj('rows');
    // Its read has been asked for and not answered.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    fire('pagehide');

    expect(await underWay).toEqual([]);
    expect(await storage.popAllArrayObj('rows')).toEqual([]);
    await storage.pushArrayObj('rows', [row('of a request the browser reports as failed')]);
    await settle();
    expect(database.items.map(({ data }) => data)).toEqual([row('waiting')]);

    fire('pageshow');
    await storage.pushArrayObj('rows', [row('back')]);
    expect(await storage.popAllArrayObj('rows')).toEqual([row('waiting'), row('back')]);
  });

  it('a page that ends while it brings rows back leaves them to the next', async () => {
    const page = await openPage();
    page.storage.pushArrayObj('rows', [row('last')], true);
    page.leave();
    const next = await openPage();
    next.page.hold = 'after';
    next.storage.arraySize('rows');
    await settle();
    next.leave();

    expect(await popAsNextPage()).toEqual([row('last')]);
  });

  it('where IndexedDB does not open, what was put aside is still popped, once', async () => {
    const { storage } = await openPage({ hasDatabase: false });
    storage.pushArrayObj('rows', [row('last')], true);

    expect(await storage.popAllArrayObj('rows')).toEqual([row('last')]);
    expect(await storage.popAllArrayObj('rows')).toEqual([]);
  });

  it.each(['is blocked', 'is full'])('where localStorage %s the rows go through IndexedDB alone', async reason => {
    const refuse = () => { throw new DOMException('denied', 'SecurityError'); };
    if (reason === 'is blocked') Object.defineProperty(globalThis, 'localStorage', { get: refuse, configurable: true });
    else Object.setPrototypeOf(local, { getItem: () => null, removeItem() {}, setItem: refuse });
    const { storage } = await openPage();
    await storage.pushArrayObj('rows', [row('kept')], true);
    await settle();

    expect(await storage.popAllArrayObj('rows')).toEqual([row('kept')]);
    expect(await storage.popAllArrayObj('rows')).toEqual([]);
  });
});
