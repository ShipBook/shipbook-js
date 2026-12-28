import type { BaseAppender, BaseLog, ConfigResponse } from '../src';

const listeners: ((state: string) => void)[] = [];

jest.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_type: string, listener: (state: string) => void) => {
      listeners.push(listener);
      return { remove() {} };
    }
  },
  Dimensions: { get: () => ({ height: 2, width: 1 }) },
  NativeModules: {},
  Platform: { OS: 'ios', Version: '18' }
}));

jest.mock('react-native/Libraries/Core/ExceptionsManager', () => ({ __esModule: true, default: { handleException() {} } }));

jest.mock('@react-native-async-storage/async-storage', () => {
  const items = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      getItem: async (key: string) => items.get(key) ?? null,
      setItem: async (key: string, value: string) => { items.set(key, value); },
      removeItem: async (key: string) => { items.delete(key); }
    }
  };
});

test('React Native writes its app state and screen events, and no path event, with every type open', async () => {
  Object.assign(globalThis, { __DEV__: true, ErrorUtils: { getGlobalHandler: () => () => {}, setGlobalHandler() {} } });
  const rows: BaseLog[] = [];
  class RowsAppender implements BaseAppender {
    constructor(public name: string) {}
    update() {}
    push(log: BaseLog) { rows.push(log); }
    flush() {}
    destructor() {}
  }
  const config: ConfigResponse = {
    appenders: [{ type: 'RowsAppender', name: 'rows' }],
    loggers: [],
    events: { appEvent: true, screenEvent: true, pathEvent: true }
  };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ token: 'token', sessionUrl: 'url', config })));
  const { Shipbook } = await import('../src');
  Shipbook.registerAppender('RowsAppender', RowsAppender);

  await Shipbook.start('app', 'key');
  Shipbook.screen('Home');
  listeners.forEach(listener => listener('background'));
  Shipbook.logout();
  await new Promise(resolve => setImmediate(resolve));

  expect(rows.map(({ type }) => type)).toEqual(['screenEvent', 'appEvent']);
});
