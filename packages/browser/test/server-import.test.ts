/**
 * @jest-environment node
 */

const globals = globalThis as Record<string, unknown>;
const fetchMock = jest.fn();

const importBrowser = async () => {
  jest.resetModules();
  return import('../src');
};

const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

describe('import where there is no page', () => {
  const { navigator } = globalThis;

  beforeEach(() => {
    fetchMock.mockReset().mockRejectedValue(new Error('no network in tests'));
    setGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    setGlobal('navigator', navigator);
    delete globals.document;
    delete globals.window;
    delete globals.localStorage;
    jest.restoreAllMocks();
  });

  it('imports, and a logger writes to the console', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation();

    const { Shipbook } = await importBrowser();
    Shipbook.getLogger('Cart').i('rendered');
    await new Promise(resolve => setImmediate(resolve));

    expect(info).toHaveBeenCalledWith(expect.stringContaining('rendered'));
  });

  // Node has a navigator since version 21.
  it.each([
    ['without a navigator', undefined],
    ['with a navigator', { userAgent: 'Node.js/22', language: 'en-US' }]
  ])('start does nothing in a Node %s', async (_name, value) => {
    setGlobal('navigator', value);
    const { Shipbook } = await importBrowser();

    await expect(Shipbook.start('app', 'key')).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(Shipbook.getUUID()).toBeUndefined();
    expect(Shipbook.getSessionHeaders()).toEqual({});
  });

  it('the rest of the API does not throw before or after start', async () => {
    jest.spyOn(console, 'info').mockImplementation();
    const { Shipbook } = await importBrowser();

    const useApi = () => {
      Shipbook.registerUser('user');
      Shipbook.screen('Cart');
      Shipbook.flush();
      Shipbook.logout();
    };

    expect(useApi).not.toThrow();
    await Shipbook.start('app', 'key');
    expect(useApi).not.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still listens to the page and logs in where there is one', async () => {
    const document = { addEventListener: jest.fn(), visibilityState: 'visible', title: 'Shop' };
    const window = { addEventListener: jest.fn(), location: { hostname: 'shop.example' } };
    setGlobal('document', document);
    setGlobal('window', window);
    setGlobal('navigator', { userAgent: 'Chrome', language: 'en-US' });
    // Event capture is off, so this small stand-in for a page is enough to log in.
    const config = JSON.stringify({ appenders: [], loggers: [], eventLoggingDisabled: true });
    setGlobal('localStorage', { getItem: (key: string) => key === 'config' ? config : null, setItem() {}, removeItem() {} });

    const { Shipbook } = await importBrowser();
    await Shipbook.start('app', 'key');

    expect(document.addEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(window.addEventListener).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    expect(fetchMock).toHaveBeenCalledWith('https://api.shipbook.io/v2/auth/loginSdk', expect.anything());
  });
});
