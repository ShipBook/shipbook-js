import 'fake-indexeddb/auto';
import type { ConfigResponse } from '@shipbook/core';

// The browser SDK as an app uses it: only the network is replaced, and every test is a page load of its own.
describe('Shipbook in the browser', () => {
  type Row = { type: string; name?: string; senderTitle?: string; state?: string; event?: string; message?: string; route?: string };
  type Report = (metric: { name: string; value: number; navigationType: string }) => void;

  const ALL_CLOSED = { screen: 'closed', action: 'closed', appState: 'closed', custom: 'closed', request: 'closed' };
  const cloud = (flushSeverity: string, maxTime: number, extra: Partial<ConfigResponse>): ConfigResponse => ({
    appenders: [{ type: 'SBCloudAppender', name: 'cloud', config: { maxTime, flushSeverity } }],
    loggers: [{ name: '', severity: 'Verbose', appenderRef: 'cloud' }],
    ...extra
  });

  let Shipbook: typeof import('../src').default;
  let adapters: typeof import('../src/adapters');
  let core: typeof import('@shipbook/core');
  let answer: ConfigResponse;
  let uploaded: Row[];
  let keptAlive: Row[];
  // What web-vitals was asked to report to, so a test reports as the browser would.
  let reports: Record<string, Report>;

  const wait = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
  // A screen's load ends a frame and a quiet time after its route change, whenever a busy machine gets there.
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let tries = 0; tries < 150 && !await done(); tries++) await wait(20);
  };
  const names = (rows: Row[]) => rows.map(row => row.name);
  const label = (row: Row) => `${row.type}:${row.name ?? row.senderTitle ?? row.state ?? row.message ?? row.event}`;
  const useTheApp = async () => {
    history.pushState({}, '', '/apps/42');
    document.querySelector('button')!.click();
    await fetch('/api/apps/42?include=stats');
    Shipbook.event('saved', { plan: 'pro' });
    Shipbook.getLogger('test').d('a debug line');
  };

  const loadTheSdk = () => {
    jest.resetModules();
    Shipbook = (require('../src') as typeof import('../src')).default;
    adapters = require('../src/adapters') as typeof import('../src/adapters');
    core = require('@shipbook/core') as typeof import('@shipbook/core');
  };

  beforeEach(() => {
    uploaded = [];
    keptAlive = [];
    reports = {};
    document.body.innerHTML = '<button data-shipbook="save">Save</button>';
    history.replaceState({}, '', '/');
    window.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('auth/loginSdk')) return new Response(JSON.stringify({ token: 'token', sessionUrl: 'url', config: answer }));
      if (url.endsWith('sessions/uploadSavedData')) {
        const rows = (JSON.parse(init!.body as string) as { logs: Row[] }[]).flatMap(session => session.logs);
        uploaded.push(...rows);
        if (init!.keepalive) keptAlive.push(...rows);
      }
      return new Response('{}');
    });
    jest.doMock('web-vitals', () => Object.fromEntries(['onTTFB', 'onFCP', 'onLCP', 'onINP', 'onCLS']
      .map(observer => [observer, (report: Report) => { reports[observer] = report; }])));
    loadTheSdk();
  });

  afterEach(async () => {
    core.logManager.config({ appenders: [], loggers: [] });
    adapters.eventManager.destroy();
    await adapters.storage.popAllArrayObj('session_data');
    localStorage.clear();
    jest.restoreAllMocks();
  });

  test('a chosen device sends its screens, clicks, API calls and own events without a log line, whatever the switches say', async () => {
    answer = cloud('Warning', 0.03, { events: ALL_CLOSED, monitoring: { chosen: true, rate: 1 } });

    await Shipbook.start('app1', 'key1');
    await wait();
    await useTheApp();
    await wait(150);

    expect(uploaded.map(label)).toEqual([
      'screenEvent:/', 'screenEvent:/apps/{id}', 'actionEvent:save', 'requestEvent:start', 'requestEvent:end', 'customEvent:saved'
    ]);
    expect(uploaded.filter(row => row.type === 'requestEvent').map(row => row.route)).toEqual(['/api/apps/{id}', '/api/apps/{id}']);
  });

  test('a device that is not chosen sends only the kinds the app keeps in its logs', async () => {
    answer = cloud('Verbose', 0.03, { events: { ...ALL_CLOSED, screen: 'on', custom: 'on' }, monitoring: { chosen: false } });

    await Shipbook.start('app1', 'key1');
    await wait();
    await useTheApp();
    await wait(150);

    expect(uploaded.map(label)).toEqual(['screenEvent:/', 'screenEvent:/apps/{id}', 'customEvent:saved', 'message:a debug line']);
  });

  test('where logs are held back, a device that is not chosen sends its events only with a problem', async () => {
    answer = cloud('Warning', 0.03, { events: { ...ALL_CLOSED, screen: 'on', action: 'on' }, monitoring: { chosen: false } });

    await Shipbook.start('app1', 'key1');
    await wait();
    await useTheApp();
    await wait(150);
    expect(uploaded).toEqual([]);

    Shipbook.getLogger('test').w('a problem');
    await wait(150);

    expect(uploaded.map(label)).toEqual(['screenEvent:/', 'screenEvent:/apps/{id}', 'actionEvent:save', 'message:a debug line', 'message:a problem']);
  });

  test('the autoCapture start option turns clicks off and names the screens', async () => {
    answer = cloud('Warning', 0.03, { events: ALL_CLOSED, monitoring: { chosen: true, rate: 1 } });

    await Shipbook.start('app1', 'key1', { autoCapture: { clicks: false, screenName: path => path === '/' ? 'Home' : undefined } });
    await wait();
    await useTheApp();
    await wait(150);

    expect(uploaded.map(label)).toEqual(['screenEvent:Home', 'requestEvent:start', 'requestEvent:end', 'customEvent:saved']);
  });

  test('what a chosen device saved is sent when the tab is hidden, long before the timer', async () => {
    answer = cloud('Warning', 60, { events: ALL_CLOSED, monitoring: { chosen: true, rate: 1 } });
    await Shipbook.start('app1', 'key1');
    await until(() => names(uploaded).includes('/'));
    await useTheApp();
    // The token row and five rows: the screen, the click, the call's start and end, and the app's own event.
    await until(async () => await adapters.storage.arraySize('session_data') === 6);
    uploaded = [];

    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await until(() => uploaded.length === 6);

    expect(uploaded.map(label)).toEqual(['appEvent:background', 'screenEvent:/apps/{id}', 'actionEvent:save', 'requestEvent:start', 'requestEvent:end', 'customEvent:saved']);
  });

  test('a chosen device sends its web vitals and the load of a screen; inp and cls leave as the tab is hidden, in a request that outlives the page', async () => {
    answer = cloud('Warning', 60, { events: ALL_CLOSED, monitoring: { chosen: true, rate: 1 } });
    await Shipbook.start('app1', 'key1');
    await until(() => names(uploaded).includes('/'));
    uploaded = [];

    reports.onTTFB({ name: 'TTFB', value: 180.4, navigationType: 'navigate' });
    reports.onLCP({ name: 'LCP', value: 1250.7, navigationType: 'navigate' });
    history.pushState({}, '', '/apps/42');
    await fetch('/api/apps/42');
    // The token row and six rows: two vitals, the screen, the call's start and end, and the screen's load.
    await until(async () => await adapters.storage.arraySize('session_data') === 7);
    expect(uploaded).toEqual([]);

    // As web-vitals does: from a capture listener on the window, which runs before any listener on the document.
    window.addEventListener('visibilitychange', () => {
      reports.onINP({ name: 'INP', value: 96, navigationType: 'navigate' });
      reports.onCLS({ name: 'CLS', value: 0.08, navigationType: 'navigate' });
    }, { capture: true, once: true });
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));

    // With nothing awaited: a closing page runs no more than this.
    expect(keptAlive.map(label)).toEqual(['vitalEvent:inp', 'vitalEvent:cls', 'appEvent:background']);
    expect(keptAlive.slice(0, 2)).toMatchObject([{ name: 'inp', value: 96 }, { name: 'cls', value: 0.08 }]);

    await until(() => names(uploaded).includes('screenLoad'));
    expect(uploaded.map(label)).toEqual([
      'vitalEvent:inp', 'vitalEvent:cls', 'appEvent:background',
      'vitalEvent:ttfb', 'vitalEvent:lcp', 'screenEvent:/apps/{id}', 'requestEvent:start', 'requestEvent:end', 'vitalEvent:screenLoad'
    ]);
    expect(await adapters.storage.arraySize('session_data')).toBe(0);
  });

  test('a device that is not chosen sends no vital, whatever the app keeps in its logs', async () => {
    answer = cloud('Verbose', 0.03, { events: { ...ALL_CLOSED, screen: 'on', appState: 'on' }, monitoring: { chosen: false } });
    await Shipbook.start('app1', 'key1');
    await wait();

    reports.onLCP({ name: 'LCP', value: 1250.7, navigationType: 'navigate' });
    history.pushState({}, '', '/apps/42');
    await until(() => names(uploaded).includes('/apps/{id}'));
    await wait(250);
    window.addEventListener('visibilitychange', () => reports.onCLS({ name: 'CLS', value: 0.08, navigationType: 'navigate' }), { capture: true, once: true });
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await until(() => uploaded.some(row => row.state === 'background'));
    await wait(150);

    expect(uploaded.map(label)).toEqual(['screenEvent:/', 'screenEvent:/apps/{id}', 'appEvent:background']);
  });

  test('before any answer a vital is captured, and it is sent once the answer chooses the device', async () => {
    let answerLogin!: (response: Response) => void;
    const answered = window.fetch;
    window.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith('auth/loginSdk')
      ? new Promise<Response>(resolve => { answerLogin = resolve; })
      : answered(input, init));
    const started = Shipbook.start('app1', 'key1');
    await wait();

    reports.onFCP({ name: 'FCP', value: 612.3, navigationType: 'navigate' });
    await wait();
    expect(uploaded).toEqual([]);

    answer = cloud('Warning', 0.03, { events: ALL_CLOSED, monitoring: { chosen: true, rate: 1 } });
    answerLogin(new Response(JSON.stringify({ token: 'token', sessionUrl: 'url', config: answer })));
    await started;
    await until(() => names(uploaded).includes('fcp'));

    expect(uploaded.map(label)).toEqual(['screenEvent:/', 'vitalEvent:fcp']);
  });

  test('the real web-vitals, in a browser with none of the APIs it reads, leaves the SDK capturing as before', async () => {
    adapters.eventManager.destroy();
    jest.doMock('web-vitals', () => jest.requireActual('web-vitals'));
    loadTheSdk();
    answer = cloud('Warning', 0.03, { events: ALL_CLOSED, monitoring: { chosen: true, rate: 1 } });

    await Shipbook.start('app1', 'key1');
    await wait();
    history.pushState({}, '', '/apps/42');
    await until(() => names(uploaded).includes('screenLoad'));

    expect(uploaded.map(label)).toEqual(['screenEvent:/', 'screenEvent:/apps/{id}', 'vitalEvent:screenLoad']);
  });
});
