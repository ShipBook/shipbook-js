import type { BaseAppender, BaseLog, ConfigResponse } from '../src';

type Row = BaseLog & { event: string; path: string; from?: string };
interface Entry { url: string; state: unknown }
interface PageHistory { pushState(...args: unknown[]): unknown; replaceState(...args: unknown[]): unknown }

/**
 * Stands in for a page's window: fires what the HTML standard says, in its order, as seen in Chromium 149 and Safari 26.6.
 * A followed hash link: currententrychange (push), popstate, and hashchange in a later task. Back and forward: the same, with traverse.
 */
class Page extends EventTarget {
  entries: Entry[];
  index = 0;
  navigation?: EventTarget;
  calls: unknown[][] = [];
  native: PageHistory;
  history: PageHistory;
  // Every time something put a function on history or took one off.
  touched: PropertyKey[] = [];

  constructor(url: string, hasNavigation: boolean) {
    super();
    this.entries = [{ url, state: null }];
    if (hasNavigation) this.navigation = new EventTarget();
    const page = this;
    this.native = {
      pushState(...args) {
        page.calls.push([this, ...args]);
        if (args[2] === 'https://other.example/') throw new DOMException('another origin', 'SecurityError');
        page.commit('push', args[2] as string | undefined, args[0]);
        return 'pushed';
      },
      replaceState(...args) {
        page.calls.push([this, ...args]);
        page.commit('replace', args[2] as string | undefined, args[0]);
        return 'replaced';
      }
    };
    // As in a browser, the page's history has both from its prototype.
    this.history = new Proxy(Object.create(this.native) as PageHistory, {
      set(target, key, value) {
        page.touched.push(key);
        return Reflect.set(target, key, value);
      },
      deleteProperty(target, key) {
        page.touched.push(key);
        return Reflect.deleteProperty(target, key);
      }
    });
  }

  get wrapped() {
    return (['pushState', 'replaceState'] as const).filter(method => this.history[method] !== this.native[method]);
  }

  get location() {
    const { pathname, hash, search, hostname } = new URL(this.entries[this.index].url);
    return { pathname, hash, search, hostname };
  }

  private commit(type: string, url = '', state: unknown = null) {
    const entry = { url: new URL(url, this.entries[this.index].url).href, state };
    if (type === 'push') this.entries.splice(++this.index, Infinity, entry);
    else this.entries[this.index] = entry;
    this.entryChanged(type);
  }

  private entryChanged(navigationType: string) {
    this.navigation?.dispatchEvent(Object.assign(new Event('currententrychange'), { navigationType }));
  }

  private async moved(oldHash: string) {
    this.dispatchEvent(new Event('popstate'));
    await new Promise(resolve => setImmediate(resolve));
    if (this.location.hash !== oldHash) this.dispatchEvent(new Event('hashchange'));
  }

  async followHash(hash: string) {
    const oldHash = this.location.hash;
    this.commit('push', hash);
    await this.moved(oldHash);
  }

  async go(delta: number) {
    await new Promise(resolve => setImmediate(resolve));
    const oldHash = this.location.hash;
    this.index += delta;
    this.entryChanged('traverse');
    await this.moved(oldHash);
  }
}

const openConfig: ConfigResponse = {
  appenders: [{ type: 'RowsAppender', name: 'rows' }],
  loggers: [],
  events: { pathEvent: true }
};
const closedConfig: ConfigResponse = { ...openConfig, events: { screenEvent: true } };

const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

describe('path events', () => {
  const globals = globalThis as Record<string, unknown>;
  const { navigator } = globalThis;
  let rows: Row[];
  let page: Page;
  let onRow: () => void;
  let onConfigRead: () => void;
  let onLogin: () => void;
  let onStarted: () => void;

  class RowsAppender implements BaseAppender {
    constructor(public name: string) {}
    update() {}
    push(log: BaseLog) {
      onRow();
      rows.push(log as Row);
    }
    flush() {}
    destructor() {}
  }

  const answer = (config: ConfigResponse) => new Response(JSON.stringify({ token: 'token', sessionUrl: 'url', config }));
  const start = async (url: string, { config = openConfig, saved, hasNavigation = true, onPage = () => {} }:
    { config?: ConfigResponse; saved?: ConfigResponse; hasNavigation?: boolean; onPage?: () => void } = {}) => {
    page = new Page(url, hasNavigation);
    onPage();
    const store = new Map<string, string>();
    if (saved) store.set('config', JSON.stringify(saved));
    setGlobal('window', page);
    setGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', title: 'Shop' }));
    setGlobal('navigator', { userAgent: 'Chrome', language: 'en-US' });
    setGlobal('localStorage', {
      getItem: (key: string) => {
        if (key === 'config') onConfigRead();
        return store.get(key) ?? null;
      },
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); }
    });
    setGlobal('fetch', async () => {
      onLogin();
      return answer(config);
    });
    jest.resetModules();
    const { Shipbook } = await import('../src');
    const { eventManager } = await import('../src/adapters');
    const { sessionManager } = await import('@shipbook/client');
    Shipbook.registerAppender('RowsAppender', RowsAppender);
    const started = Shipbook.start('app', 'key');
    onStarted();
    await started;
    const renew = async (renewed: ConfigResponse) => {
      setGlobal('fetch', async () => answer(renewed));
      expect(await sessionManager.refreshToken()).toBe(true);
    };
    return { Shipbook, eventManager, renew };
  };
  const seen = () => rows.map(({ event, path, from }) => [event, path, ...from === undefined ? [] : [from]]);

  beforeEach(() => {
    rows = [];
    onRow = onConfigRead = onLogin = onStarted = () => {};
  });

  afterEach(() => {
    setGlobal('navigator', navigator);
    for (const name of ['window', 'document', 'localStorage', 'fetch']) delete globals[name];
  });

  it.each([['with the Navigation API', true], ['without it', false]])('a load, a push, a replace, back and forward each give a row, %s', async (_name, hasNavigation) => {
    await start('https://shop.example/', { hasNavigation });
    page.history.pushState(null, '', '/orders');
    page.history.pushState(null, '', '/orders/17');
    page.history.replaceState(null, '', '/orders/18');
    await page.go(-1);
    await page.go(1);

    expect(rows.every(({ type }) => type as string === 'pathEvent')).toBe(true);
    expect(seen()).toEqual([
      ['load', '/'],
      ['push', '/orders', '/'],
      ['push', '/orders/17', '/orders'],
      ['replace', '/orders/18', '/orders/17'],
      ['pop', '/orders', '/orders/18'],
      ['pop', '/orders/18', '/orders']
    ]);
  });

  it.each([['with the Navigation API', true], ['without it', false]])('no row while the path stays the same, %s', async (_name, hasNavigation) => {
    await start('https://shop.example/orders?email=a@b.example', { hasNavigation });
    page.history.pushState(null, '', '/orders?page=2');
    page.history.replaceState({ scroll: 5 }, '');
    page.history.pushState(null, '', '/orders');
    await page.followHash('#top');
    await page.go(-1);
    page.history.pushState(null, '', '/orders#/?tab=1');
    page.history.pushState(null, '', '/orders#/?tab=2');

    expect(seen()).toEqual([['load', '/orders'], ['push', '/orders#/', '/orders']]);
  });

  it('the part after ? is in no row, before or inside the hash', async () => {
    await start('https://shop.example/app/?token=secret#/orders/17?token=secret');
    page.history.pushState(null, '', '/app/?token=secret#/orders?token=secret');
    page.history.pushState(null, '', '/reset?token=secret');

    expect(seen()).toEqual([
      ['load', '/app/#/orders/17'],
      ['push', '/app/#/orders', '/app/#/orders/17'],
      ['push', '/reset', '/app/#/orders']
    ]);
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('a followed hash link is a push and back is a pop where the browser has the Navigation API', async () => {
    await start('https://shop.example/#/');
    await page.followHash('#/orders');
    await page.go(-1);

    expect(seen()).toEqual([['load', '/#/'], ['push', '/#/orders', '/#/'], ['pop', '/#/', '/#/orders']]);
  });

  it('without the Navigation API both are a pop: the browser does not tell them apart', async () => {
    await start('https://shop.example/#/', { hasNavigation: false });
    await page.followHash('#/orders');
    await page.go(-1);

    expect(seen()).toEqual([['load', '/#/'], ['pop', '/#/orders', '/#/'], ['pop', '/#/', '/#/orders']]);
  });

  it.each([['with the Navigation API', true], ['without it', false]])("a redirect from the app's own popstate listener keeps the path it came through, %s", async (_name, hasNavigation) => {
    await start('https://shop.example/', { hasNavigation });
    page.history.pushState(null, '', '/orders');
    // Listeners run in the order they were added, so the app's is put before the SDK's.
    const dispatch = page.dispatchEvent.bind(page);
    page.dispatchEvent = event => {
      if (event.type === 'popstate') page.history.replaceState(null, '', '/login');
      return dispatch(event);
    };
    await page.go(-1);

    expect(seen()).toEqual([['load', '/'], ['push', '/orders', '/'], ['pop', '/', '/orders'], ['replace', '/login', '/']]);
  });

  describe('history is wrapped only while the type is open', () => {
    const both = ['pushState', 'replaceState'];

    it.each<[string, ConfigResponse]>([
      ['closes the type', closedConfig],
      ['turns automatic events off', { ...openConfig, eventLoggingDisabled: true }]
    ])('never when the saved config %s, and the login and a logout leave it so', async (_name, saved) => {
      const { Shipbook } = await start('https://shop.example/', { saved, config: saved });
      Shipbook.logout();
      page.history.pushState(null, '', '/orders');
      await page.go(-1);

      expect(page.touched).toEqual([]);
      expect(page.wrapped).toEqual([]);
      expect(rows).toEqual([]);
    });

    it.each<[string, ConfigResponse, string[], unknown[][]]>([
      ['opens the type sends them', openConfig, both, [['load', '/'], ['push', '/orders', '/']]],
      ['closes it drops them and takes the wrap out', closedConfig, [], []]
    ])('with no saved config from when that is known, the rows are held, and a login that %s', async (_name, config, wrapped, sent) => {
      onConfigRead = () => expect(page.touched).toEqual([]);
      onLogin = jest.fn(() => {
        expect(page.wrapped).toEqual(both);
        page.history.pushState(null, '', '/orders');
        expect(rows).toEqual([]);
      });
      await start('https://shop.example/', { config });

      expect(onLogin).toHaveBeenCalledTimes(1);
      expect(page.wrapped).toEqual(wrapped);
      expect(seen()).toEqual(sent);
    });

    it('with a saved config that opens it the first row is written before the login answers', async () => {
      onConfigRead = () => expect(page.touched).toEqual([]);
      onLogin = jest.fn(() => {
        expect(page.wrapped).toEqual(both);
        expect(seen()).toEqual([['load', '/']]);
      });
      await start('https://shop.example/', { saved: openConfig });

      expect(onLogin).toHaveBeenCalledTimes(1);
      expect(seen()).toEqual([['load', '/']]);
    });

    it('a path change before the saved config is read is no row, and the first one is where it led', async () => {
      onStarted = () => {
        expect(page.touched).toEqual([]);
        expect(page.history.replaceState(null, '', '/login')).toBe('replaced');
      };
      await start('https://shop.example/', { saved: openConfig });
      page.history.pushState(null, '', '/orders');

      expect(seen()).toEqual([['load', '/login'], ['push', '/orders', '/login']]);
    });

    it.each([['with the Navigation API', true], ['without it', false]])('a renewal that closes it stops the watch and takes the wrap out, one that opens it wraps once, %s', async (_name, hasNavigation) => {
      const { renew } = await start('https://shop.example/', { hasNavigation });
      await renew(closedConfig);
      expect(page.wrapped).toEqual([]);
      expect(Object.keys(page.history)).toEqual([]);
      page.history.pushState(null, '', '/orders');
      await page.go(-1);
      await page.go(1);
      await page.followHash('#/closed');
      expect(seen()).toEqual([['load', '/']]);

      await renew(openConfig);
      expect(page.wrapped).toEqual(both);
      page.calls = [];
      page.history.pushState(null, '', '/cart');
      page.history.replaceState(null, '', '/login');
      expect(page.calls).toHaveLength(2);
      expect(seen().slice(1)).toEqual([['load', '/orders#/closed'], ['push', '/cart', '/orders#/closed'], ['replace', '/login', '/cart']]);
    });

    it('a wrapper another library put over ours keeps working, and ours stays under it, once', async () => {
      const { renew } = await start('https://shop.example/', { hasNavigation: false });
      const ours = page.history.pushState;
      const theirs = jest.fn(function (this: unknown, ...args: unknown[]) { return ours.apply(this, args); });
      page.history.pushState = theirs;

      await renew(closedConfig);
      expect(page.history.pushState).toBe(theirs);
      expect(page.history.replaceState).toBe(page.native.replaceState);
      expect(page.history.pushState(null, '', '/orders')).toBe('pushed');
      expect(theirs).toHaveBeenCalledTimes(1);
      expect(page.calls).toEqual([[page.history, null, '', '/orders']]);
      expect(seen()).toEqual([['load', '/']]);

      await renew(openConfig);
      expect(page.history.pushState).toBe(theirs);
      page.history.pushState(null, '', '/cart');
      page.history.replaceState(null, '', '/login');
      expect(page.calls).toHaveLength(3);
      expect(seen().slice(1)).toEqual([['load', '/orders'], ['push', '/cart', '/orders'], ['replace', '/login', '/cart']]);

      // The other library takes its own out again, so ours is on top and can go.
      page.history.pushState = ours;
      await renew(closedConfig);
      expect(page.wrapped).toEqual([]);
    });

    it('a wrapper that was there before ours is what comes back', async () => {
      const theirs = jest.fn(function (this: unknown, ...args: unknown[]) { return page.native.pushState.apply(this, args); });
      const { renew } = await start('https://shop.example/', { onPage: () => { page.history.pushState = theirs; } });
      expect(page.history.pushState).not.toBe(theirs);
      await renew(closedConfig);

      expect(page.history.pushState).toBe(theirs);
      expect(page.history.replaceState).toBe(page.native.replaceState);
    });

    it('a history that was frozen since keeps ours, and the config is still taken', async () => {
      const { renew } = await start('https://shop.example/');
      Object.freeze(page.history);
      await renew(closedConfig);
      expect(page.history.pushState(null, '', '/orders')).toBe('pushed');

      expect(seen()).toEqual([['load', '/']]);
    });
  });

  describe("the app's own history calls", () => {
    it('reach the original once, with the same this and arguments, and get its result', async () => {
      await start('https://shop.example/');
      const state = { a: 1 };
      expect(page.history.pushState(state, 'title', '/orders')).toBe('pushed');
      expect(page.history.replaceState(state, '')).toBe('replaced');

      expect(page.calls).toEqual([[page.history, state, 'title', '/orders'], [page.history, state, '']]);
      expect(page.calls[0][0]).toBe(page.history);
      expect(page.calls[0][1]).toBe(state);
    });

    it('get the error the original throws, and no row is written', async () => {
      await start('https://shop.example/');

      expect(() => page.history.pushState(null, '', 'https://other.example/')).toThrow(new DOMException('another origin', 'SecurityError'));
      expect(seen()).toEqual([['load', '/']]);
    });

    it.each([['with the Navigation API', true], ['without it', false]])('do not notice an error in our callback, %s', async (_name, hasNavigation) => {
      await start('https://shop.example/', { hasNavigation });
      onRow = () => { throw new Error('ours'); };
      expect(page.history.pushState(null, '', '/orders')).toBe('pushed');
      onRow = () => {};
      page.history.pushState(null, '', '/cart');

      expect(seen()).toEqual([['load', '/'], ['push', '/cart', '/orders']]);
    });

    it('are wrapped once, also when the SDK starts again', async () => {
      const { Shipbook } = await start('https://shop.example/');
      await Shipbook.start('app', 'key');
      const restarted = Shipbook.start('app2', 'key2');
      expect(page.wrapped).toEqual([]);
      await restarted;
      page.history.pushState(null, '', '/orders');

      expect(page.calls).toHaveLength(1);
      expect(seen()).toEqual([['load', '/'], ['load', '/'], ['push', '/orders', '/']]);
    });

    it('are given back at destroy, and only pass through under a wrapper another library added since', async () => {
      const { eventManager } = await start('https://shop.example/');
      const ours = page.history.pushState;
      const theirs = jest.fn(function (this: unknown, ...args: unknown[]) { return ours.apply(this, args); });
      page.history.pushState = theirs;
      eventManager.destroy();
      expect(page.history.pushState(null, '', '/orders')).toBe('pushed');
      await page.go(-1);

      expect(page.history.pushState).toBe(theirs);
      expect(page.history.replaceState).toBe(page.native.replaceState);
      expect(page.calls).toHaveLength(1);
      expect(seen()).toEqual([['load', '/']]);
    });

    it('a history that cannot be wrapped does not stop the start, and back and forward are still seen', async () => {
      await start('https://shop.example/', { hasNavigation: false, onPage: () => Object.freeze(page.history) });
      page.history.pushState(null, '', '/orders');
      await page.go(-1);
      await page.go(1);

      expect(seen()).toEqual([['load', '/'], ['pop', '/orders', '/']]);
    });
  });
});
