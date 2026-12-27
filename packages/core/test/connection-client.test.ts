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
