import type { ConfigResponse, Message, Session } from '@shipbook/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const APP = 'app-login-retry';
// The server signs a server SDK token for 24 hours (loginSdkServer in Server/src/controllers/auth.controller.ts).
const TOKEN_LIFE = 24 * 60 * 60;

const configOf = (cloud: object = {}): ConfigResponse => ({
  appenders: [{ type: 'SBCloudAppender', name: 'cloud', config: { maxTime: 3, flushSeverity: 'Verbose', ...cloud } }],
  loggers: [{ name: '', severity: 'Verbose', appenderRef: 'cloud' }]
});
const config = configOf();

const answer = (status: number, body: object = {}, headers: Record<string, string> = {}) => ({
  ok: status < 300,
  status,
  headers: new Headers(headers),
  json: async () => body,
  text: async () => JSON.stringify(body)
}) as Response;

const loggedIn = (conf = config) => {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + TOKEN_LIFE })).toString('base64');
  return answer(200, { token: `header.${payload}.signature`, config: conf });
};

const advance = (seconds: number) => jest.advanceTimersByTimeAsync(seconds * 1000);

describe('a login that fails', () => {
  let Shipbook: typeof import('../src/index').Shipbook;
  let storage: typeof import('../src/adapters/storage').storage;
  let core: typeof import('@shipbook/core');
  let storagePath: string;
  let serverUp: boolean;
  // Answers for the next logins, in order; after them a login succeeds.
  let loginAnswers: Response[];
  let loginTimes: number[];
  let configRequests: number;
  let uploaded: string[];

  const secondsBetweenLogins = () => loginTimes.slice(1).map((time, i) => (time - loginTimes[i]) / 1000);
  const log = (message: string) => core.logManager.push(new core.Message(message, core.Severity.Warning, 'Tag'));

  beforeEach(async () => {
    // The auth manager, the appenders and the storage are singletons: each test gets its own, and its own folder.
    storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-login-'));
    process.env.SHIPBOOK_STORAGE_PATH = storagePath;
    jest.resetModules();
    ({ Shipbook } = await import('../src/index'));
    ({ storage } = await import('../src/adapters/storage'));
    core = await import('@shipbook/core');

    serverUp = true;
    loginAnswers = [];
    loginTimes = [];
    configRequests = 0;
    uploaded = [];
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    // Before the server config the default one also writes to the console.
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const path = String(url).split('/v2/')[1];
      if (path === 'auth/loginSdkServer') loginTimes.push(Date.now());
      if (!serverUp) throw new TypeError('fetch failed');
      if (path === 'auth/loginSdkServer') return loginAnswers.shift() ?? loggedIn();
      if (path === 'sessions/ingest') {
        if (!new Headers(init!.headers).get('Authorization')) return answer(401, { name: 'AuthError', message: 'Unauthorized' });
        const { sessions } = JSON.parse(String(init!.body)) as { sessions: Session[] };
        uploaded.push(...sessions.flatMap(session => session.logs!.map(saved => (saved as Message).message)));
        return answer(200);
      }
      configRequests++;
      return answer(200, config);
    });
  });

  afterEach(async () => {
    await Shipbook.shutdown();
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.SHIPBOOK_STORAGE_PATH;
    fs.rmSync(storagePath, { recursive: true, force: true });
  });

  describe("at 80% of the token's life", () => {
    it('is tried again, so logs still go up after the first token ran out', async () => {
      await Shipbook.start(APP, 'key');
      serverUp = false;
      await advance(TOKEN_LIFE * 0.8);
      expect(loginTimes).toHaveLength(2);
      serverUp = true;

      await advance(TOKEN_LIFE * 0.2 + 60);
      log('after the first token ran out');
      await advance(3);

      expect(uploaded).toEqual(['after the first token ran out']);
      expect(loginTimes).toHaveLength(3);
    });

    it('sends what was saved while logged out as soon as a login succeeds, without waiting for the next log', async () => {
      await Shipbook.start(APP, 'key');
      serverUp = false;
      await advance(TOKEN_LIFE + 60);
      log('saved while logged out');
      await advance(60);
      expect(uploaded).toEqual([]);

      serverUp = true;
      await advance(300);

      expect(uploaded).toEqual(['saved while logged out']);
    });

    it('keeps no more than maxLogSize records while logged out, and sends the newest once logged in', async () => {
      loginAnswers = [loggedIn(configOf({ maxLogSize: 4 }))];
      await Shipbook.start(APP, 'key');
      serverUp = false;
      await advance(TOKEN_LIFE + 60);
      for (const message of ['1', '2', '3', '4']) log(message);

      serverUp = true;
      await advance(300);

      expect(uploaded).toEqual(['4']);
    });
  });

  describe('in start()', () => {
    it('is tried again, and its config is applied and what was saved meanwhile goes up', async () => {
      serverUp = false;
      await Shipbook.start(APP, 'key');
      log('saved before the first login');
      serverUp = true;

      await advance(10);

      expect(uploaded).toEqual(['saved before the first login']);
      expect(loginTimes).toHaveLength(2);
      expect(await storage.getObj(`config_${APP}`)).toEqual(config);

      await advance(300);
      expect(configRequests).toBe(1);
    });
  });

  it.each([
    ['is unreachable', () => { serverUp = false; }],
    ['answers 500', () => { loginAnswers = Array.from({ length: 20 }, () => answer(500)); }]
  ])('is tried less and less often, up to every five minutes, while the server %s', async (_name, fail) => {
    fail();
    await Shipbook.start(APP, 'key');

    await advance(1000);

    expect(secondsBetweenLogins()).toEqual([6, 12, 24, 48, 96, 192, 300, 300]);
  });

  it('goes back to the short wait after a login that succeeded', async () => {
    loginAnswers = [answer(500), answer(500), answer(500)];
    await Shipbook.start(APP, 'key');
    await advance(6 + 12 + 24);
    expect(loginTimes).toHaveLength(4);

    loginAnswers = [answer(500)];
    await advance(TOKEN_LIFE * 0.8 + 6);

    expect(secondsBetweenLogins().slice(-1)).toEqual([6]);
  });

  it.each([
    [503, '120', 120],
    [429, undefined, 300],
    [503, '7200', 3600]
  ])('waits for a busy server: %i with Retry-After %s is asked again after %i seconds', async (status, retryAfter, seconds) => {
    loginAnswers = [answer(status, {}, retryAfter ? { 'Retry-After': retryAfter } : {})];
    await Shipbook.start(APP, 'key');

    await advance(seconds - 1);
    expect(loginTimes).toHaveLength(1);

    await advance(1);
    expect(loginTimes).toHaveLength(2);
  });

  it('does not keep the process alive while it waits to try again', async () => {
    serverUp = false;
    await Shipbook.start(APP, 'key');

    const { authManager } = await import('../src/auth/auth-manager');
    expect((authManager['refreshTimer'] as unknown as NodeJS.Timeout).hasRef()).toBe(false);
  });

  it('is not tried again when the server rejects it with a 4xx', async () => {
    loginAnswers = [answer(401, { name: 'AuthError', message: 'Unauthorized' })];
    await Shipbook.start(APP, 'key');

    await advance(TOKEN_LIFE);

    expect(loginTimes).toHaveLength(1);
  });
});
