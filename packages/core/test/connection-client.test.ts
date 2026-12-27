import connectionClient, { HttpMethod } from '../src/networking/connection-client';
import { APP_ID_HEADER, SDK_HEADER, PAUSE_HEADER } from '../src/models/session';

describe('connectionClient without a control plane (the server SDKs)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([
    ['a 429 with Retry-After', 429, { 'Retry-After': '120' }],
    ['a 503 with Retry-After', 503, { 'Retry-After': '120' }],
    ['a 429 without Retry-After', 429, {}],
    ['a 401 with x-shipbook-pause', 401, { [PAUSE_HEADER]: '120', 'Retry-After': '120' }]
  ])('%s neither pauses nor backs off, and no control header is sent', async (_name, status, responseHeaders) => {
    connectionClient.setDeps({ getToken: () => 'token', refreshToken: async () => false });
    const fetchSpy = jest.spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('', { status, headers: responseHeaders }));

    const first = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);
    const second = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

    expect(first.status).toBe(status);
    expect(second.status).toBe(status);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const headers = fetchSpy.mock.calls[1][1]!.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer token');
    expect(headers.has(APP_ID_HEADER)).toBe(false);
    expect(headers.has(SDK_HEADER)).toBe(false);
  });

  test('a body that is already text is sent as it is, and keepalive only when the caller asks for it', async () => {
    connectionClient.setDeps({ getToken: () => 'token', refreshToken: async () => false });
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(''));

    await connectionClient.request('sessions/uploadSavedData', '[{"logs":[]}]', HttpMethod.POST, true);
    await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

    expect(fetchSpy.mock.calls.map(([, init]) => ({ body: init!.body, keepalive: init!.keepalive }))).toEqual([
      { body: '[{"logs":[]}]', keepalive: true },
      { body: '{"sessions":[]}', keepalive: undefined }
    ]);
  });

  test('a request sent again after a token refresh keeps its keepalive', async () => {
    let token = 'expired';
    connectionClient.setDeps({ getToken: () => token, refreshToken: async () => { token = 'fresh'; return true; } });
    const fetchSpy = jest.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response(JSON.stringify({ name: 'TokenExpired' }), { status: 401, statusText: 'TokenExpired' }))
      .mockImplementationOnce(async () => new Response(''));

    const resp = await connectionClient.request('sessions/uploadSavedData', '[]', HttpMethod.POST, true);

    expect(resp.ok).toBe(true);
    expect(fetchSpy.mock.calls.map(([, init]) => init!.keepalive)).toEqual([true, true]);
    expect((fetchSpy.mock.calls[1][1]!.headers as Headers).get('Authorization')).toBe('Bearer fresh');
  });
});

describe('connectionClient when the token has expired', () => {
  // What the server answers: the name is in the body only. The status text is HTTP's own, and empty over HTTP/2.
  const answer = (name: string, message: string, statusText = 'Unauthorized') =>
    new Response(JSON.stringify({ name, message }), { status: 401, statusText });
  const tokenExpired = (statusText?: string) => answer('TokenExpired', 'Token Expired', statusText);
  const sentTokens = (fetchSpy: jest.SpiedFunction<typeof fetch>) =>
    fetchSpy.mock.calls.map(([, init]) => (init!.headers as Headers).get('Authorization'));

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([
    ['HTTP/1.1', 'Unauthorized'],
    ['HTTP/2', '']
  ])('over %s the token is refreshed and the request is sent again with the new one', async (_name, statusText) => {
    let token = 'expired';
    const refreshToken = jest.fn(async () => { token = 'fresh'; return true; });
    connectionClient.setDeps({ getToken: () => token, refreshToken });
    const fetchSpy = jest.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => tokenExpired(statusText))
      .mockImplementationOnce(async () => new Response('{}'));

    const resp = await connectionClient.request('sessions/uploadSavedData', [{ logs: [] }], HttpMethod.POST);

    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(resp.status).toBe(200);
    expect(sentTokens(fetchSpy)).toEqual(['Bearer expired', 'Bearer fresh']);
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, init!.method, init!.body])).toEqual([
      [connectionClient.BASE_URL + 'sessions/uploadSavedData', 'POST', '[{"logs":[]}]'],
      [connectionClient.BASE_URL + 'sessions/uploadSavedData', 'POST', '[{"logs":[]}]']
    ]);
  });

  test('a refresh that fails hands the caller the 401, its body still unread', async () => {
    const refreshToken = jest.fn(async () => false);
    connectionClient.setDeps({ getToken: () => 'expired', refreshToken });
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => tokenExpired());

    const resp = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(resp.status).toBe(401);
    expect(await resp.json()).toEqual({ name: 'TokenExpired', message: 'Token Expired' });
  });

  test.each([
    ['names another error', () => answer('AuthError', 'Unauthorized')],
    ['is not JSON', () => new Response('<html>Unauthorized</html>', { status: 401 })],
    ['is empty', () => new Response('', { status: 401 })],
    ['is JSON null', () => new Response('null', { status: 401 })]
  ])('a 401 whose body %s is not refreshed, and its body is still unread', async (_name, unauthorized) => {
    const refreshToken = jest.fn(async () => true);
    connectionClient.setDeps({ getToken: () => 'token', refreshToken });
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => unauthorized());

    const resp = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

    expect(refreshToken).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(resp.status).toBe(401);
    expect(await resp.text()).toBe(await unauthorized().text());
  });

  test('another status whose body names TokenExpired is not refreshed', async () => {
    const refreshToken = jest.fn(async () => true);
    connectionClient.setDeps({ getToken: () => 'token', refreshToken });
    const fetchSpy = jest.spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ name: 'TokenExpired' }), { status: 403 }));

    const resp = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

    expect(refreshToken).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(resp.status).toBe(403);
  });

  describe('never loops', () => {
    let fetchSpy: jest.SpiedFunction<typeof fetch>;

    beforeEach(() => {
      // Fails the test instead of hanging it, should a change bring a loop back.
      fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        if (fetchSpy.mock.calls.length > 20) throw new Error('the refresh is looping');
        return tokenExpired();
      });
    });

    test('a request still answered TokenExpired after the refresh is sent twice, not again', async () => {
      const refreshToken = jest.fn(async () => true);
      connectionClient.setDeps({ getToken: () => 'still expired', refreshToken });

      const resp = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

      expect(refreshToken).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(resp.status).toBe(401);
      expect(await resp.json()).toEqual({ name: 'TokenExpired', message: 'Token Expired' });
    });

    test("the refresh's own request answered TokenExpired is not refreshed (the Node SDK logs in with the token it holds)", async () => {
      const refreshToken = jest.fn(async () =>
        (await connectionClient.request('auth/loginSdkServer', { appId: 'app', appKey: 'key' }, HttpMethod.POST)).ok);
      connectionClient.setDeps({ getToken: () => 'expired', refreshToken });

      const resp = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

      expect(refreshToken).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls.map(([url]) => String(url).replace(connectionClient.BASE_URL, '')))
        .toEqual(['sessions/ingest', 'auth/loginSdkServer']);
      expect(resp.status).toBe(401);
    });

    test('the next expired token is refreshed again', async () => {
      let token = 'expired';
      const refreshToken = jest.fn(async () => { token = 'fresh'; return true; });
      connectionClient.setDeps({ getToken: () => token, refreshToken });
      fetchSpy.mockImplementation(async (_url, init) =>
        (init!.headers as Headers).get('Authorization') === 'Bearer fresh' ? new Response('{}') : tokenExpired());

      const first = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);
      token = 'expired';
      const second = await connectionClient.request('sessions/ingest', { sessions: [] }, HttpMethod.POST);

      expect([first.status, second.status]).toEqual([200, 200]);
      expect(refreshToken).toHaveBeenCalledTimes(2);
      expect(sentTokens(fetchSpy)).toEqual(['Bearer expired', 'Bearer fresh', 'Bearer expired', 'Bearer fresh']);
    });
  });
});
