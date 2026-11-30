import 'fake-indexeddb/auto';
import type { ConfigResponse } from '@shipbook/core';

// The browser SDK as an app uses it: only the network is replaced, and every test is a page load of its own.
describe('Shipbook in the browser', () => {
  type Row = { type: string; name?: string; senderTitle?: string; state?: string; event?: string; message?: string; route?: string };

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

  const wait = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
  const label = (row: Row) => `${row.type}:${row.name ?? row.senderTitle ?? row.state ?? row.message ?? row.event}`;
  const useTheApp = async () => {
    history.pushState({}, '', '/apps/42');
    document.querySelector('button')!.click();
    await fetch('/api/apps/42?include=stats');
    Shipbook.event('saved', { plan: 'pro' });
    Shipbook.getLogger('test').d('a debug line');
  };

  beforeEach(() => {
    uploaded = [];
    document.body.innerHTML = '<button data-shipbook="save">Save</button>';
    history.replaceState({}, '', '/');
    window.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('auth/loginSdk')) return new Response(JSON.stringify({ token: 'token', sessionUrl: 'url', config: answer }));
      if (url.endsWith('sessions/uploadSavedData')) {
        uploaded.push(...(JSON.parse(init!.body as string) as { logs: Row[] }[]).flatMap(session => session.logs));
      }
      return new Response('{}');
    });
    jest.resetModules();
    Shipbook = (require('../src') as typeof import('../src')).default;
    adapters = require('../src/adapters') as typeof import('../src/adapters');
    core = require('@shipbook/core') as typeof import('@shipbook/core');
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
    await wait();
    await useTheApp();
    await wait();
    uploaded = [];

    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await wait();

    expect(uploaded.map(label)).toEqual(['screenEvent:/apps/{id}', 'actionEvent:save', 'requestEvent:start', 'requestEvent:end', 'customEvent:saved']);
  });
});
