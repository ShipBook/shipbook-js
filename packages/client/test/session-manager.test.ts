import {
  connectionClient,
  logManager,
  HttpMethod,
  InnerLog,
  Exception,
  BaseLog,
  CORE_VERSION,
  APP_ID_HEADER,
  SDK_HEADER,
  PAUSE_HEADER,
  SESSION_LINK_HEADER,
  PathChange
} from '@shipbook/core';
import type { AppState, BaseAppender, IStorage, ITabStorage, IPlatform, IEventManager, IExceptionHandler, ConfigResponse, Message } from '@shipbook/core';
import sessionManager from '../src/session-manager';
import Shipbook from '../src/shipbook';
import { CLIENT_VERSION } from '../src/generated';

class MemoryStorage implements IStorage {
  items = new Map<string, string>();
  arrays = new Map<string, object[]>();
  corruptKeys = new Set<string>();

  async getItem(key: string) { return this.items.get(key) ?? null; }
  async setItem(key: string, value: string) { this.items.set(key, value); }
  async removeItem(key: string) { this.items.delete(key); this.corruptKeys.delete(key); }
  async getObj<T = object>(key: string): Promise<T | undefined> {
    if (this.corruptKeys.has(key)) throw new SyntaxError('Unexpected token in JSON');
    const value = this.items.get(key);
    return value ? JSON.parse(value) as T : undefined;
  }
  async setObj(key: string, value: object) { this.items.set(key, JSON.stringify(value)); }
  async pushArrayObj(key: string, value: object | object[], _leaving?: boolean) {
    this.arrays.set(key, [...this.arrays.get(key) ?? [], ...JSON.parse(JSON.stringify([value].flat())) as object[]]);
  }
  async popAllArrayObj(key: string) {
    const all = this.arrays.get(key) ?? [];
    this.arrays.delete(key);
    return all;
  }
  async arraySize(key: string) { return this.arrays.get(key)?.length ?? 0; }
}

const platform: IPlatform = { os: 'test', osVersion: '1', platformName: 'browser', language: 'en-US' };
const backgroundCallbacks = new Set<() => void>();
const foregroundCallbacks = new Set<() => void>();
const stateCallbacks = new Set<(state: AppState) => void>();
const pathCallbacks = new Set<(event: PathChange, path: string, from?: string) => void>();
let currentPath = '/';
const eventManager: IEventManager = {
  onBackground: callback => {
    backgroundCallbacks.add(callback);
    return () => { backgroundCallbacks.delete(callback); };
  },
  onForeground: callback => {
    foregroundCallbacks.add(callback);
    return () => { foregroundCallbacks.delete(callback); };
  },
  onStateChange: callback => {
    stateCallbacks.add(callback);
    return () => { stateCallbacks.delete(callback); };
  },
  onPathChange: callback => {
    pathCallbacks.add(callback);
    callback(PathChange.Load, currentPath);
    return () => { pathCallbacks.delete(callback); };
  },
  destroy() {}
};
const exceptionHandler: IExceptionHandler = { start() {}, stop() {}, isActive: () => false };

const customConfig: ConfigResponse = {
  appenders: [{ type: 'ConsoleAppender', name: 'cachedConsole' }],
  loggers: [{ name: '', severity: 'Verbose', appenderRef: 'cachedConsole' }]
};

describe('SessionManager.login cached config handling', () => {
  let storage: MemoryStorage;
  let configSpy: jest.SpyInstance;

  const appliedAppenderNames = () => (configSpy.mock.calls[0][0] as ConfigResponse).appenders.map(a => a.name);

  beforeEach(() => {
    storage = new MemoryStorage();
    sessionManager.init({ storage, platform, eventManager, exceptionHandler });
    sessionManager.loginObj = undefined;
    configSpy = jest.spyOn(logManager, 'config').mockImplementation(() => {});
    jest.spyOn(connectionClient, 'request').mockResolvedValue({ ok: false, status: 400, text: async () => '' } as Response);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('corrupt cached config is discarded and login still happens', async () => {
    await storage.setItem('config', '�� not json');
    storage.corruptKeys.add('config');

    await sessionManager.login('appId', 'appKey');

    expect(sessionManager.loginObj).toBeDefined();
    expect(await storage.getItem('config')).toBeNull();
    expect(appliedAppenderNames()).toContain('cloud');
    expect(connectionClient.request).toHaveBeenCalledWith('auth/loginSdk', expect.anything(), expect.anything());
  });

  test('valid cached config is used', async () => {
    await storage.setObj('config', customConfig);

    await sessionManager.login('appId', 'appKey');

    expect(sessionManager.loginObj).toBeDefined();
    expect(appliedAppenderNames()).toEqual(['cachedConsole']);
  });

  test('missing cached config falls back to the default config', async () => {
    await sessionManager.login('appId', 'appKey');

    expect(sessionManager.loginObj).toBeDefined();
    expect(appliedAppenderNames()).toContain('cloud');
  });
});

describe('SDK control plane', () => {
  const NOW = Date.UTC(2026, 10, 9, 12);
  const HOUR = 60 * 60 * 1000;
  const MAX_PAUSE = 30 * 24 * HOUR;
  const SESSION_URL = 'https://console.shipbook.io/session/1';
  const sdkVersion = `core:${CORE_VERSION}/client:${CLIENT_VERSION}/browser:1.2.3`;
  const cloudConfig: ConfigResponse = {
    appenders: [{ type: 'SBCloudAppender', name: 'cloud', config: { maxTime: 5, flushSeverity: 'Verbose' } }],
    loggers: [{ name: '', severity: 'Verbose', appenderRef: 'cloud' }]
  };

  let storage: MemoryStorage;
  let now: number;
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  const loginOk = (sessionUrl = SESSION_URL, config = cloudConfig) =>
    new Response(JSON.stringify({ token: 'token', sessionUrl, sessionLink: 'link', config }));
  const rejected = (status: number, headers: Record<string, string> = {}) => new Response('', { status, headers });

  const requestedPaths = () => fetchSpy.mock.calls.map(([url]) => String(url).replace(connectionClient.BASE_URL, ''));
  const headersOf = (call: number) => fetchSpy.mock.calls[call][1]!.headers as Headers;
  const isUpload = (url: unknown) => String(url).endsWith('sessions/uploadSavedData');
  const sessionsOf = (init?: RequestInit) =>
    (JSON.parse(init!.body as string) as { token?: string; login?: object; user?: object; logs: { message?: string; name?: string; state?: string; path?: string }[] }[])
      .map(session => ({ ...session, logs: session.logs.map(log => log.message ?? log.name ?? log.state ?? log.path) }));
  const uploads = () => fetchSpy.mock.calls.filter(([url]) => isUpload(url)).map(([, init]) => init!);
  const uploadedSessions = () => uploads().flatMap(sessionsOf);
  const uploadedMessages = () => uploadedSessions().flatMap(session => session.logs);
  const storedTypes = () => (storage.arrays.get('session_data') ?? []).map(item => (item as { type: string }).type);
  const storedMessages = () => (storage.arrays.get('session_data') ?? [])
    .map(item => (item as { data: { message?: string; name?: string } }).data)
    .flatMap(data => data.message ?? data.name ?? []);

  // Lets work nobody awaits (a log on its way to storage, a login started by a log) finish.
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const flush = async () => {
    Shipbook.flush();
    await settle();
  };
  // Moves the clock and the timers, for a block that fakes them.
  const wait = async (ms: number) => {
    now += ms;
    jest.advanceTimersByTime(ms);
    await settle();
  };

  beforeEach(async () => {
    storage = new MemoryStorage();
    await storage.setObj('config', cloudConfig);
    Shipbook.init({ storage, platform, eventManager, exceptionHandler, platformVersion: '1.2.3' });
    sessionManager.token = undefined;
    sessionManager.sessionLink = undefined;
    now = NOW;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => loginOk());
  });

  afterEach(() => {
    logManager.config({ appenders: [], loggers: [] });
    jest.restoreAllMocks();
  });

  describe('request headers', () => {
    test('login and upload identify the app and the SDK', async () => {
      await Shipbook.start('app1', 'key1');
      Shipbook.getLogger('test').e('boom');
      await settle();
      Shipbook.flush();
      await settle();

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData']);
      expect(uploadedMessages()).toEqual(['boom']);
      for (const call of [0, 1]) {
        expect(headersOf(call).get(APP_ID_HEADER)).toBe('app1');
        expect(headersOf(call).get(SDK_HEADER)).toBe('browser/1.2.3');
      }
    });

    test('an upload carries no other header of the SDK, and what it answers is ignored', async () => {
      await Shipbook.start('app1', 'key1');
      fetchSpy.mockImplementationOnce(async () => new Response(JSON.stringify({ config: customConfig })));
      for (const message of ['first', 'second']) {
        Shipbook.getLogger('test').e(message);
        await settle();
        Shipbook.flush();
        await settle();
      }

      expect([...headersOf(1).keys()].sort()).toEqual(['authorization', 'content-type', APP_ID_HEADER, SDK_HEADER].sort());
      expect(uploadedMessages()).toEqual(['first', 'second']);
      expect(await storage.getObj('config')).toEqual(cloudConfig);
    });

    test('a request before start carries the SDK header and no app id', async () => {
      sessionManager.appId = undefined;

      await connectionClient.request('auth/loginSdk', {}, HttpMethod.POST);

      expect(headersOf(0).get(SDK_HEADER)).toBe('browser/1.2.3');
      expect(headersOf(0).has(APP_ID_HEADER)).toBe(false);
    });

    test('an adapter without a platform version reports the client version', async () => {
      Shipbook.init({ storage, platform, eventManager, exceptionHandler });

      await Shipbook.start('app1', 'key1');

      expect(headersOf(0).get(SDK_HEADER)).toBe(`browser/${CLIENT_VERSION}`);
    });
  });

  describe('refusal: x-shipbook-pause', () => {
    test.each([
      ['a 401', 401, { [PAUSE_HEADER]: '120' }, 120 * 1000],
      ['a 429 that also has Retry-After', 429, { [PAUSE_HEADER]: '120', 'Retry-After': '60' }, 120 * 1000],
      ['a 503', 503, { [PAUSE_HEADER]: '30' }, 30 * 1000],
      ['a 401 with a value above the cap', 401, { [PAUSE_HEADER]: '99999999' }, MAX_PAUSE]
    ])('on %s pauses and stores the pause', async (_name, status, headers, duration) => {
      fetchSpy.mockImplementation(async () => rejected(status, headers));

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();

      expect(await storage.getObj('pause')).toEqual({ appId: 'app1', sdkVersion, until: NOW + duration });
      now += duration - 1;
      Shipbook.logout();
      await settle();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['Retry-After alone', { 'Retry-After': '120' }],
      ['no signal', {}],
      ['a fractional x-shipbook-pause', { [PAUSE_HEADER]: '12.5' }],
      ['an x-shipbook-pause that is not a number', { [PAUSE_HEADER]: 'soon' }],
      ['x-shipbook-pause 0', { [PAUSE_HEADER]: '0' }],
      ['a negative x-shipbook-pause', { [PAUSE_HEADER]: '-5' }]
    ])('a 401 with %s changes nothing', async (_name, headers) => {
      fetchSpy.mockImplementation(async () => rejected(401, headers));

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();

      expect(await storage.getItem('pause')).toBeNull();
      Shipbook.logout();
      await settle();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    test('a pause answered for the app started before is ignored', async () => {
      sessionManager.appId = 'app1';
      fetchSpy.mockImplementationOnce(async () => {
        sessionManager.appId = 'app2'; // what a start() with another appId does while the request is out
        return rejected(401, { [PAUSE_HEADER]: '120' });
      });

      await connectionClient.request('sessions/uploadSavedData', [], HttpMethod.POST);
      await connectionClient.request('sessions/uploadSavedData', [], HttpMethod.POST);

      expect(headersOf(0).get(APP_ID_HEADER)).toBe('app1');
      expect(await storage.getItem('pause')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    test('a 500 with Retry-After changes nothing', async () => {
      fetchSpy.mockImplementation(async () => rejected(500, { 'Retry-After': '120' }));

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();

      expect(await storage.getItem('pause')).toBeNull();
      Shipbook.logout();
      await settle();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    test('both signals on a successful response are ignored', async () => {
      fetchSpy.mockImplementation(async () =>
        new Response(await loginOk().text(), { headers: { [PAUSE_HEADER]: '120', 'Retry-After': '120' } }));

      expect(await Shipbook.start('app1', 'key1')).toBe(SESSION_URL);

      expect(await storage.getItem('pause')).toBeNull();
      expect(sessionManager.token).toBe('token');
      Shipbook.logout();
      await settle();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    test('is reported once in the inner log', async () => {
      const warn = jest.spyOn(InnerLog, 'w');
      fetchSpy.mockImplementation(async () => rejected(401, { [PAUSE_HEADER]: '120', 'Retry-After': '120' }));

      await Shipbook.start('app1', 'key1');
      Shipbook.getLogger('test').e('dropped');
      Shipbook.getLogger('test').e('dropped too');
      Shipbook.logout();
      await settle();

      expect(warn.mock.calls).toEqual([
        ['paused until 2026-11-09T12:02:00.000Z: the server answered 401 with x-shipbook-pause 120']
      ]);
    });

    test('while paused nothing is sent, new logs and crashes are dropped, what was saved before is sent afterwards', async () => {
      await Shipbook.start('app1', 'key1');
      expect(Shipbook.getSessionHeaders()).toEqual({ [SESSION_LINK_HEADER]: 'link' });
      const log = Shipbook.getLogger('test');
      log.e('in the refused upload');
      await settle();
      fetchSpy.mockImplementationOnce(async () => rejected(429, { [PAUSE_HEADER]: '3600', 'Retry-After': '3600' }));
      Shipbook.flush();
      await settle();
      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData']);
      fetchSpy.mockClear();

      log.e('dropped');
      logManager.push(new Exception('Error', 'dropped crash', ''));
      Shipbook.screen('Home');
      Shipbook.registerUser('user1');
      Shipbook.logout();
      Shipbook.flush();
      await settle();
      const local = await connectionClient.request('sessions/uploadSavedData', [], HttpMethod.POST);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(local.ok).toBe(false);
      expect(local.status).toBe(429);
      expect(storedMessages()).toEqual(['in the refused upload']);
      expect(sessionManager.token).toBeUndefined();
      expect(Shipbook.getSessionHeaders()).toEqual({});

      now += HOUR;
      log.e('after the pause');
      await settle();

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData']);
      expect(uploadedMessages()).toEqual(['in the refused upload', 'after the pause']);
    });

    test('the first log after the pause ends logs in again, once, and is sent', async () => {
      fetchSpy.mockImplementationOnce(async () => rejected(429, { [PAUSE_HEADER]: '60' }));
      await Shipbook.start('app1', 'key1');
      const log = Shipbook.getLogger('test');

      now += 59 * 1000;
      log.e('dropped');
      await settle();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      now += 1000;
      log.e('first after the pause');
      await settle();
      log.e('second after the pause');
      await settle();
      Shipbook.flush();
      await settle();

      expect(requestedPaths().filter(path => path === 'auth/loginSdk')).toHaveLength(2);
      expect(uploadedMessages()).toEqual(['first after the pause', 'second after the pause']);
      expect(sessionManager.token).toBe('token');
    });
  });

  describe('busy: a 429 or 503 without x-shipbook-pause', () => {
    test.each([
      ['a 429 with Retry-After 120 backs off for 120 seconds', 429, { 'Retry-After': '120' }, 120],
      ['a 503 with Retry-After 120 backs off for 120 seconds', 503, { 'Retry-After': '120' }, 120],
      ['a 429 without Retry-After backs off for 300 seconds', 429, {}, 300],
      ['a 503 without Retry-After backs off for 300 seconds', 503, {}, 300],
      ['a 503 with a Retry-After that is not a number backs off for 300 seconds', 503, { 'Retry-After': 'soon' }, 300],
      ['a 429 with Retry-After 0 backs off for 300 seconds', 429, { 'Retry-After': '0' }, 300],
      ['a 429 with Retry-After 99999 backs off for 3600 seconds', 429, { 'Retry-After': '99999' }, 3600],
      ['a 429 with an unusable x-shipbook-pause backs off for its Retry-After', 429, { [PAUSE_HEADER]: '0', 'Retry-After': '120' }, 120]
    ])('%s, keeps logs and stores nothing', async (_name, status, headers, seconds) => {
      fetchSpy.mockImplementationOnce(async () => rejected(status, headers));

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();
      const log = Shipbook.getLogger('test');

      now += seconds * 1000 - 1;
      log.e('kept');
      await settle();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect([...storage.items.keys()].sort()).toEqual(['config', 'uuid']);

      now += 1;
      log.e('after the back-off');
      await settle();
      expect(requestedPaths()).toEqual(['auth/loginSdk', 'auth/loginSdk', 'sessions/uploadSavedData']);
      expect(uploadedMessages()).toEqual(['kept', 'after the back-off']);
    });

    test('is reported once in the inner log', async () => {
      const warn = jest.spyOn(InnerLog, 'w');
      fetchSpy.mockImplementation(async () => rejected(429));

      await Shipbook.start('app1', 'key1');
      Shipbook.getLogger('test').e('kept');
      Shipbook.logout();
      await settle();

      expect(warn.mock.calls).toEqual([['backing off until 2026-11-09T12:05:00.000Z: the server answered 429']]);
    });

    test('after a failed login: nothing is sent, logs and crashes are kept, and the first log afterwards logs in and sends them', async () => {
      fetchSpy.mockImplementationOnce(async () => rejected(503, { 'Retry-After': '120' }));
      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();
      const log = Shipbook.getLogger('test');

      log.e('kept');
      await settle();
      logManager.push(new Exception('KeptCrash', 'boom', ''));
      await settle();
      Shipbook.flush();
      expect(await Shipbook.start('app1', 'key2')).toBeUndefined();
      await settle();
      const local = await connectionClient.request('auth/loginSdk', {}, HttpMethod.POST);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(local.ok).toBe(false);
      expect(local.status).toBe(429);
      expect(storedMessages()).toEqual(['kept', 'KeptCrash']);
      expect(await storage.getItem('pause')).toBeNull();

      now += 120 * 1000;
      log.e('after the back-off');
      await settle();
      log.e('later');
      await settle();
      Shipbook.flush();
      await settle();

      expect(requestedPaths().filter(path => path === 'auth/loginSdk')).toHaveLength(2);
      expect(uploadedMessages()).toEqual(['kept', 'KeptCrash', 'after the back-off', 'later']);
    });

    test('with a live session: the token stays, logs are kept, and uploads carry on afterwards without a new login', async () => {
      await Shipbook.start('app1', 'key1');
      const log = Shipbook.getLogger('test');
      log.e('in the upload answered 503');
      await settle();
      fetchSpy.mockImplementationOnce(async () => rejected(503));
      Shipbook.flush();
      await settle();
      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData']);
      fetchSpy.mockClear();

      log.e('kept');
      await settle();
      Shipbook.flush();
      await settle();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(storedMessages()).toEqual(['in the upload answered 503', 'kept']);
      expect(sessionManager.token).toBe('token');
      expect(Shipbook.getSessionHeaders()).toEqual({ [SESSION_LINK_HEADER]: 'link' });
      expect(await storage.getItem('pause')).toBeNull();

      now += 300 * 1000;
      log.e('after the back-off');
      await settle();
      Shipbook.flush();
      await settle();

      expect(requestedPaths()).toEqual(['sessions/uploadSavedData']);
      expect(uploadedMessages()).toEqual(['in the upload answered 503', 'kept', 'after the back-off']);
    });

    test('logout during a back-off logs in once it ends', async () => {
      await Shipbook.start('app1', 'key1');
      fetchSpy.mockImplementationOnce(async () => rejected(429, { 'Retry-After': '60' }));
      Shipbook.logout();
      await settle();
      Shipbook.logout();
      await settle();
      expect(requestedPaths()).toEqual(['auth/loginSdk', 'auth/loginSdk']);

      now += 60 * 1000;
      Shipbook.getLogger('test').e('after the back-off');
      await settle();

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'auth/loginSdk', 'auth/loginSdk', 'sessions/uploadSavedData']);
      expect(sessionManager.token).toBe('token');
    });
  });

  describe('a token that expired (the server answers 401 and names TokenExpired in the body only)', () => {
    const tokenExpired = () =>
      new Response(JSON.stringify({ name: 'TokenExpired', message: 'Token Expired' }), { status: 401, statusText: 'Unauthorized' });
    const bodyOf = (call: number) => JSON.parse(fetchSpy.mock.calls[call][1]!.body as string) as object;

    test('the upload it refused is sent again with a refreshed token, and the session carries on', async () => {
      await Shipbook.start('app1', 'key1');
      const log = Shipbook.getLogger('test');
      log.e('after the hour');
      await settle();
      fetchSpy
        .mockImplementationOnce(async () => tokenExpired())
        .mockImplementationOnce(async () => new Response(JSON.stringify({ token: 'refreshed' })));
      Shipbook.flush();
      await settle();

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData', 'auth/refreshSdkToken', 'sessions/uploadSavedData']);
      expect(bodyOf(2)).toEqual({ token: 'token', appKey: 'key1' });
      expect(headersOf(2).has('Authorization')).toBe(false);
      expect(headersOf(3).get('Authorization')).toBe('Bearer refreshed');
      expect(bodyOf(3)).toEqual(bodyOf(1));
      expect(sessionManager.token).toBe('refreshed');
      expect(await storage.arraySize('session_data')).toBe(0);

      log.e('next');
      await settle();
      Shipbook.flush();
      await settle();

      expect(requestedPaths().slice(4)).toEqual(['sessions/uploadSavedData']);
      expect(headersOf(4).get('Authorization')).toBe('Bearer refreshed');
      expect(uploadedMessages()).toEqual(['after the hour', 'after the hour', 'next']);
    });
  });

  describe('a login that was rejected', () => {
    test.each([
      ['a busy 429', 429, {}, 'backing off until 2026-11-09T12:05:00.000Z: the server answered 429'],
      ['a refused 401', 401, { [PAUSE_HEADER]: '120' }, 'paused until 2026-11-09T12:02:00.000Z: the server answered 401 with x-shipbook-pause 120']
    ])('by %s reports the signal and does not blame the app key', async (_name, status, headers, warning) => {
      const warn = jest.spyOn(InnerLog, 'w');
      const error = jest.spyOn(InnerLog, 'e');
      fetchSpy.mockImplementation(async () => rejected(status, headers));

      await Shipbook.start('app1', 'key1');

      expect(warn.mock.calls).toEqual([[warning]]);
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('check appId/appKey'));
    });

    test('by a 401 with neither signal still says to check the app id and key', async () => {
      const warn = jest.spyOn(InnerLog, 'w');
      const error = jest.spyOn(InnerLog, 'e');
      fetchSpy.mockImplementation(async () => rejected(401, { 'Retry-After': '120' }));

      await Shipbook.start('app1', 'key1');

      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('loginSdk rejected with 401 — check appId/appKey. Will not retry.'));
    });
  });

  describe('logout', () => {
    test('starts a new session, but not while paused', async () => {
      await Shipbook.start('app1', 'key1');
      Shipbook.logout();
      await settle();
      expect(requestedPaths()).toEqual(['auth/loginSdk', 'auth/loginSdk']);

      fetchSpy.mockImplementation(async () => rejected(429, { [PAUSE_HEADER]: '3600' }));
      Shipbook.logout();
      await settle();
      Shipbook.logout();
      await settle();

      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
  });

  describe('a stored pause', () => {
    test('that is still valid starts the SDK paused, until its time passes', async () => {
      const warn = jest.spyOn(InnerLog, 'w');
      const pause = { appId: 'app1', sdkVersion, until: NOW + HOUR };
      await storage.setObj('pause', pause);

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();
      const log = Shipbook.getLogger('test');
      log.e('dropped');
      await settle();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await storage.arraySize('session_data')).toBe(0);
      expect(await storage.getObj('pause')).toEqual(pause);
      expect(warn.mock.calls).toEqual([
        ['paused until 2026-11-09T13:00:00.000Z (from an earlier run); nothing will be sent']
      ]);

      now += HOUR;
      log.e('after the pause');
      await settle();

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData']);
      expect(uploadedMessages()).toEqual(['after the pause']);
    });

    test('that ends exactly 30 days ahead is still valid', async () => {
      await storage.setObj('pause', { appId: 'app1', sdkVersion, until: NOW + MAX_PAUSE });

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await storage.getItem('pause')).not.toBeNull();
    });

    test.each([
      ['for another app', JSON.stringify({ appId: 'app2', sdkVersion, until: NOW + HOUR })],
      ['of another SDK version', JSON.stringify({ appId: 'app1', sdkVersion: 'core:0.0.1/client:0.0.1/browser:0.0.1', until: NOW + HOUR })],
      ['whose time already passed', JSON.stringify({ appId: 'app1', sdkVersion, until: NOW })],
      ['that ends more than 30 days ahead', JSON.stringify({ appId: 'app1', sdkVersion, until: NOW + MAX_PAUSE + 1 })],
      ['that is not a pause record', 'true']
    ])('%s is removed and start logs in', async (_name, stored) => {
      await storage.setItem('pause', stored);

      expect(await Shipbook.start('app1', 'key1')).toBe(SESSION_URL);

      expect(await storage.getItem('pause')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    test('that is corrupt is removed and start logs in', async () => {
      await storage.setItem('pause', '�� not json');
      storage.corruptKeys.add('pause');

      expect(await Shipbook.start('app1', 'key1')).toBe(SESSION_URL);

      expect(await storage.getItem('pause')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('an upload the server did not take', () => {
    const MAX_TIME = 5 * 1000;

    // Stands in for the server: each upload gets the next answer, a 200 once they run out, and only a 200 keeps the rows.
    const answerUploads = (...answers: Array<() => Response>) => {
      const arrived: (string | undefined)[] = [];
      fetchSpy.mockImplementation(async (url, init) => {
        if (!isUpload(url)) return loginOk();
        const response = answers.length ? answers.shift()!() : new Response('');
        if (response.ok) arrived.push(...sessionsOf(init).flatMap(session => session.logs));
        return response;
      });
      return arrived;
    };
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'Date'] });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    test.each([
      ['answered 500', () => rejected(500)],
      ['answered 502 with Retry-After', () => rejected(502, { 'Retry-After': '120' })],
      ['answered 500 with a body that breaks off', () => Object.assign(rejected(500), { text: async () => { throw new TypeError('network error'); } })],
      ['that got no answer', () => { throw new TypeError('Failed to fetch'); }]
    ])('an upload %s stays on the device, is sent again and arrives once', async (_name, answer) => {
      await Shipbook.start('app1', 'key1');
      const arrived = answerUploads(answer);
      const log = Shipbook.getLogger('test');
      log.e('in the failed upload');
      await settle();
      await flush();

      expect(arrived).toEqual([]);
      expect(storedTypes()).toEqual(['token', 'message']);
      expect(storedMessages()).toEqual(['in the failed upload']);

      log.e('next');
      await settle();
      await flush();
      await flush();

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData', 'sessions/uploadSavedData']);
      expect(arrived).toEqual(['in the failed upload', 'next']);
      expect(uploadedSessions().slice(1).map(session => session.token)).toEqual(['token', 'token']);
      expect(await storage.arraySize('session_data')).toBe(0);
      expect(sessionManager.token).toBe('token');
    });

    test.each([403, 404])('an upload answered %i is dropped, as before: it would be refused again', async status => {
      await Shipbook.start('app1', 'key1');
      const arrived = answerUploads(() => rejected(status));
      const log = Shipbook.getLogger('test');
      log.e('in the refused upload');
      await settle();
      await flush();

      expect(await storage.arraySize('session_data')).toBe(0);

      log.e('next');
      await settle();
      await flush();

      expect(arrived).toEqual(['next']);
    });

    test('is tried again by the timer after a wait that doubles up to 300 seconds, and an upload that arrives resets it', async () => {
      await Shipbook.start('app1', 'key1');
      let down = true;
      const arrived = answerUploads();
      const server = fetchSpy.getMockImplementation()!;
      fetchSpy.mockImplementation(async (url, init) => {
        if (down) throw new TypeError('Failed to fetch');
        return server(url, init);
      });
      const log = Shipbook.getLogger('test');
      log.e('kept');
      await settle();
      await wait(MAX_TIME);
      expect(uploads()).toHaveLength(1);

      let tries = 1;
      for (const seconds of [10, 20, 40, 80, 160, 300, 300]) {
        await wait(seconds * 1000 - 1);
        expect(uploads()).toHaveLength(tries);
        await wait(1);
        expect(uploads()).toHaveLength(++tries);
      }

      down = false;
      await wait(300 * 1000);
      expect(arrived).toEqual(['kept']);

      log.e('after the outage');
      await settle();
      await wait(MAX_TIME);
      expect(arrived).toEqual(['kept', 'after the outage']);
      expect(await storage.arraySize('session_data')).toBe(0);
    });

    test('answered 503 goes up when the back-off ends, without a new log', async () => {
      await Shipbook.start('app1', 'key1');
      const arrived = answerUploads(() => rejected(503, { 'Retry-After': '60' }));
      Shipbook.getLogger('test').e('kept');
      await settle();
      await flush();

      for (let seconds = 0; seconds < 50; seconds += 10) await wait(10 * 1000);
      expect(uploads()).toHaveLength(1);

      await wait(10 * 1000);
      expect(uploads()).toHaveLength(2);
      expect(arrived).toEqual(['kept']);
    });

    test('because its token expired and could not be refreshed stays on the device', async () => {
      await Shipbook.start('app1', 'key1');
      Shipbook.getLogger('test').e('kept');
      await settle();
      fetchSpy
        .mockImplementationOnce(async () => new Response(JSON.stringify({ name: 'TokenExpired' }), { status: 401, statusText: 'TokenExpired' }))
        .mockImplementationOnce(async () => rejected(500));
      await flush();

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData', 'auth/refreshSdkToken']);
      expect(sessionManager.token).toBeUndefined();
      expect(storedMessages()).toEqual(['kept']);
    });

    test('because another request replaced its token meanwhile is sent again under the new one', async () => {
      await Shipbook.start('app1', 'key1');
      const arrived = answerUploads(() => {
        sessionManager.token = 'token2';
        return rejected(401);
      });
      Shipbook.getLogger('test').e('kept');
      await settle();
      await flush();
      expect(storedMessages()).toEqual(['kept']);

      await flush();
      expect(arrived).toEqual(['kept']);
      expect(headersOf(2).get('Authorization')).toBe('Bearer token2');
    });

    test('a row saved while an upload reads the storage is uploaded with its token', async () => {
      await Shipbook.start('app1', 'key1');
      const log = Shipbook.getLogger('test');
      log.e('first');
      await settle();
      const pop = storage.popAllArrayObj.bind(storage);
      jest.spyOn(storage, 'popAllArrayObj').mockImplementationOnce(async key => {
        const rows = await pop(key);
        log.e('during the read');
        await settle();
        return rows;
      });
      Shipbook.flush();
      await settle();
      await settle();
      await flush();

      expect(uploadedSessions()).toEqual([{ token: 'token', logs: ['first'] }, { token: 'token', logs: ['during the read'] }]);
    });

    test('storage that passed its limit is emptied, and the next row is saved with its token', async () => {
      await Shipbook.start('app1', 'key1');
      const log = Shipbook.getLogger('test');
      log.e('before the limit');
      await settle();
      await storage.pushArrayObj('session_data', Array.from({ length: 5000 }, () => ({ type: 'message', data: { message: 'old' } })));

      log.e('after the limit');
      await settle();

      expect(storedTypes()).toEqual(['token', 'message']);
      expect(storedMessages()).toEqual(['after the limit']);
    });

    describe('or that has to outlive its page', () => {
      const large = (number: number) => `${number} ${'x'.repeat(4000)}`;
      const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
      const numbers = (messages: (string | undefined)[]) => messages.map(message => Number(message!.split(' ')[0]));
      const hide = async () => {
        backgroundCallbacks.forEach(callback => callback());
        await settle();
      };

      test('goes with keepalive when it fits, and without it when it is too large or a retry', async () => {
        await Shipbook.start('app1', 'key1');
        const log = Shipbook.getLogger('test');
        const flushed = async (message: string) => {
          log.e(message);
          await settle();
          await flush();
        };

        await flushed('small');
        await flushed('x'.repeat(70 * 1024));
        await flushed('\u20ac'.repeat(25 * 1024)); // 25 K characters, 75 KiB in UTF-8
        fetchSpy.mockImplementationOnce(async () => rejected(500));
        await flushed('fails first');
        await flush();
        await flushed('after the retry arrived');

        expect(uploads().map(init => init.keepalive)).toEqual([true, undefined, undefined, true, undefined, true]);
      });

      test('carries the newest rows that fit when the tab is hidden, and the timer sends the older ones', async () => {
        await Shipbook.start('app1', 'key1');
        const log = Shipbook.getLogger('test');
        range(0, 30).forEach(number => log.e(large(number)));
        await settle();
        const push = jest.spyOn(storage, 'pushArrayObj');

        await hide();

        expect(push.mock.calls.map(([, , leaving]) => leaving)).toEqual([true]);
        expect(uploads()).toHaveLength(1);
        const [hidden] = uploads();
        const sent = numbers(uploadedMessages());
        expect(hidden.keepalive).toBe(true);
        expect(Buffer.byteLength(hidden.body as string)).toBeLessThanOrEqual(60 * 1024);
        expect(uploadedSessions().map(session => session.token)).toEqual(['token']);
        expect(sent.length).toBeGreaterThan(5);
        expect(sent).toEqual(range(30 - sent.length, 30));
        expect(numbers(storedMessages())).toEqual(range(0, 30 - sent.length));

        await wait(MAX_TIME);

        expect(uploads()).toHaveLength(2);
        expect(numbers(uploadedMessages().slice(sent.length))).toEqual(range(0, 30 - sent.length));
        expect(await storage.arraySize('session_data')).toBe(0);
      });

      describe('when no storage answers the page any more', () => {
        const leave = () => backgroundCallbacks.forEach(callback => callback());
        // Only what is asked for before the event ends counts: from here on the page is as good as gone.
        const microtasks = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
        const stopStorage = () => {
          jest.spyOn(storage, 'arraySize').mockImplementation(() => new Promise(() => {}));
          jest.spyOn(storage, 'popAllArrayObj').mockImplementation(() => new Promise(() => {}));
        };
        const nextPage = async () => {
          jest.mocked(storage.arraySize).mockRestore();
          jest.mocked(storage.popAllArrayObj).mockRestore();
          // The next page starts at another time, which is what tells its login from this one.
          while (new Date().getTime() === started) await settle();
          logManager.config({ appenders: [], loggers: [] });
          Shipbook.init({ storage, platform, eventManager, exceptionHandler, platformVersion: '1.2.3' });
          sessionManager.token = undefined;
          fetchSpy.mockClear();
          fetchSpy.mockImplementation(async () => loginOk());
          now += 10 * 60 * 1000;
          await Shipbook.start('app1', 'key1');
          await settle();
        };
        let started: number;

        beforeEach(() => { started = new Date().getTime(); });

        test('what was just written goes with its own upload, under its token', async () => {
          await Shipbook.start('app1', 'key1');
          stopStorage();
          Shipbook.getLogger('test').e('just before');
          await microtasks();
          leave();
          await microtasks();

          expect(uploads().map(init => init.keepalive)).toEqual([true]);
          expect(uploadedSessions()).toEqual([{ token: 'token', logs: ['just before'] }]);
          await nextPage();
          expect(uploads()).toHaveLength(0);
        });

        test('what is too large for it is written at once, and the next page sends it', async () => {
          await Shipbook.start('app1', 'key1');
          stopStorage();
          const push = jest.spyOn(storage, 'pushArrayObj');
          range(0, 30).forEach(number => Shipbook.getLogger('test').e(large(number)));
          await microtasks();
          leave();
          await microtasks();

          expect(uploads()).toHaveLength(0);
          expect(push.mock.calls.map(([, , leaving]) => leaving)).toEqual([true]);
          await nextPage();
          expect(uploadedSessions().map(({ token }) => token)).toEqual(['token']);
          expect(numbers(uploadedMessages())).toEqual(range(0, 30));
        });

        test.each([500, 503])('after an upload answered %i it is written at once, and the next page sends it with the rows of that upload', async status => {
          await Shipbook.start('app1', 'key1');
          answerUploads(() => rejected(status));
          Shipbook.getLogger('test').e('refused');
          await settle();
          await flush();
          stopStorage();
          const push = jest.spyOn(storage, 'pushArrayObj');
          Shipbook.getLogger('test').e('just before');
          await microtasks();
          leave();
          await microtasks();

          expect(uploads()).toHaveLength(1);
          expect(push.mock.calls.map(([, , leaving]) => leaving)).toEqual([true]);
          await nextPage();
          expect(uploadedSessions().every(({ token }) => token === 'token')).toBe(true);
          expect(uploadedMessages()).toEqual(['refused', 'just before']);
        });

        test('what was written while the login is out, also at two times, is one session for the next page', async () => {
          let endLogin!: (error: Error) => void;
          fetchSpy.mockImplementation(() => new Promise((_resolve, reject) => { endLogin = reject; }));
          Shipbook.start('app1', 'key1');
          await settle();
          const log = Shipbook.getLogger('test');
          log.e('first');
          await settle();
          leave();
          log.e('second');
          await settle();
          stopStorage();
          log.e('third');
          await microtasks();
          leave();
          await microtasks();

          expect(uploads()).toHaveLength(0);
          endLogin(new TypeError('Failed to fetch'));
          await settle();
          await nextPage();
          expect(uploadedSessions()).toEqual([
            { login: expect.objectContaining({ appId: 'app1', appKey: 'key1' }), logs: ['first', 'second', 'third'] }
          ]);
        });
      });

      test('never splits the rows of a login: two uploads would make two sessions of them', async () => {
        await Shipbook.start('app1', 'key1');
        await storage.pushArrayObj('session_data', [
          { type: 'login', data: { appId: 'app1' } },
          ...range(0, 30).map(number => ({ type: 'message', data: { type: 'message', message: large(number) } }))
        ]);
        Shipbook.getLogger('test').e('30 written in this session');
        await settle();
        const sent = () => uploadedSessions().map(session => ({ login: !!session.login, rows: numbers(session.logs) }));

        await hide();
        expect(sent()).toEqual([{ login: false, rows: [30] }]);

        await wait(MAX_TIME);
        expect(sent()).toEqual([{ login: false, rows: [30] }, { login: true, rows: range(0, 30) }]);
      });

      test('stays in storage when the last upload failed: the retry does not outlive the page', async () => {
        await Shipbook.start('app1', 'key1');
        const arrived = answerUploads(() => rejected(500));
        Shipbook.getLogger('test').e('kept');
        await settle();
        await flush();

        await hide();
        expect(uploads()).toHaveLength(1);
        expect(storedMessages()).toEqual(['kept']);

        await wait(2 * MAX_TIME);
        expect(arrived).toEqual(['kept']);
      });
    });
  });

  describe('a row written before its token arrives', () => {
    let answerToken: (response: Response) => void;
    let failToken: (error: Error) => void;
    const holdNextRequest = () => fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
      answerToken = resolve;
      failToken = reject;
    }));
    const startHeld = async () => {
      holdNextRequest();
      const started = Shipbook.start('app1', 'key1');
      await settle();
      return { started };
    };

    test("a log and a user written while the login is out are uploaded under the session's token, not as a session of their own", async () => {
      const { started } = await startHeld();
      Shipbook.getLogger('test').e('while the login is out');
      Shipbook.registerUser('user1');
      await settle();
      expect(storedTypes()).toEqual([]);

      answerToken(loginOk());
      expect(await started).toBe(SESSION_URL);
      await settle();

      expect(uploadedSessions()).toEqual([{ token: 'token', user: { userId: 'user1' }, logs: ['while the login is out'] }]);
      expect(await storage.arraySize('session_data')).toBe(0);
    });

    test('a log written while the answer of the login is being read is uploaded under its token', async () => {
      const { started } = await startHeld();
      const answer = await loginOk().json();
      answerToken(Object.assign(loginOk(), {
        json: async () => {
          Shipbook.getLogger('test').e('while the answer is read');
          await settle();
          return answer;
        }
      }));
      await started;
      await settle();

      expect(uploadedSessions()).toEqual([{ token: 'token', logs: ['while the answer is read'] }]);
    });

    test('a start with no connection still saves with its login, and the next start uploads it', async () => {
      const { started } = await startHeld();
      const log = Shipbook.getLogger('test');
      log.e('while the login is out');
      await settle();
      expect(storedTypes()).toEqual([]);

      failToken(new TypeError('Failed to fetch'));
      expect(await started).toBeUndefined();
      await settle();
      log.e('after the login failed');
      await settle();

      expect(storedTypes()).toEqual(['login', 'message', 'message']);
      expect(storedMessages()).toEqual(['while the login is out', 'after the login failed']);

      // The next page starts at another time, which is what tells its login from this one.
      await new Promise(resolve => setTimeout(resolve, 5));
      logManager.config({ appenders: [], loggers: [] });
      Shipbook.init({ storage, platform, eventManager, exceptionHandler, platformVersion: '1.2.3' });
      expect(await Shipbook.start('app1', 'key1')).toBe(SESSION_URL);
      await settle();

      expect(uploadedSessions()).toEqual([
        { login: expect.objectContaining({ appId: 'app1', appKey: 'key1' }), logs: ['while the login is out', 'after the login failed'] }
      ]);
    });

    test('a tab hidden while the login is out saves what waits for the token with its login, and it still goes up in the one session of the page', async () => {
      const { started } = await startHeld();
      const log = Shipbook.getLogger('test');
      log.e('while the login is out');
      await settle();
      expect(storedTypes()).toEqual([]);

      backgroundCallbacks.forEach(callback => callback());
      await settle();
      expect(storedTypes()).toEqual(['login', 'message']);
      log.e('after the tab was hidden');

      answerToken(loginOk());
      await started;
      await settle();
      await flush();

      expect(uploadedSessions().every(({ token, login }) => token === 'token' && !login)).toBe(true);
      expect(uploadedMessages()).toEqual(['while the login is out', 'after the tab was hidden']);
      expect(await storage.arraySize('session_data')).toBe(0);
    });

    test("a log waits through a login whose configuration replaces the cloud appender", async () => {
      const { started } = await startHeld();
      Shipbook.getLogger('test').e('while the login is out');
      await settle();

      answerToken(loginOk(SESSION_URL, {
        appenders: [{ ...cloudConfig.appenders[0], name: 'renamed' }],
        loggers: [{ ...cloudConfig.loggers[0], appenderRef: 'renamed' }]
      }));
      await started;
      await settle();
      Shipbook.flush();
      await settle();

      expect(uploadedSessions()).toEqual([{ token: 'token', logs: ['while the login is out'] }]);
    });

    test('keeps at most 5000 rows in memory, the newest ones', async () => {
      const { started } = await startHeld();
      const log = Shipbook.getLogger('test');
      for (let number = 0; number < 5003; number++) log.e(String(number));
      await settle();

      answerToken(loginOk());
      await started;
      await settle();

      const messages = uploadedMessages();
      expect(messages).toHaveLength(5000);
      expect([messages[0], messages[4999]]).toEqual(['3', '5002']);
    });

    test.each([
      ['during the refresh', async () => { Shipbook.getLogger('test').e('in the refresh'); return sessionManager.refreshToken(); }],
      ['just before it, while the storage is read', () => new Promise<boolean>(resolve => {
        jest.spyOn(storage, 'arraySize').mockImplementationOnce(async () => {
          void sessionManager.refreshToken().then(resolve);
          return 0;
        });
        Shipbook.getLogger('test').e('in the refresh');
      })]
    ])('a log written %s is uploaded under the new token', async (_name, refreshWithLog) => {
      await Shipbook.start('app1', 'key1');
      holdNextRequest();
      const refreshed = refreshWithLog();
      await settle();
      expect(storedTypes()).toEqual([]);

      answerToken(new Response(JSON.stringify({ token: 'token2' })));
      expect(await refreshed).toBe(true);
      await settle();
      Shipbook.flush();
      await settle();

      expect(uploadedSessions()).toEqual([{ token: 'token2', logs: ['in the refresh'] }]);
    });

    test('a log written during a token refresh that fails is saved with the login, as before', async () => {
      await Shipbook.start('app1', 'key1');
      holdNextRequest();
      const refreshed = sessionManager.refreshToken();
      Shipbook.getLogger('test').e('in the refresh');
      await settle();

      answerToken(rejected(500));
      expect(await refreshed).toBe(false);
      await settle();

      expect(storedTypes()).toEqual(['login', 'message']);
    });
  });

  describe('the events config', () => {
    const INTERVAL = 30 * 1000;
    const openConfig: ConfigResponse = { ...cloudConfig, events: { screenEvent: true, appEvent: true } };
    const closedConfig: ConfigResponse = { ...cloudConfig, events: { screenEvent: false, appEvent: false } };
    const offConfig: ConfigResponse = { appenders: [], loggers: [], events: {} };

    const withCloud = (settings: Record<string, unknown>): ConfigResponse =>
      ({ ...openConfig, appenders: [{ ...cloudConfig.appenders[0], config: { ...cloudConfig.appenders[0].config, ...settings } }] });

    const serve = (config?: ConfigResponse) => {
      fetchSpy.mockImplementation(async url =>
        new Response(isUpload(url) ? '' : JSON.stringify({ token: 'token', sessionUrl: SESSION_URL, config })));
    };
    const startWith = async (config?: ConfigResponse) => {
      serve(config);
      return Shipbook.start('app1', 'key1');
    };
    const renewed = (config?: ConfigResponse) => new Response(JSON.stringify({ token: 'token2', config }));
    const renew = async (config?: ConfigResponse) => {
      fetchSpy.mockImplementationOnce(async () => renewed(config));
      expect(await sessionManager.refreshToken()).toBe(true);
    };
    const tokenExpired = async () =>
      new Response(JSON.stringify({ name: 'TokenExpired' }), { status: 401, statusText: 'TokenExpired' });
    const screen = async (...names: string[]) => {
      names.forEach(name => Shipbook.screen(name));
      await settle();
    };
    const log = async (message: string) => {
      Shipbook.getLogger('test').e(message);
      await settle();
    };
    const changeState = (state: AppState) => stateCallbacks.forEach(callback => callback(state));
    const restart = () => {
      logManager.config({ appenders: [], loggers: [] });
      Shipbook.init({ storage, platform, eventManager, exceptionHandler, platformVersion: '1.2.3' });
    };

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'Date'] });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    test.each<[string, ConfigResponse | undefined, string[]]>([
      ['that opens both types', openConfig, ['Home', 'active']],
      ['that closes one type', { ...openConfig, events: { screenEvent: true, appEvent: false } }, ['Home']],
      ['that does not name one type', { ...openConfig, events: { appEvent: true } }, ['active']],
      ['with types and fields this SDK does not know', { ...openConfig, events: { screenEvent: true, futureEvent: true }, limits: { eventsPerSession: 0 }, version: 'v1', future: { a: 1 } }, ['Home']],
      ['whose value for a type is not true', { ...openConfig, events: { screenEvent: 'yes' as unknown as boolean } }, []],
      ['that turns automatic events off', { ...openConfig, eventLoggingDisabled: true }, ['Home']],
      ['with no type', { ...openConfig, events: {} }, []],
      ['without events', cloudConfig, []]
    ])('a config %s decides which events are sent, and never the logs', async (_name, config, events) => {
      await startWith(config);
      await screen('Home');
      changeState('active');
      await settle();
      await log('a log');
      await wait(INTERVAL);

      expect(uploadedMessages()).toEqual([...events, 'a log']);
      expect(await storage.arraySize('session_data')).toBe(0);
    });

    test('a login answered without a config closes every event; the logs keep the config they had', async () => {
      await storage.setObj('config', openConfig);

      expect(await startWith(undefined)).toBe(SESSION_URL);
      await screen('Home');
      changeState('active');
      await log('a log');
      await wait(INTERVAL);

      expect(uploadedMessages()).toEqual(['a log']);
    });

    describe('a token renewal', () => {
      test('applies and saves the config it brings, with no login and in the same session', async () => {
        const changed = { ...openConfig, events: { screenEvent: true, appEvent: false } };
        await startWith(openConfig);
        await log('first');
        fetchSpy.mockImplementationOnce(tokenExpired).mockImplementationOnce(async () => renewed(changed));
        await flush();
        changeState('active');
        await screen('Home');
        await wait(INTERVAL);

        expect(requestedPaths()).toEqual([
          'auth/loginSdk', 'sessions/uploadSavedData', 'auth/refreshSdkToken', 'sessions/uploadSavedData', 'sessions/uploadSavedData'
        ]);
        expect(uploadedSessions()).toEqual([
          { token: 'token', logs: ['first'] },
          { token: 'token', logs: ['first'] },
          { token: 'token2', logs: ['Home'] }
        ]);
        expect(await storage.getObj('config')).toEqual(changed);
      });

      test('follows a 401 that names TokenExpired in its body only (an empty status text, as over HTTP/2), and the upload goes again with the new token', async () => {
        const changed = { ...openConfig, events: { screenEvent: true, appEvent: false } };
        await startWith(openConfig);
        await log('first');
        fetchSpy
          .mockImplementationOnce(async () => new Response(JSON.stringify({ name: 'TokenExpired', message: 'Token Expired' }), { status: 401, statusText: '' }))
          .mockImplementationOnce(async () => renewed(changed));
        await flush();

        expect(requestedPaths()).toEqual(['auth/loginSdk', 'sessions/uploadSavedData', 'auth/refreshSdkToken', 'sessions/uploadSavedData']);
        expect(headersOf(1).get('Authorization')).toBe('Bearer token');
        expect(headersOf(3).get('Authorization')).toBe('Bearer token2');
        expect(sessionManager.token).toBe('token2');
        expect(await storage.getObj('config')).toEqual(changed);

        changeState('active');
        await screen('Home');
        await wait(INTERVAL);

        expect(uploadedMessages()).toEqual(['first', 'first', 'Home']);
        expect(storedMessages()).toEqual([]);
      });

      test('applies its loggers too', async () => {
        await startWith(openConfig);
        await renew({ ...openConfig, loggers: [{ ...cloudConfig.loggers[0], severity: 'Error' }] });
        Shipbook.getLogger('test').i('info is off now');
        await log('an error');
        await flush();

        expect(uploadedMessages()).toEqual(['an error']);
      });

      test('that brings the same config keeps the logs that wait for the flush severity', async () => {
        const config = { ...openConfig, appenders: [{ ...cloudConfig.appenders[0], config: { maxTime: 5, flushSeverity: 'Warning' } }] };
        await startWith(config);
        Shipbook.getLogger('test').i('context');
        await settle();
        await renew(config);
        await log('boom');
        await flush();

        expect(uploadedMessages()).toEqual(['context', 'boom']);
      });

      test('that opens a type starts it', async () => {
        await startWith(closedConfig);
        await screen('closed');
        changeState('inactive');
        await renew(openConfig);
        await screen('open');
        changeState('active');
        await settle();
        await wait(INTERVAL);

        expect(uploadedMessages()).toEqual(['open', 'active']);
      });

      test('that closes a type stops it at once and drops its unsent rows, not the logs', async () => {
        await startWith(openConfig);
        await screen('unsent');
        await log('a log');
        await renew(closedConfig);
        expect(storedMessages()).toEqual(['unsent', 'a log']);

        await screen('closed');
        changeState('active');
        await flush();

        expect(uploadedMessages()).toEqual(['a log']);
        expect(await storage.arraySize('session_data')).toBe(0);
      });

      test('that closes a type uploads nothing when only its rows were left', async () => {
        await startWith(openConfig);
        await screen('unsent');
        await renew(closedConfig);
        await wait(INTERVAL);

        expect(uploads()).toHaveLength(0);
        expect(await storage.arraySize('session_data')).toBe(0);
      });

      test.each<[string, () => Response, string[]]>([
        ['is taken', () => new Response(''), []],
        ['fails', () => rejected(500), ['refused']]
      ])('that brings Off silences the device until its next start, also when the refused upload, sent once more, %s', async (_name, answer, left) => {
        await startWith(openConfig);
        await log('refused');
        fetchSpy
          .mockImplementationOnce(tokenExpired)
          .mockImplementationOnce(async () => {
            await log('during the renewal');
            return renewed(offConfig);
          })
          .mockImplementationOnce(async () => answer());
        await flush();
        await settle();
        const silent = ['auth/loginSdk', 'sessions/uploadSavedData', 'auth/refreshSdkToken', 'sessions/uploadSavedData'];
        expect(requestedPaths()).toEqual(silent);

        await log('after');
        await screen('Home');
        changeState('background');
        backgroundCallbacks.forEach(callback => callback());
        await flush();
        for (let hours = 0; hours < 3; hours++) await wait(HOUR);
        expect(requestedPaths()).toEqual(silent);
        expect(storedMessages().sort()).toEqual(['during the renewal', ...left]);
        expect(await storage.getObj('config')).toEqual(offConfig);

        fetchSpy.mockClear();
        restart();
        await startWith(openConfig);
        await settle();
        expect(uploadedMessages().sort()).toEqual(['during the renewal', ...left]);
      });

      test('that brings Off while a log and an event are being saved leaves no timer that uploads them', async () => {
        await startWith(openConfig);
        const slow = () => new Promise<number>(resolve => setImmediate(() => resolve(0)));
        jest.spyOn(storage, 'arraySize').mockImplementationOnce(slow).mockImplementationOnce(slow);
        Shipbook.getLogger('test').e('a log');
        Shipbook.screen('Home');
        await renew(offConfig);
        await settle();
        expect(storedMessages().sort()).toEqual(['Home', 'a log']);
        await wait(HOUR);

        expect(uploads()).toHaveLength(0);
      });

      test('answered without a config closes every event; the logs keep the config they had', async () => {
        await startWith(openConfig);
        await screen('unsent');
        await renew();
        await screen('Home');
        changeState('active');
        await log('a log');
        await wait(INTERVAL);

        expect(uploadedMessages()).toEqual(['a log']);
      });

      test('that fails keeps the config', async () => {
        await startWith(openConfig);
        fetchSpy.mockImplementationOnce(async () => rejected(500));
        expect(await sessionManager.refreshToken()).toBe(false);
        await screen('Home');

        expect(storedMessages()).toEqual(['Home']);
        expect(await storage.getObj('config')).toEqual(openConfig);
      });

      test('answered after another app was started does not touch its config', async () => {
        await startWith(openConfig);
        fetchSpy.mockImplementationOnce(async () => {
          await Shipbook.start('app2', 'key2');
          return renewed(offConfig);
        });
        await sessionManager.refreshToken();
        await screen('Home');

        expect(storedMessages()).toEqual(['Home']);
        expect(await storage.getObj('config')).toEqual(openConfig);
      });
    });

    describe('before the config of a session', () => {
      const offline = async () => {
        fetchSpy.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
        await Shipbook.start('app1', 'key1');
      };
      // Runs while the login is out, and lets it be answered afterwards.
      const whileLoginIsOut = async (config: ConfigResponse, run: () => Promise<void>) => {
        serve(config);
        const server = fetchSpy.getMockImplementation()!;
        let answer!: () => void;
        const held = new Promise<void>(resolve => { answer = resolve; });
        fetchSpy.mockImplementationOnce(async (url, init) => {
          await held;
          return server(url, init);
        });
        const started = Shipbook.start('app1', 'key1');
        await settle();
        await run();
        answer();
        await started;
        await settle();
      };

      test('the saved one is used at once, also with no network, and the next start sends what it let through', async () => {
        await startWith({ ...openConfig, events: { screenEvent: true } });
        restart();

        await offline();
        await screen('offline');
        changeState('active');
        await settle();
        expect(storedTypes()).toEqual(['login', 'screenEvent']);

        restart();
        await startWith(openConfig);
        await settle();
        expect(uploadedMessages()).toEqual(['offline']);
      });

      test.each<[string, ConfigResponse | undefined]>([
        ['with none saved', undefined],
        ['with one saved before events existed', cloudConfig]
      ])('%s events wait in memory, and are sent when the config opens them', async (_name, saved) => {
        if (saved) await storage.setObj('config', saved);
        else await storage.removeItem('config');

        await whileLoginIsOut(openConfig, async () => {
          await screen('Home');
          changeState('active');
          await settle();
          await log('a log');
          expect(storedTypes()).toEqual([]);
        });
        await wait(INTERVAL);

        expect(uploadedMessages().sort()).toEqual(['Home', 'a log', 'active']);
        expect(new Set(uploadedSessions().map(session => session.token))).toEqual(new Set(['token']));
      });

      test('events that waited are dropped when the config closes them; a log is not', async () => {
        await whileLoginIsOut({ ...openConfig, events: { appEvent: true } }, async () => {
          await screen('Home');
          changeState('active');
          await log('a log');
        });
        await wait(INTERVAL);

        expect(uploadedMessages().sort()).toEqual(['a log', 'active']);
      });

      test('at most 100 events wait, the newest ones', async () => {
        await whileLoginIsOut(openConfig, () => screen(...Array.from({ length: 103 }, (_, number) => String(number))));
        await wait(INTERVAL);

        expect(uploadedMessages()).toEqual(Array.from({ length: 100 }, (_, index) => String(index + 3)));
      });

      test('events of a start that got no config are never written to storage', async () => {
        await offline();
        await screen('Home');
        await wait(INTERVAL);
        expect(storedTypes()).toEqual([]);

        await log('a log');
        expect(storedTypes()).toEqual(['login', 'message']);
      });

      test('a config saved with automatic events off captures none while it waits', async () => {
        await storage.setObj('config', { ...cloudConfig, eventLoggingDisabled: true });

        await whileLoginIsOut(openConfig, async () => changeState('active'));
        await wait(INTERVAL);

        expect(uploadedMessages()).toEqual([]);
      });
    });

    describe('path events', () => {
      const pathConfig: ConfigResponse = { ...cloudConfig, events: { screenEvent: true, pathEvent: true } };
      const go = (path: string, event = PathChange.Push) => {
        const from = currentPath;
        currentPath = path;
        pathCallbacks.forEach(callback => callback(event, path, from));
      };
      const uploadedPaths = () => uploads()
        .flatMap(init => JSON.parse(init.body as string) as { token?: string; logs: { type: string; event: string; path: string; from?: string }[] }[])
        .flatMap(({ token, logs }) => logs.filter(({ type }) => type === 'pathEvent')
          .map(({ event, path, from }) => [token, event, path, ...from === undefined ? [] : [from]]));

      beforeEach(async () => {
        currentPath = '/';
        await storage.removeItem('config');
      });

      test('the first page is a row with no path before it, and each change is one with it', async () => {
        await startWith(pathConfig);
        go('/orders');
        go('/login', PathChange.Replace);
        await settle();
        await wait(INTERVAL);

        const sessions = uploads().flatMap(init => JSON.parse(init.body as string) as { logs: Record<string, unknown>[] }[]);
        expect(sessions.flatMap(({ logs }) => logs)).toEqual([
          { type: 'pathEvent', event: 'load', path: '/', time: expect.any(String), orderId: expect.any(Number) },
          { type: 'pathEvent', event: 'push', path: '/orders', from: '/', time: expect.any(String), orderId: expect.any(Number) },
          { type: 'pathEvent', event: 'replace', path: '/login', from: '/orders', time: expect.any(String), orderId: expect.any(Number) }
        ]);
      });

      test.each<[string, ConfigResponse | undefined, number]>([
        ['with none saved', undefined, 1],
        ['with one saved that opens the type', pathConfig, 1],
        ['with one saved that names no events', cloudConfig, 1],
        ['with one saved that closes it', openConfig, 0],
        ['with one saved that turns automatic events off', { ...pathConfig, eventLoggingDisabled: true }, 0]
      ])('nothing watches before the saved config is read, and then what it says: %s', async (_name, saved, watching) => {
        if (saved) await storage.setObj('config', saved);
        serve(pathConfig);
        const server = fetchSpy.getMockImplementation()!;
        fetchSpy.mockImplementationOnce(async (url, init) => {
          expect(pathCallbacks.size).toBe(watching);
          return server(url, init);
        });
        let read = () => {};
        const getObj = jest.spyOn(storage, 'getObj');
        getObj.mockImplementation(async key => {
          if (key !== 'config') return undefined;
          await new Promise<void>(resolve => { read = resolve; });
          return saved as never;
        });
        const started = Shipbook.start('app1', 'key1');
        await settle();
        expect(pathCallbacks.size).toBe(0);
        go('/login', PathChange.Replace);
        read();
        await started;
        getObj.mockRestore();
        await settle();
        await wait(INTERVAL);

        expect(uploadedPaths()).toEqual([['token', 'load', '/login']]);
      });

      test('wait for the first config, and the saved one lets them through without a network', async () => {
        await startWith(pathConfig);
        await flush();
        restart();
        fetchSpy.mockClear().mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
        await Shipbook.start('app1', 'key1');
        await settle();

        expect(storedTypes()).toEqual(['login', 'pathEvent']);
      });

      test.each<[string, ConfigResponse | undefined]>([
        ['closes the type', { ...pathConfig, events: { screenEvent: true, pathEvent: false } }],
        ['does not name it', openConfig],
        ['turns automatic events off', { ...pathConfig, eventLoggingDisabled: true }],
        ['is missing', undefined]
      ])('none is captured when the config %s', async (_name, config) => {
        await startWith(config);
        go('/orders');
        await log('a log');
        await wait(INTERVAL);

        expect(uploadedMessages()).toEqual(['a log']);
        expect(pathCallbacks.size).toBe(0);
        Shipbook.logout();
        expect(pathCallbacks.size).toBe(0);
        await settle();
      });

      test.each<[string, ConfigResponse]>([
        ['closed', openConfig],
        ['with automatic events off, from before events existed', { ...cloudConfig, eventLoggingDisabled: true }]
      ])('a login that opens the type a saved config had %s begins with the first page, once', async (_name, saved) => {
        await storage.setObj('config', saved);
        await startWith(pathConfig);
        go('/orders');
        await settle();
        await wait(INTERVAL);

        expect(uploadedPaths()).toEqual([['token', 'load', '/'], ['token', 'push', '/orders', '/']]);
      });

      test('a renewal that opens the type starts it on the page the browser is on, and one that closes it stops it', async () => {
        await startWith(openConfig);
        go('/closed');
        await renew(pathConfig);
        go('/open');
        await settle();
        await wait(INTERVAL);
        const open = [['token2', 'load', '/closed'], ['token2', 'push', '/open', '/closed']];
        expect(uploadedPaths()).toEqual(open);

        await renew(openConfig);
        go('/closed-again');
        await settle();
        await wait(INTERVAL);
        expect(uploadedPaths()).toEqual(open);
      });

      test('a renewal that adds the appender with the type sends the first row to it', async () => {
        await startWith(offConfig);
        await renew(pathConfig);
        await settle();
        await wait(INTERVAL);

        expect(uploadedPaths()).toEqual([['token2', 'load', '/']]);
      });

      test('the session a logout starts has its first page too', async () => {
        await startWith(pathConfig);
        go('/account');
        await settle();
        await flush();
        fetchSpy.mockImplementationOnce(async () => new Response(JSON.stringify({ token: 'after', config: pathConfig })));
        Shipbook.logout();
        await settle();
        go('/login');
        await settle();
        await wait(INTERVAL);

        expect(uploadedPaths()).toEqual([
          ['token', 'load', '/'], ['token', 'push', '/account', '/'],
          ['after', 'load', '/account'], ['after', 'push', '/login', '/account']
        ]);
      });

      test.each([['with no config saved', false], ['with one saved', true]])('a logout while the login is out does not repeat the first page, %s', async (_name, saved) => {
        if (saved) await storage.setObj('config', pathConfig);
        serve(pathConfig);
        const server = fetchSpy.getMockImplementation()!;
        fetchSpy.mockImplementationOnce(async (url, init) => {
          Shipbook.logout();
          return server(url, init);
        });
        const started = Shipbook.start('app1', 'key1');
        Shipbook.logout();
        await started;
        await settle();
        await wait(INTERVAL);

        expect(uploadedPaths()).toEqual([['token', 'load', '/']]);
      });

      test('the first page of an app started after a back-off starts no login of its own', async () => {
        fetchSpy.mockImplementation(async () => rejected(429, { 'Retry-After': '60' }));
        await Shipbook.start('app1', 'key1');
        await wait(60 * 1000);
        serve(pathConfig);

        expect(await Shipbook.start('app2', 'key2')).toBe(SESSION_URL);
        expect(requestedPaths().filter(path => path === 'auth/loginSdk')).toHaveLength(2);
      });

      test('a start with another app begins again with the page it is on', async () => {
        await startWith(pathConfig);
        go('/shop');
        await settle();
        await flush();
        fetchSpy.mockImplementationOnce(async () => new Response(JSON.stringify({ token: 'other', config: pathConfig })));
        const started = Shipbook.start('app2', 'key2');
        go('/other');
        await started;
        await settle();
        await wait(INTERVAL);

        expect(uploadedPaths()).toEqual([['token', 'load', '/'], ['token', 'push', '/shop', '/'], ['other', 'load', '/other']]);
        expect(pathCallbacks.size).toBe(1);
      });
    });

    describe('uploading without a log', () => {
      test('events go up together, one interval after the first of them', async () => {
        await startWith(openConfig);
        await screen('Home');
        await wait(INTERVAL / 2);
        await screen('Settings');
        await wait(INTERVAL / 2 - 1);
        expect(uploads()).toHaveLength(0);

        await wait(1);
        expect(uploadedSessions()).toEqual([{ token: 'token', logs: ['Home', 'Settings'] }]);

        await wait(10 * INTERVAL);
        expect(uploads()).toHaveLength(1);
      });

      test('they leave a log below the flush severity waiting, as before, and it still brings its context when one flushes', async () => {
        const appenders = [{ ...cloudConfig.appenders[0], config: { maxTime: 5, flushSeverity: 'Warning' } }];
        await startWith({ ...openConfig, appenders });
        Shipbook.getLogger('test').i('context');
        await screen('Home');
        await wait(INTERVAL);
        expect(uploadedMessages()).toEqual(['Home']);

        await log('boom');
        await wait(5 * 1000);
        expect(uploadedMessages()).toEqual(['Home', 'context', 'boom']);
      });

      test('a log keeps its own time and takes the waiting events along', async () => {
        await startWith(openConfig);
        await screen('Home');
        await log('a log');
        await wait(5 * 1000);
        expect(uploadedMessages()).toEqual(['Home', 'a log']);

        await wait(INTERVAL);
        expect(uploads()).toHaveLength(1);
      });

      test('the cloud appender\'s maxEventTime changes the wait, and a renewal without it brings the default back', async () => {
        await startWith(withCloud({ maxEventTime: 10 }));
        await screen('Home');
        await wait(10 * 1000 - 1);
        expect(uploads()).toHaveLength(0);
        await wait(1);
        expect(uploadedMessages()).toEqual(['Home']);

        await renew(openConfig);
        await screen('Settings');
        await wait(INTERVAL - 1);
        expect(uploads()).toHaveLength(1);
        await wait(1);
        expect(uploadedMessages()).toEqual(['Home', 'Settings']);
      });

      test.each<[string, Record<string, unknown>]>([
        ['with no setting', {}],
        ['with 0', { maxEventTime: 0, maxSessionEvents: 0 }],
        ['with a negative number', { maxEventTime: -1, maxSessionEvents: -1 }],
        ['with a text', { maxEventTime: '10', maxSessionEvents: '3' }],
        ['with null', { maxEventTime: null, maxSessionEvents: null }]
      ])('%s events go up every 30 seconds, 2,000 in a session', async (_name, settings) => {
        await startWith(withCloud(settings));
        await screen(...Array.from({ length: 2001 }, (_, index) => String(index + 1)));
        await wait(INTERVAL - 1);
        expect(uploads()).toHaveLength(0);

        await wait(1);
        const messages = uploadedMessages();
        expect([messages.length, messages[1999]]).toEqual([2000, '2000']);
      });

      test('events that waited for the first config count in the session', async () => {
        await storage.removeItem('config');
        serve(withCloud({ maxSessionEvents: 3 }));
        const started = Shipbook.start('app1', 'key1');
        await screen('1', '2');
        await started;
        await screen('3', '4');
        await wait(INTERVAL);

        expect(uploadedMessages()).toEqual(['1', '2', '3']);
      });

      test('a session sends at most its limit of events, also after a renewal; logs do not count, and the next session starts over', async () => {
        const capped = withCloud({ maxSessionEvents: 3 });
        await startWith(capped);
        await log('log 1');
        await screen('1', '2');
        await wait(INTERVAL);
        await renew({ ...capped, events: { screenEvent: true } });
        await log('log 2');
        await screen('3', '4', '5');
        await wait(INTERVAL);
        expect(uploadedMessages()).toEqual(['log 1', '1', '2', 'log 2', '3']);

        Shipbook.logout();
        await settle();
        await screen('6', '7', '8', '9');
        await wait(INTERVAL);
        expect(uploadedMessages().slice(5)).toEqual(['6', '7', '8']);
      });

      test('a hidden page takes the waiting events with it, and the event that it was hidden', async () => {
        await startWith(openConfig);
        await screen('Home');
        // As IndexedDB does, answers after the hidden page has asked for the upload.
        jest.spyOn(storage, 'arraySize').mockImplementationOnce(() => new Promise(resolve => setImmediate(() => resolve(1))));
        changeState('background');
        backgroundCallbacks.forEach(callback => callback());
        await settle();
        await wait(INTERVAL);

        expect(uploads().map(init => init.keepalive)).toEqual([true, true]);
        expect(uploadedSessions().map(({ token, logs }) => ({ token, logs }))).toEqual([
          { token: 'token', logs: ['background'] }, { token: 'token', logs: ['Home'] }
        ]);
        expect(await storage.arraySize('session_data')).toBe(0);
      });

      test('an upload of events that failed is tried again once, and new events do not cut its wait short', async () => {
        await startWith(openConfig);
        const server = fetchSpy.getMockImplementation()!;
        fetchSpy.mockImplementation(async () => rejected(500));
        await screen('kept');
        await wait(INTERVAL);
        for (const seconds of [10, 20, 40]) await wait(seconds * 1000);
        expect(uploads()).toHaveLength(4);

        await screen('during the outage');
        await wait(INTERVAL);
        await wait(80 * 1000 - INTERVAL - 1);
        expect(uploads()).toHaveLength(4);

        fetchSpy.mockClear();
        fetchSpy.mockImplementation(server);
        await wait(1);
        expect(uploadedMessages()).toEqual(['kept', 'during the outage']);
        await wait(10 * INTERVAL);
        expect(uploads()).toHaveLength(1);
      });

      test('an event does not empty a full storage: the logs in it stay', async () => {
        await startWith(openConfig);
        await log('kept');
        await storage.pushArrayObj('session_data', Array.from({ length: 5000 }, () => ({ type: 'message', data: { message: 'old' } })));

        await screen('Home');

        expect(await storage.arraySize('session_data')).toBe(5002);
        expect(storedMessages()[0]).toBe('kept');
      });
    });
  });

  describe('a session that lives as long as its tab', () => {
    type Row = { orderId: number; type: string; message?: string; event?: string; path?: string; from?: string };
    const openConfig: ConfigResponse = { ...cloudConfig, events: { pathEvent: true, screenEvent: true } };
    const expired = () => new Response(JSON.stringify({ name: 'TokenExpired' }), { status: 401 });
    let tab: { value?: string };
    let logins: number;
    let config: ConfigResponse;

    const tabStorage = (): ITabStorage => {
      const kept = tab;
      return {
        get: <T>() => kept.value ? JSON.parse(kept.value) as T : undefined,
        set: value => { kept.value = JSON.stringify(value); },
        remove: () => { kept.value = undefined; }
      };
    };
    // Each login gets a token of its own, as from the server.
    const server = async (url: Parameters<typeof fetch>[0]) => {
      if (isUpload(url)) return new Response('');
      if (String(url).endsWith('auth/refreshSdkToken')) return new Response(JSON.stringify({ token: 'renewed', config }));
      logins++;
      return new Response(JSON.stringify({ token: `token${logins}`, sessionUrl: `url${logins}`, sessionLink: `link${logins}`, config }));
    };
    // What a page load does to the SDK: everything in memory starts over, the storages stay.
    const load = (path = '/', adapters: { tabStorage?: ITabStorage } = { tabStorage: tabStorage() }) => {
      logManager.config({ appenders: [], loggers: [] });
      currentPath = path;
      BaseLog.count = 0;
      sessionManager.user = undefined;
      sessionManager.token = undefined;
      sessionManager.sessionLink = undefined;
      sessionManager.loginObj = undefined;
      Shipbook.init({ storage, ...adapters, platform, eventManager, exceptionHandler, platformVersion: '1.2.3' });
    };
    const startPage = async (path = '/', options?: { appVersion: string }) => {
      load(path);
      const url = await Shipbook.start('app1', 'key1', options);
      await settle();
      return url;
    };
    const write = async (message: string) => {
      Shipbook.getLogger('test').e(message);
      await settle();
      await flush();
    };
    const sent = () => uploads().flatMap(init => JSON.parse(init.body as string) as { token?: string; login?: object; user?: { userId: string }; logs: Row[] }[]);
    const rowsOf = (token: string) => sent().filter(session => session.token === token).flatMap(({ logs }) => logs);
    const pathsOf = (token: string) => rowsOf(token).filter(({ type }) => type === 'pathEvent').map(({ event, path, from }) => [event, path, from]);

    beforeEach(() => {
      tab = {};
      logins = 0;
      config = openConfig;
      fetchSpy.mockImplementation(server);
    });

    afterEach(() => {
      currentPath = '/';
      load('/', {});
    });

    test('the second page logs in no more, its rows follow in the same session, and its first path row says where it came from', async () => {
      expect(await startPage('/')).toBe('url1');
      await write('on the first page');
      const last = BaseLog.count;
      expect(await startPage('/orders')).toBe('url1');
      expect(Shipbook.getSessionHeaders()).toEqual({ [SESSION_LINK_HEADER]: 'link1' });
      expect(Shipbook.getUUID()).toBe(await storage.getItem('uuid'));
      await write('on the second page');

      expect(logins).toBe(1);
      expect(sent().every(({ token, login }) => token === 'token1' && !login)).toBe(true);
      expect(pathsOf('token1')).toEqual([['load', '/', undefined], ['load', '/orders', '/']]);
      const orderIds = rowsOf('token1').map(({ orderId }) => orderId);
      expect(new Set(orderIds).size).toBe(orderIds.length);
      expect(rowsOf('token1').find(({ message }) => message === 'on the second page')!.orderId).toBeGreaterThan(last);
    });

    test('a reload is a load row from the path itself, and a config that opens the type later starts with no path before it', async () => {
      await startPage('/orders');
      await startPage('/orders');
      config = { ...openConfig, events: {} };
      await sessionManager.refreshToken();
      config = openConfig;
      await sessionManager.refreshToken();
      await flush();

      expect(sent().flatMap(({ logs }) => logs).filter(({ type }) => type === 'pathEvent').map(({ event, path, from }) => [event, path, from])).toEqual([
        ['load', '/orders', undefined], ['load', '/orders', '/orders'], ['load', '/orders', undefined]
      ]);
    });

    test('a page that ends with no event leaves the order id of its last stored row', async () => {
      await startPage();
      Shipbook.getLogger('test').e('last');
      await settle();
      const last = BaseLog.count;
      await startPage();
      await flush();

      const orderIds = rowsOf('token1').map(({ orderId }) => orderId);
      expect(orderIds).toContain(last);
      expect(new Set(orderIds).size).toBe(orderIds.length);
    });

    test('what the page before left in storage goes up at the start, with nothing written', async () => {
      config = { ...openConfig, events: {} };
      await startPage();
      Shipbook.getLogger('test').e('left');
      await settle();
      expect(uploads()).toHaveLength(0);
      await startPage();

      expect(rowsOf('token1').map(({ message }) => message)).toEqual(['left']);
    });

    test('rows written before the start has read its storage are numbered after the page before', async () => {
      await startPage();
      await write('on the first page');
      const last = BaseLog.count;
      load();
      const started = Shipbook.start('app1', 'key1');
      Shipbook.screen('early');
      await started;
      await settle();
      await flush();

      expect(rowsOf('token1').find(({ type }) => type === 'screenEvent')!.orderId).toBe(last + 1);
    });

    test('the limit of events counts through the pages, and a new session counts from the start', async () => {
      config = { ...openConfig, events: { screenEvent: true }, appenders: [{ ...cloudConfig.appenders[0], config: { flushSeverity: 'Verbose', maxSessionEvents: 3 } }] };
      const screens = async (count: number) => {
        for (let i = 0; i < count; i++) Shipbook.screen('screen');
        await settle();
        await flush();
      };
      await startPage();
      await screens(2);
      await startPage();
      await screens(2);
      expect(rowsOf('token1')).toHaveLength(3);

      Shipbook.logout();
      await settle();
      await screens(4);
      expect(rowsOf('token2')).toHaveLength(3);
    });

    test.each<[string, () => Promise<unknown>]>([
      ['an empty store', async () => { tab = {}; return startPage(); }],
      ['another app id', async () => { load(); return Shipbook.start('app2', 'key1'); }],
      ['another app key', async () => { load(); return Shipbook.start('app1', 'key2'); }],
      ['another version of the app', () => startPage('/', { appVersion: '2' })],
      ['no store, as in React Native', async () => { load('/', {}); return Shipbook.start('app1', 'key1'); }]
    ])('a start with %s logs in, and its first path row has no path before it', async (_name, start) => {
      await startPage('/orders');
      await flush();

      expect(await start()).toBe('url2');
      await settle();
      await flush();
      expect(logins).toBe(2);
      expect(pathsOf('token2')).toEqual([['load', '/', undefined]]);
    });

    test('a start with no store reads and keeps nothing of a tab', async () => {
      load('/', {});
      await Shipbook.start('app1', 'key1');
      await write('row');

      expect(sessionManager['tabSession']).toBeUndefined();
      expect(tab.value).toBeUndefined();
      expect(foregroundCallbacks.size).toBe(0);
    });

    test('the session a logout starts takes the place of the one before it, also while it cannot log in yet', async () => {
      await startPage();
      Shipbook.logout();
      await settle();
      expect(await startPage()).toBe('url2');

      fetchSpy.mockImplementationOnce(async () => rejected(429));
      await write('refused');
      Shipbook.logout();
      await settle();
      expect(await startPage()).toBe('url3');
    });

    describe('a user', () => {
      test.each<[string, () => Promise<unknown>]>([
        ['before the start', async () => { load(); Shipbook.registerUser('user1'); await Shipbook.start('app1', 'key1'); }],
        ['while the start reads its storage', async () => { load(); const started = Shipbook.start('app1', 'key1'); Shipbook.registerUser('user1'); await started; }],
        ['after the start', async () => { await startPage(); Shipbook.registerUser('user1'); }]
      ])('registered %s reaches the server in a continued session', async (_name, startWithUser) => {
        await startPage();
        await startWithUser();
        await settle();
        await flush();

        expect(logins).toBe(1);
        expect(sent().filter(({ user }) => user).map(({ token, user }) => [token, user!.userId])).toEqual([['token1', 'user1']]);
      });
    });

    describe('a token the server no longer takes', () => {
      test('that expired is renewed, and the page after it goes on with the new one', async () => {
        await startPage();
        await startPage();
        fetchSpy.mockImplementationOnce(async () => expired());
        await write('row');
        expect(logins).toBe(1);

        await startPage();
        await write('on the third page');
        expect(logins).toBe(1);
        expect(rowsOf('renewed').map(({ message }) => message)).toContain('on the third page');
      });

      test.each<[string, (url: Parameters<typeof fetch>[0]) => Response]>([
        ['expired and is not renewed', url => isUpload(url) ? expired() : rejected(500)],
        ['expired and whose renewal gets no answer', url => { if (isUpload(url)) return expired(); throw new TypeError('Failed to fetch'); }],
        ['is refused for another reason', () => new Response(JSON.stringify({ name: 'AuthError' }), { status: 401 })]
      ])('that %s ends in a new login, the refused rows are sent again, and the page after it goes on with the new session', async (_name, refuse) => {
        await startPage();
        await flush();
        await startPage();
        await settle();
        fetchSpy.mockImplementation(async url => String(url).endsWith('auth/loginSdk') || logins > 1 ? server(url) : refuse(url));
        await write('refused at first');
        await settle();
        await flush();

        expect(logins).toBe(2);
        expect(sessionManager.token).toBe('token2');
        expect(rowsOf('token1').filter(({ message }) => message === 'refused at first')).toHaveLength(2);
        expect(await startPage()).toBe('url2');
      });

      test('that is being renewed as the page leaves still says whose rows its last ones are', async () => {
        await startPage();
        await flush();
        let endRenewal!: (error: Error) => void;
        fetchSpy.mockImplementation(async url => isUpload(url) ? expired() : new Promise<Response>((_resolve, reject) => { endRenewal = reject; }));
        await write('refused');
        Shipbook.getLogger('test').e('last');
        await settle();
        backgroundCallbacks.forEach(callback => callback());
        await settle();
        endRenewal(new TypeError('Failed to fetch'));
        await settle();

        fetchSpy.mockClear();
        fetchSpy.mockImplementation(server);
        expect(await startPage()).toBe('url1');
        await flush();
        expect(logins).toBe(1);
        expect(sent().some(({ login }) => login)).toBe(false);
        expect(rowsOf('token1').map(({ message }) => message)).toContain('last');
      });

      test('starts no second login when it is of the login this page made', async () => {
        await startPage();
        fetchSpy.mockImplementationOnce(async () => new Response(JSON.stringify({ name: 'AuthError' }), { status: 401 }));
        await write('row');

        expect(logins).toBe(1);
      });
    });

    describe('with a pause, a back-off or an Off config', () => {
      test('a pause ends the session: a page loaded during it sends nothing, and one after it logs in', async () => {
        await startPage();
        fetchSpy.mockImplementationOnce(async () => rejected(403, { [PAUSE_HEADER]: '60' }));
        await write('refused');
        fetchSpy.mockClear();
        expect(await startPage()).toBeUndefined();
        await write('while paused');
        expect(fetchSpy).not.toHaveBeenCalled();

        now += 60 * 1000;
        expect(await startPage()).toBe('url2');
      });

      test('a pause of another tab holds a page back, and the login that is due after it runs', async () => {
        await startPage();
        await flush();
        await storage.setObj('pause', { appId: 'app1', sdkVersion, until: now + 60 * 1000 });
        fetchSpy.mockClear();
        expect(await startPage()).toBeUndefined();
        await write('while paused');
        expect(fetchSpy).not.toHaveBeenCalled();

        now += 60 * 1000;
        await write('after the pause');
        await flush();
        expect(logins).toBe(2);
        expect(rowsOf('token2').map(({ message }) => message)).toContain('after the pause');
      });

      test('a back-off keeps the session for the next page', async () => {
        await startPage();
        fetchSpy.mockImplementationOnce(async () => rejected(503));
        await write('kept');
        expect(await startPage()).toBe('url1');
        await flush();

        expect(logins).toBe(1);
        expect(rowsOf('token1').filter(({ message }) => message === 'kept')).toHaveLength(2);
      });

      test.each([['at the login', true], ['at a renewal', false]])('Off that came %s does not last as long as the tab: the next page asks again', async (_name, atLogin) => {
        const off = { appenders: [], loggers: [], events: {} };
        if (atLogin) config = off;
        await startPage();
        config = off;
        if (!atLogin) await sessionManager.refreshToken();

        config = openConfig;
        expect(await startPage()).toBe('url2');
      });
    });

    describe('a page that back or forward brings back as it was left', () => {
      const show = async () => {
        stateCallbacks.forEach(callback => callback('active'));
        foregroundCallbacks.forEach(callback => callback());
        await settle();
      };
      // The later page ran in this same memory, so its state is put back to what the page left had.
      const leaveFor = async (path: string, onPage: () => Promise<void>) => {
        backgroundCallbacks.forEach(callback => callback());
        const { count } = BaseLog;
        const { token } = sessionManager;
        const session = sessionManager['tabSession']!;
        await startPage(path);
        await onPage();
        const last = BaseLog.count;
        BaseLog.count = count;
        sessionManager.token = token;
        sessionManager['tabSession'] = session;
        sessionManager['path'] = '/';
        return last;
      };

      test('goes on after the rows of the page in between, with a path row that says it came back', async () => {
        config = { ...openConfig, events: { ...openConfig.events, appEvent: true } };
        await startPage('/');
        const last = await leaveFor('/orders', () => write('in between'));
        await show();
        await write('back');

        const after = rowsOf('token1').filter(({ orderId }) => orderId > last);
        expect(after.map(({ type }) => type).sort()).toEqual(['appEvent', 'message', 'pathEvent']);
        expect(pathsOf('token1').at(-1)).toEqual(['pop', '/', '/orders']);
        const orderIds = rowsOf('token1').map(({ orderId }) => orderId);
        expect(new Set(orderIds).size).toBe(orderIds.length);
        expect(logins).toBe(1);
      });

      test('takes the token the page in between renewed', async () => {
        await startPage('/');
        await leaveFor('/orders', async () => { await sessionManager.refreshToken(); });
        await show();

        expect(sessionManager.token).toBe('renewed');
      });

      test('a tab that was only hidden and shown changes nothing', async () => {
        await startPage('/');
        await flush();
        const { count } = BaseLog;
        backgroundCallbacks.forEach(callback => callback());
        await show();
        await flush();

        expect(BaseLog.count).toBe(count);
        expect(pathsOf('token1')).toEqual([['load', '/', undefined]]);
      });
    });
  });

  describe('start called again', () => {
    test('with the same credentials does not log in again and resolves to the same session URL', async () => {
      const first = Shipbook.start('app1', 'key1');
      const whileLoggingIn = Shipbook.start('app1', 'key1');

      expect(await first).toBe(SESSION_URL);
      expect(await whileLoggingIn).toBe(SESSION_URL);
      expect(await Shipbook.start('app1', 'key1')).toBe(SESSION_URL);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    test('with the same credentials does not retry a login that failed', async () => {
      fetchSpy.mockImplementationOnce(async () => rejected(500));

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();
      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    test('with another app key or app id logs in again', async () => {
      fetchSpy
        .mockImplementationOnce(async () => loginOk('url1'))
        .mockImplementationOnce(async () => loginOk('url2'))
        .mockImplementationOnce(async () => loginOk('url3'));

      expect(await Shipbook.start('app1', 'key1')).toBe('url1');
      expect(await Shipbook.start('app1', 'key2')).toBe('url2');
      expect(await Shipbook.start('app2', 'key2')).toBe('url3');

      expect(requestedPaths()).toEqual(['auth/loginSdk', 'auth/loginSdk', 'auth/loginSdk']);
      expect(headersOf(2).get(APP_ID_HEADER)).toBe('app2');
    });

    test('while paused sends nothing', async () => {
      fetchSpy.mockImplementation(async () => rejected(429, { [PAUSE_HEADER]: '3600' }));
      await Shipbook.start('app1', 'key1');

      expect(await Shipbook.start('app1', 'key1')).toBeUndefined();
      expect(await Shipbook.start('app1', 'key2')).toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    test('after a start that failed before logging in tries again', async () => {
      storage.corruptKeys.add('config');
      jest.spyOn(storage, 'removeItem').mockRejectedValueOnce(new Error('storage is broken'));
      await expect(Shipbook.start('app1', 'key1')).rejects.toThrow('storage is broken');
      expect(fetchSpy).not.toHaveBeenCalled();

      expect(await Shipbook.start('app1', 'key1')).toBe(SESSION_URL);
    });
  });

  describe('registerAppender', () => {
    class AnalyticsAppender implements BaseAppender {
      static created: AnalyticsAppender[] = [];
      messages: string[] = [];

      constructor(public name: string, public config?: ConfigResponse) {
        AnalyticsAppender.created.push(this);
      }

      update() {}
      push(log: BaseLog) {
        if (log.type === 'message') this.messages.push((log as Message).message);
      }
      flush() {}
      destructor() {}
    }

    const analyticsConfig: ConfigResponse = {
      appenders: [...cloudConfig.appenders, { type: 'AnalyticsAppender', name: 'analytics', config: { dataset: 'errors' } }],
      loggers: [...cloudConfig.loggers, { name: '', severity: 'Error', appenderRef: 'analytics' }]
    };

    beforeEach(() => {
      AnalyticsAppender.created = [];
      Shipbook.registerAppender('AnalyticsAppender', AnalyticsAppender);
    });

    test("creates the appender the app's configuration names and gives it its logger's severities", async () => {
      fetchSpy.mockImplementation(async () =>
        new Response(JSON.stringify({ token: 'token', sessionUrl: SESSION_URL, sessionLink: 'link', config: analyticsConfig })));
      await Shipbook.start('app1', 'key1');

      const log = Shipbook.getLogger('Checkout');
      log.e('payment failed');
      log.i('cart opened');
      await settle();

      expect(AnalyticsAppender.created).toHaveLength(1);
      const [appender] = AnalyticsAppender.created;
      expect(appender.name).toBe('analytics');
      expect(appender.config).toEqual({ dataset: 'errors' });
      expect(appender.messages).toEqual(['payment failed']);
    });

    test('gets an event only when the config opens its type', async () => {
      const pushed = async (events: Record<string, boolean>, appKey: string) => {
        fetchSpy.mockImplementation(async () =>
          loginOk(SESSION_URL, { ...analyticsConfig, events }));
        await Shipbook.start('app1', appKey);
        const push = jest.spyOn(AnalyticsAppender.created[0], 'push').mockClear();
        Shipbook.screen('Home');
        await settle();
        return push.mock.calls.map(([event]) => event.type);
      };

      expect(await pushed({}, 'key1')).toEqual([]);
      expect(await pushed({ screenEvent: true }, 'key2')).toEqual(['screenEvent']);
    });

    test('creates nothing when the configuration does not name it', async () => {
      await Shipbook.start('app1', 'key1');

      expect(AnalyticsAppender.created).toEqual([]);
    });
  });
});
