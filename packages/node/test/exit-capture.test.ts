import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { logManager, Exception, BaseLog, Message, RequestEvent, Session } from '@shipbook/core';
import type { ExceptionCallback } from '@shipbook/core';
import { Shipbook } from '../src/index';
import { authManager } from '../src/auth/auth-manager';
import { exceptionHandler, eventManager } from '../src/adapters';

const settle = () => new Promise(resolve => setImmediate(resolve));
const lastListener = (event: string) => process.listeners(event as NodeJS.Signals).at(-1) as (...args: unknown[]) => void;

let listeners: Record<string, number>;
let exit: jest.SpyInstance;
let kill: jest.SpyInstance;

beforeEach(() => {
  listeners = {};
  jest.spyOn(console, 'error').mockImplementation(() => {});
  // Jest has its own process listeners, so the counts the adapters see are set per test.
  jest.spyOn(process, 'listenerCount').mockImplementation(event => listeners[event as string] ?? 1);
  exit = jest.spyOn(process, 'exit').mockImplementation((() => {}) as never);
  kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
});

afterEach(() => {
  exceptionHandler.stop();
  eventManager.destroy();
  jest.restoreAllMocks();
  jest.useRealTimers();
  delete process.env.NODE_OPTIONS;
});

describe('NodeExceptionHandler', () => {
  let callback: jest.Mock<ReturnType<ExceptionCallback>, Parameters<ExceptionCallback>>;

  beforeEach(() => {
    callback = jest.fn().mockResolvedValue(undefined);
    exceptionHandler.start(callback);
  });

  it("captures an uncaught exception, waits for the callback's work, then exits as Node would", async () => {
    let finishUpload!: () => void;
    callback.mockReturnValue(new Promise<void>(resolve => { finishUpload = resolve; }));
    lastListener('uncaughtException')(new TypeError('boom'));
    await settle();

    expect(callback).toHaveBeenCalledWith('TypeError', 'boom', expect.stringContaining('TypeError: boom'), true);
    expect(exit).not.toHaveBeenCalled();
    finishUpload();
    await settle();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("leaves the exit to the app's own uncaughtException listener", async () => {
    listeners.uncaughtException = 2;
    lastListener('uncaughtException')(new Error('boom'));
    await settle();

    expect(callback).toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('exits on an unhandled rejection by default, and keeps running with --unhandled-rejections=warn', async () => {
    process.env.NODE_OPTIONS = '--unhandled-rejections=warn';
    lastListener('unhandledRejection')(new Error('rejected'));
    await settle();
    expect(callback).toHaveBeenLastCalledWith('Error', 'rejected', expect.any(String), false);
    expect(exit).not.toHaveBeenCalled();

    delete process.env.NODE_OPTIONS;
    lastListener('unhandledRejection')('plain reason');
    await settle();
    expect(callback).toHaveBeenLastCalledWith('UnhandledRejection', 'plain reason', undefined, true);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits after at most 2s when the work hangs', async () => {
    jest.useFakeTimers();
    callback.mockReturnValue(new Promise(() => {}));
    lastListener('uncaughtException')(new Error('boom'));

    await jest.advanceTimersByTimeAsync(1999);
    expect(exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('NodeEventManager', () => {
  it('listens to the exit signals only while something is subscribed', () => {
    const before = process.listeners('SIGTERM').length;
    const unsubscribe = eventManager.onBackground(() => {});
    expect(process.listeners('SIGTERM').length).toBe(before + 1);

    unsubscribe();
    expect(process.listeners('SIGTERM').length).toBe(before);
  });

  it('on SIGTERM runs the callbacks, then lets the signal terminate the process', async () => {
    const callback = jest.fn().mockResolvedValue(undefined);
    eventManager.onBackground(callback);
    const onSigterm = lastListener('SIGTERM');
    onSigterm();
    await settle();

    expect(callback).toHaveBeenCalled();
    expect(process.listeners('SIGTERM')).not.toContain(onSigterm);
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
  });

  it('on SIGTERM only runs the callbacks when the app handles the signal itself', async () => {
    listeners.SIGTERM = 2;
    const callback = jest.fn();
    eventManager.onBackground(callback);
    lastListener('SIGTERM')();
    await settle();

    expect(callback).toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('on beforeExit runs the callbacks at most twice, so a failing upload cannot keep the process alive', () => {
    const callback = jest.fn();
    eventManager.onBackground(callback);
    const onBeforeExit = lastListener('beforeExit');
    for (let i = 0; i < 4; i++) onBeforeExit();

    expect(callback).toHaveBeenCalledTimes(2);
  });
});

describe('Shipbook.start', () => {
  let pushed: BaseLog[];
  let flush: jest.SpyInstance;

  beforeEach(async () => {
    pushed = [];
    jest.spyOn(authManager, 'login').mockResolvedValue(undefined);
    jest.spyOn(logManager, 'push').mockImplementation(log => { pushed.push(log); });
    flush = jest.spyOn(logManager, 'flush').mockResolvedValue(undefined);
    await Shipbook.start('app', 'key');
  });

  afterEach(() => Shipbook.shutdown());

  it('pushes a caught exception and flushes it before the process ends', async () => {
    listeners.uncaughtException = 2;
    lastListener('uncaughtException')(new TypeError('boom'));
    await settle();

    expect(pushed[0]).toBeInstanceOf(Exception);
    expect(pushed[0]).toMatchObject({ name: 'TypeError', reason: 'boom' });
    expect(flush).toHaveBeenCalled();
  });

  it('flushes on SIGTERM, and stops listening after shutdown', async () => {
    listeners.SIGTERM = 2;
    lastListener('SIGTERM')();
    await settle();
    expect(flush).toHaveBeenCalled();

    const before = process.listeners('SIGTERM').length;
    await Shipbook.shutdown();
    expect(process.listeners('SIGTERM').length).toBe(before - 1);
  });
});

// In a process of its own (the built package): only there the event loop really empties.
describe('a process that is done', () => {
  let server: http.Server;
  let storagePath: string;
  let ingestStatus: number;
  let ingests: number;
  let uploaded: string[];
  let outcomes: (string | undefined)[];

  beforeEach(async () => {
    storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-exit-'));
    ingestStatus = 200;
    ingests = 0;
    uploaded = [];
    outcomes = [];
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        if (req.url!.endsWith('loginSdkServer')) {
          const payload = Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 86400 })).toString('base64');
          const config = {
            // Longer than the test waits: what is uploaded was sent because the process ended.
            appenders: [{ type: 'SBCloudAppender', name: 'cloud', config: { maxTime: 60, flushSeverity: 'Verbose' } }],
            loggers: [{ name: '', severity: 'Verbose', appenderRef: 'cloud' }]
          };
          return res.end(JSON.stringify({ token: `header.${payload}.signature`, config }));
        }
        ingests++;
        res.statusCode = ingestStatus;
        if (ingestStatus === 200) {
          const { sessions } = JSON.parse(body) as { sessions: Session[] };
          const logs = sessions.flatMap(session => session.logs!);
          uploaded.push(...logs.map(log => (log as Message).message));
          outcomes.push(...logs.map(log => (log as RequestEvent).outcome));
        }
        res.end('{}');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(storagePath, { recursive: true, force: true });
  });

  // Resolves with the exit code, or with the signal that stopped a process still alive after 4 s.
  const run = (code: string) => new Promise<number | NodeJS.Signals | null>(resolve => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const child = spawn(process.execPath, ['-e', `
      const { Shipbook } = require(${JSON.stringify(path.join(__dirname, '..'))});
      const log = Shipbook.getLogger('test');
      Shipbook.setConnectionUrl('${url}');
      Shipbook.start('app', 'key').then(() => { ${code} });
    `], { env: { ...process.env, SHIPBOOK_STORAGE_PATH: storagePath }, timeout: 4000 });
    child.on('exit', (exitCode, signal) => resolve(exitCode ?? signal));
  });

  it('exits by itself and sends what it holds', async () => {
    expect(await run("log.e('last words');")).toBe(0);
    expect(uploaded).toEqual(['last words']);
  });

  it("sends what the app's own beforeExit cleanup logs", async () => {
    expect(await run("process.once('beforeExit', () => setTimeout(() => log.e('cleaned up'), 200)); log.e('last words');")).toBe(0);
    expect(uploaded).toEqual(['last words', 'cleaned up']);
  });

  it('exits when its uploads fail', async () => {
    ingestStatus = 500;
    expect(await run("log.e('last words');")).toBe(0);
    expect(ingests).toBe(2);
  });

  it("exits after the app's own SIGTERM handler closes its server", async () => {
    const code = await run(`
      const server = require('http').createServer().listen(0, () => {
        process.on('SIGTERM', () => server.close(() => log.e('closed')));
        process.kill(process.pid, 'SIGTERM');
      });`);

    expect(code).toBe(0);
    expect(uploaded).toEqual(['closed']);
  });

  it("shutdown() in server.close's callback still sends the end of a request cancelled on the last connection", async () => {
    const code = await run(`
      const http = require('http');
      const server = http.createServer((req, res) => {
        Shipbook.expressMiddleware()(req, res, () => log.e('in the request'));
        server.close(() => Shipbook.shutdown().then(() => process.exit(0)));
        client.destroy();
      }).listen(0, () => { client = http.get({ port: server.address().port, agent: false }).on('error', () => {}); });
      let client;`);

    expect(code).toBe(0);
    expect(uploaded[1]).toBe('in the request');
    expect(outcomes).toEqual([undefined, undefined, 'cancelled']);
  });
});
