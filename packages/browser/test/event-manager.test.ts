import { connectionClient, LogType } from '@shipbook/core';
import type { ActionEvent, BaseEvent, RequestEvent, ScreenEvent } from '@shipbook/core';
import { eventManager } from '../src/adapters/event-manager';

describe('browser capture', () => {
  let captured: BaseEvent[];
  let stop: () => void;
  let originalFetch: jest.Mock<Promise<Response>, [RequestInfo | URL, RequestInit?]>;

  const capture = (autoCapture = {}) => {
    eventManager.autoCapture = autoCapture;
    stop = eventManager.onEvent(event => captured.push(event));
  };
  const screens = () => captured.filter((event): event is ScreenEvent => event.type === LogType.ScreenEvent).map(event => event.name);
  const actions = () => captured.filter((event): event is ActionEvent => event.type === LogType.ActionEvent);
  const requests = () => captured.filter((event): event is RequestEvent => event.type === LogType.RequestEvent);
  const sent = (event: BaseEvent) => JSON.parse(JSON.stringify(event)) as Record<string, unknown>;

  beforeEach(() => {
    captured = [];
    stop = () => {};
    document.body.innerHTML = '';
    history.replaceState({}, '', '/');
    originalFetch = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(async () => new Response('{}'));
    window.fetch = originalFetch;
    jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
  });

  afterEach(() => {
    stop();
    jest.restoreAllMocks();
  });

  describe('routes', () => {
    test('the page the capture starts on is the first screen', () => {
      history.replaceState({}, '', '/apps');

      capture();

      expect(screens()).toEqual(['/apps']);
    });

    test('pushState and replaceState to a new path are screens', () => {
      capture();

      history.pushState({}, '', '/apps');
      history.replaceState({}, '', '/account/billing');

      expect(screens()).toEqual(['/', '/apps', '/account/billing']);
    });

    test('going back is a screen', async () => {
      capture();
      history.pushState({}, '', '/apps');

      const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
      history.back();
      await popped;

      expect(screens()).toEqual(['/', '/apps', '/']);
    });

    test('a change of only the query or the hash is the same screen', () => {
      capture();

      history.pushState({}, '', '/?tab=logs');
      history.replaceState({}, '', '/?tab=logs#row-7');

      expect(screens()).toEqual(['/']);
    });

    test('id-like segments are collapsed: numbers, UUIDs and long hex ids', () => {
      capture();

      history.pushState({}, '', '/apps/6992e936e5f744ef551bf93a/sessions/42');
      history.pushState({}, '', '/users/3F2504E0-4F89-11D3-9A0C-0305E82C3301/edit');
      history.pushState({}, '', '/v2/docs/getting-started');

      expect(screens()).toEqual(['/', '/apps/{id}/sessions/{id}', '/users/{id}/edit', '/v2/docs/getting-started']);
    });

    test('the same screen with another id is a new view of it', () => {
      capture();

      history.pushState({}, '', '/apps/1');
      history.pushState({}, '', '/apps/2');

      expect(screens()).toEqual(['/', '/apps/{id}', '/apps/{id}']);
    });

    test('the app\'s mapper names the screen from the raw path and can skip a route', () => {
      capture({ screenName: (path: string) => path.startsWith('/apps/') ? 'App' : path === '/' ? undefined : path });

      history.pushState({}, '', '/apps/42');
      history.pushState({}, '', '/account');

      expect(screens()).toEqual(['App', '/account']);
    });

    test('a mapper that throws does not fail the app\'s navigation', () => {
      capture({ screenName: (path: string) => { if (path === '/apps') throw new Error('bad mapper'); return path; } });

      expect(() => history.pushState({}, '', '/apps')).not.toThrow();
      history.pushState({}, '', '/account');

      expect(location.pathname).toBe('/account');
      expect(screens()).toEqual(['/', '/account']);
    });

    test('routes: false captures no screen', () => {
      capture({ routes: false });

      history.pushState({}, '', '/apps');

      expect(screens()).toEqual([]);
    });

    test('nothing is captured after the last subscriber leaves', () => {
      capture();
      stop();

      history.pushState({}, '', '/apps');

      expect(screens()).toEqual(['/']);
    });
  });

  describe('clicks', () => {
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    test('a click inside a button is an action with the button and its text', () => {
      document.body.innerHTML = '<button id="save"><span class="icon"></span><span>Save\n   changes</span></button>';
      capture();

      click('span.icon');

      expect(actions().map(sent)).toMatchObject([{ type: 'actionEvent', action: 'click', sender: 'button#save', senderTitle: 'Save changes' }]);
    });

    test('data-shipbook names the control, before its label and its text', () => {
      document.body.innerHTML = '<a href="#" data-shipbook="open-billing" aria-label="Facturation">Facturation de Jean</a>';
      capture();

      click('a');

      expect(actions()).toMatchObject([{ sender: 'a', senderTitle: 'open-billing' }]);
    });

    test('aria-label names a control that has no data-shipbook, and the role is part of the sender', () => {
      document.body.innerHTML = '<div role="tab" aria-label="Logs"><svg></svg></div>';
      capture();

      click('svg');

      expect(actions()).toMatchObject([{ sender: 'div[role=tab]', senderTitle: 'Logs' }]);
    });

    test('text is cut at 40 characters', () => {
      document.body.innerHTML = `<button>${'x'.repeat(41)}</button>`;
      capture();

      click('button');

      expect(actions()[0].senderTitle).toBe('x'.repeat(40));
    });

    test('a form control is named by its label and never by what the user typed or chose', () => {
      document.body.innerHTML = `
        <label for="email">Email</label><input id="email" value="jane@example.com">
        <select id="plan"><option selected>Enterprise plan</option></select>
        <textarea id="note">a private note</textarea>`;
      capture();

      click('#email');
      click('#plan');
      click('#note');

      expect(actions()).toMatchObject([{ sender: 'input#email', senderTitle: 'Email' }, { sender: 'select#plan' }, { sender: 'textarea#note' }]);
      expect(actions().map(action => action.senderTitle)).toEqual(['Email', undefined, undefined]);
      expect(JSON.stringify(captured)).not.toMatch(/jane@example\.com|Enterprise plan|a private note/);
    });

    test('a click on anything that is not a control is not recorded', () => {
      document.body.innerHTML = `
        <p id="text">Invoice for Jane Doe</p>
        <div role="main"><span id="inside-landmark">jane@example.com</span></div>
        <div role="textbox" contenteditable="true" id="editor">typed by the user</div>`;
      capture();

      click('#text');
      click('#inside-landmark');
      click('#editor');

      expect(actions()).toEqual([]);
    });

    test('anything with data-shipbook is a control', () => {
      document.body.innerHTML = '<div data-shipbook="log-row"><span>2026-11-30 an error with a user id</span></div>';
      capture();

      click('span');

      expect(actions()).toMatchObject([{ sender: 'div', senderTitle: 'log-row' }]);
    });

    test('rapid clicks on the same control are one action, and a later one is a new action', () => {
      let now = Date.UTC(2026, 10, 30, 12);
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      document.body.innerHTML = '<button>Next</button>';
      capture();

      click('button');
      now += 200;
      click('button');
      now += 400;
      click('button');
      now += 500;
      click('button');

      expect(actions()).toHaveLength(2);
    });

    test('at most 20 clicks a second are recorded', () => {
      let now = Date.UTC(2026, 10, 30, 12);
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      document.body.innerHTML = [...Array(25).keys()].map(i => `<button id="b${i}">Button ${i}</button>`).join('');
      capture();

      for (let i = 0; i < 25; i++) click(`#b${i}`);
      now += 1000;
      click('#b0');

      expect(actions().map(action => action.sender)).toEqual([...[...Array(20).keys()].map(i => `button#b${i}`), 'button#b0']);
    });

    test('a click whose propagation the app stops is still recorded', () => {
      document.body.innerHTML = '<button>Delete</button>';
      document.querySelector('button')!.addEventListener('click', event => event.stopPropagation());
      capture();

      click('button');

      expect(actions()).toMatchObject([{ senderTitle: 'Delete' }]);
    });

    test('clicks: false captures no click', () => {
      document.body.innerHTML = '<button>Save</button>';
      capture({ clicks: false });

      click('button');

      expect(actions()).toEqual([]);
    });
  });

  describe('API calls', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    test('a fetch is a start and an end request event that share an id', async () => {
      capture({ routes: false });

      const response = await fetch('/api/apps/6992e936e5f744ef551bf93a/logs');

      expect(response.status).toBe(200);
      expect(originalFetch).toHaveBeenCalledWith('/api/apps/6992e936e5f744ef551bf93a/logs', undefined);
      const [start, end] = requests();
      expect(requests()).toHaveLength(2);
      expect(sent(start)).toEqual({
        type: 'requestEvent', time: start.time.toISOString(), orderId: start.orderId, event: 'start', kind: 'http',
        method: 'GET', route: '/api/apps/{id}/logs', requestId: expect.stringMatching(UUID), requestTime: start.time.toISOString()
      });
      expect(sent(end)).toEqual({
        type: 'requestEvent', time: end.time.toISOString(), orderId: end.orderId, event: 'end', kind: 'http',
        method: 'GET', route: '/api/apps/{id}/logs', requestId: start.requestId, requestTime: start.time.toISOString(),
        startTime: start.time.toISOString(), startOrderId: start.orderId, status: 200, outcome: 'ok', duration: expect.any(Number)
      });
      expect(end.duration).toBeGreaterThanOrEqual(0);
    });

    test('the method comes from the init or the Request, in upper case', async () => {
      capture({ routes: false });

      await fetch('/api/apps', { method: 'post' });
      await fetch(new Request('http://localhost/api/apps/7', { method: 'DELETE' }));
      await fetch(new URL('http://localhost/api/account'));

      expect(requests().filter(request => request.event === 'start').map(request => `${request.method} ${request.route}`))
        .toEqual(['POST /api/apps', 'DELETE /api/apps/{id}', 'GET /api/account']);
    });

    test('the query, the fragment, credentials and the body never leave the page', async () => {
      capture({ routes: false });

      await fetch('https://jane:hunter2@api.example.com/v1/users/42?token=secret#section', { method: 'POST', body: '{"card":"4242"}' });

      expect(requests().map(request => request.route)).toEqual(['https://api.example.com/v1/users/{id}', 'https://api.example.com/v1/users/{id}']);
      expect(JSON.stringify(captured)).not.toMatch(/secret|section|hunter2|jane|4242/);
    });

    test('a call to another origin keeps the origin, a call to the page\'s own is a path', async () => {
      capture({ routes: false });

      await fetch('http://localhost/api/apps');
      await fetch('https://api.example.com/apps');

      expect(requests().filter(request => request.event === 'start').map(request => request.route)).toEqual(['/api/apps', 'https://api.example.com/apps']);
    });

    test.each([[400], [404], [500], [503]])('a %i is an error for the caller', async (status) => {
      originalFetch.mockResolvedValue(new Response('', { status }));
      capture({ routes: false });

      await fetch('/api/apps');

      expect(requests()[1]).toMatchObject({ event: 'end', status, outcome: 'error' });
    });

    test.each([[200], [204], [304]])('a %i is ok', async (status) => {
      originalFetch.mockResolvedValue(new Response(null, { status }));
      capture({ routes: false });

      await fetch('/api/apps');

      expect(requests()[1]).toMatchObject({ event: 'end', status, outcome: 'ok' });
    });

    test('a call that gets no answer ends as an error with no status, and the caller still gets the rejection', async () => {
      originalFetch.mockRejectedValue(new TypeError('Failed to fetch'));
      capture({ routes: false });

      await expect(fetch('/api/apps')).rejects.toThrow('Failed to fetch');
      await new Promise(resolve => setTimeout(resolve));

      const [, end] = requests();
      expect(end).toMatchObject({ event: 'end', outcome: 'error' });
      expect(sent(end)).not.toHaveProperty('status');
    });

    test('the SDK\'s own calls to Shipbook and calls that are not HTTP are not captured', async () => {
      capture({ routes: false });

      await fetch(connectionClient.BASE_URL + 'sessions/uploadSavedData', { method: 'POST' });
      await fetch('data:text/plain,hello');
      await fetch('blob:http://localhost/3f2504e0');

      expect(originalFetch).toHaveBeenCalledTimes(3);
      expect(requests()).toEqual([]);
    });

    test('an XMLHttpRequest is a start at send and an end when it is done', () => {
      capture({ routes: false });
      const xhr = new XMLHttpRequest();

      xhr.open('put', '/api/apps/42?draft=1');
      expect(requests()).toEqual([]);
      xhr.send('{"name":"secret name"}');
      expect(requests()).toMatchObject([{ event: 'start', method: 'PUT', route: '/api/apps/{id}' }]);

      Object.defineProperty(xhr, 'status', { value: 500 });
      xhr.dispatchEvent(new ProgressEvent('loadend'));

      const [start, end] = requests();
      expect(end).toMatchObject({ event: 'end', method: 'PUT', route: '/api/apps/{id}', status: 500, outcome: 'error', requestId: start.requestId, startOrderId: start.orderId });
      expect(JSON.stringify(captured)).not.toMatch(/draft|secret name/);
    });

    test('an XMLHttpRequest that fails with no answer ends as an error with no status', () => {
      capture({ routes: false });
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/apps');
      xhr.send();

      xhr.dispatchEvent(new ProgressEvent('loadend'));

      expect(requests()[1]).toMatchObject({ event: 'end', outcome: 'error' });
      expect(sent(requests()[1])).not.toHaveProperty('status');
    });

    test('an XMLHttpRequest that is sent again ends each request once', () => {
      capture({ routes: false });
      const xhr = new XMLHttpRequest();
      const finish = (status: number) => {
        Object.defineProperty(xhr, 'status', { value: status, configurable: true });
        xhr.dispatchEvent(new ProgressEvent('loadend'));
      };

      xhr.open('GET', '/api/apps');
      xhr.send();
      finish(200);
      xhr.open('GET', '/api/account');
      xhr.send();
      finish(500);

      expect(requests().map(request => `${request.event} ${request.route} ${request.status ?? ''}`.trim()))
        .toEqual(['start /api/apps', 'end /api/apps 200', 'start /api/account', 'end /api/account 500']);
    });

    test('a call the capture cannot read is still made, uncaptured', async () => {
      capture({ routes: false });

      const response = await fetch('http://[not a url', { method: 'POST' });

      expect(response.status).toBe(200);
      expect(originalFetch).toHaveBeenCalledWith('http://[not a url', { method: 'POST' });
      expect(requests()).toEqual([]);
    });

    test('open() passes on exactly the arguments it got, so a request stays asynchronous', () => {
      const open = jest.spyOn(XMLHttpRequest.prototype, 'open');
      capture({ routes: false });

      new XMLHttpRequest().open('GET', '/api/apps');

      expect(open.mock.calls).toEqual([['GET', '/api/apps']]);
    });

    test('fetch and XMLHttpRequest are the app\'s own again after the last subscriber leaves', async () => {
      const { open, send } = XMLHttpRequest.prototype;
      capture({ routes: false });
      expect(window.fetch).not.toBe(originalFetch);

      stop();
      await fetch('/api/apps');

      expect(window.fetch).toBe(originalFetch);
      expect(XMLHttpRequest.prototype.open).toBe(open);
      expect(XMLHttpRequest.prototype.send).toBe(send);
      expect(requests()).toEqual([]);
    });
  });
});
