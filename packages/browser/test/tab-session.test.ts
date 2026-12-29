import type { BaseAppender, BaseLog, ConfigResponse } from '../src';

type Row = BaseLog & { event: string; path: string; from?: string };

const config: ConfigResponse = {
  appenders: [{ type: 'RowsAppender', name: 'rows' }, { type: 'SBCloudAppender', name: 'cloud' }],
  loggers: [],
  events: { pathEvent: true }
};

const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

class TabStore {
  constructor(private items = new Map<string, string>()) {}
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  removeItem(key: string) { this.items.delete(key); }
  copy() { return new TabStore(new Map(this.items)); }
}

describe('a session that lives as long as its tab', () => {
  const globals = globalThis as Record<string, unknown>;
  const { navigator } = globalThis;
  let logins: number;
  let rows: Row[];

  class RowsAppender implements BaseAppender {
    constructor(public name: string) {}
    update() {}
    push(log: BaseLog) { rows.push(log as Row); }
    flush() {}
    destructor() {}
  }

  // A new document in the tab whose sessionStorage this is, with the SDK loaded again as a page does.
  const loadPage = async (path: string, store: () => TabStore, { isFrame = false } = {}) => {
    const document = Object.assign(new EventTarget(), { visibilityState: 'visible', title: 'Shop' });
    const window = Object.assign(new EventTarget(), {
      location: { pathname: path, hash: '', search: '', hostname: 'shop.example' },
      history: { pushState() {}, replaceState() {} }
    });
    Object.defineProperty(window, 'top', { value: isFrame ? {} : window });
    Object.defineProperty(window, 'sessionStorage', { get: store });
    const show = () => {
      setGlobal('window', window);
      setGlobal('document', document);
    };
    show();
    jest.resetModules();
    const { Shipbook } = await import('../src');
    Shipbook.registerAppender('RowsAppender', RowsAppender);
    const url = await Shipbook.start('app', 'key');
    const setVisible = (isVisible: boolean) => {
      show();
      document.visibilityState = isVisible ? 'visible' : 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    };
    return {
      url,
      setVisible,
      leave: () => {
        show();
        window.dispatchEvent(new Event('pagehide'));
        setVisible(false);
      }
    };
  };
  const seen = () => rows.map(({ event, path, from }) => [event, path, from]);

  beforeEach(() => {
    rows = [];
    logins = 0;
    const items = new TabStore();
    setGlobal('navigator', { userAgent: 'Chrome', language: 'en-US' });
    setGlobal('localStorage', items);
    setGlobal('fetch', async (url: string) => {
      if (!url.endsWith('auth/loginSdk')) return new Response('');
      logins++;
      return new Response(JSON.stringify({ token: `token${logins}`, sessionUrl: `url${logins}`, config }));
    });
  });

  afterEach(() => {
    setGlobal('navigator', navigator);
    for (const name of ['window', 'document', 'localStorage', 'fetch']) delete globals[name];
  });

  it('goes on through a move to another page and a reload, and another tab has its own', async () => {
    const tab = new TabStore();
    (await loadPage('/', () => tab)).leave();
    const second = await loadPage('/orders', () => tab);
    expect(second.url).toBe('url1');
    second.leave();
    const third = await loadPage('/orders', () => tab);
    expect(third.url).toBe('url1');
    expect(seen()).toEqual([['load', '/', undefined], ['load', '/orders', '/'], ['load', '/orders', '/orders']]);
    expect(rows.map(({ orderId }) => orderId)).toEqual([1, 2, 3]);

    expect((await loadPage('/', () => new TabStore())).url).toBe('url2');
    expect(logins).toBe(2);
  });

  it('a tab that starts with a copy of an open one logs in, and the first goes on with its own', async () => {
    const tab = new TabStore();
    const first = await loadPage('/', () => tab);
    const copy = tab.copy();
    first.setVisible(false);
    const second = await loadPage('/', () => copy);
    expect(second.url).toBe('url2');
    second.leave();
    expect((await loadPage('/', () => copy)).url).toBe('url2');

    expect((await loadPage('/', () => tab)).url).toBe('url1');
  });

  it('a page shown again after it was hidden counts as open', async () => {
    const tab = new TabStore();
    const page = await loadPage('/', () => tab);
    page.setVisible(false);
    page.setVisible(true);

    expect((await loadPage('/', () => tab.copy())).url).toBe('url2');
  });

  it('a hidden page the browser ended with no event leaves its session to the next load', async () => {
    const tab = new TabStore();
    (await loadPage('/', () => tab)).setVisible(false);

    expect((await loadPage('/', () => tab)).url).toBe('url1');
  });

  it('a frame logs in, and leaves the session of its page alone', async () => {
    const tab = new TabStore();
    const page = await loadPage('/', () => tab);
    expect((await loadPage('/frame', () => tab, { isFrame: true })).url).toBe('url2');
    page.leave();

    expect((await loadPage('/', () => tab)).url).toBe('url1');
  });

  it.each<[string, () => TabStore]>([
    ['is blocked', () => { throw new DOMException('denied', 'SecurityError'); }],
    ['refuses every write', () => Object.assign(new TabStore(), { setItem: () => { throw new DOMException('full', 'QuotaExceededError'); } })]
  ])('a storage that %s leaves a login for each page', async (_name, store) => {
    (await loadPage('/', store)).leave();
    expect((await loadPage('/orders', store)).url).toBe('url2');

    expect(seen()).toEqual([['load', '/', undefined], ['load', '/orders', undefined]]);
  });

  it('a storage that fills up keeps no older state, which would repeat order ids', async () => {
    const tab = new TabStore();
    (await loadPage('/', () => tab)).leave();
    const page = await loadPage('/', () => tab);
    const setItem = tab.setItem.bind(tab);
    tab.setItem = (key, value) => {
      if (key === 'shipbook.session') throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    };
    page.leave();
    tab.setItem = setItem;

    expect((await loadPage('/', () => tab)).url).toBe('url2');
  });
});
