import type { exceptionHandler as ExceptionHandler } from '../src/adapters/exception-handler';

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;
interface ExceptionsManager { handleException: jest.Mock }
interface TrackerOptions {
  allRejections: boolean;
  onUnhandled(id: number, rejection: unknown): void;
  onHandled(id: number): void;
}

jest.mock('react-native/Libraries/Core/ExceptionsManager', () => ({
  __esModule: true,
  default: { handleException: jest.fn() }
}));

const testGlobal = globalThis as unknown as {
  ErrorUtils: { getGlobalHandler(): GlobalHandler; setGlobalHandler(handler: GlobalHandler): void };
  __DEV__: boolean;
  HermesInternal?: { hasPromise(): boolean; enablePromiseRejectionTracker: jest.Mock };
};

describe('ReactNativeExceptionHandler', () => {
  let handler: typeof ExceptionHandler;
  let exceptionsManager: ExceptionsManager;
  let rnHandleException: jest.Mock;
  let globalHandler: GlobalHandler;
  let rnGlobalHandler: jest.Mock;
  let onException: jest.Mock;

  const load = (dev: boolean) => {
    testGlobal.__DEV__ = dev;
    jest.isolateModules(() => {
      exceptionsManager = jest.requireMock('react-native/Libraries/Core/ExceptionsManager').default;
      handler = require('../src/adapters/exception-handler').exceptionHandler;
    });
    rnHandleException = jest.fn();
    exceptionsManager.handleException = rnHandleException;
    // Mirrors setUpErrorHandling.js: RN's global handler forwards to ExceptionsManager.handleException
    rnGlobalHandler = jest.fn((error: unknown, isFatal?: boolean) => exceptionsManager.handleException(error, isFatal));
    globalHandler = rnGlobalHandler;
    handler.start(onException);
  };

  beforeEach(() => {
    onException = jest.fn();
    testGlobal.ErrorUtils = {
      getGlobalHandler: () => globalHandler,
      setGlobalHandler: (h) => { globalHandler = h; }
    };
    testGlobal.HermesInternal = { hasPromise: () => true, enablePromiseRejectionTracker: jest.fn() };
  });

  afterEach(() => {
    handler.stop();
    delete testGlobal.HermesInternal;
  });

  const trackerOptions = () => testGlobal.HermesInternal!.enablePromiseRejectionTracker.mock.calls[0][0] as TrackerOptions;

  test('reports an uncaught JS error once and still runs React Native\'s handler', () => {
    load(false);
    const error = new TypeError('boom');

    globalHandler(error, true);

    expect(onException).toHaveBeenCalledTimes(1);
    expect(onException).toHaveBeenCalledWith('TypeError', 'boom', error.stack, true);
    expect(rnGlobalHandler).toHaveBeenCalledWith(error, true);
    expect(rnHandleException).toHaveBeenCalledWith(error, true);
  });

  test('reports an uncaught render error sent straight to ExceptionsManager, with its component stack', () => {
    load(false);
    const error = Object.assign(new Error('render failed'), { componentStack: '\n    in Profile\n    in App', isComponentError: true });

    exceptionsManager.handleException(error, true);

    expect(onException).toHaveBeenCalledWith('Error', 'render failed', `${error.stack}\n\nComponent stack:\n    in Profile\n    in App`, true);
    expect(rnHandleException).toHaveBeenCalledWith(error, true);
  });

  test('reports a render error caught by an error boundary as non-fatal', () => {
    load(false);

    exceptionsManager.handleException(new RangeError('bad index'), false);

    expect(onException).toHaveBeenCalledWith('RangeError', 'bad index', expect.any(String), false);
  });

  test('reports a non-Error value passed to ExceptionsManager', () => {
    load(false);

    exceptionsManager.handleException({ code: 42 }, false);

    expect(onException).toHaveBeenCalledWith('Exception', '{"code":42}', '', false);
    expect(rnHandleException).toHaveBeenCalledWith({ code: 42 }, false);
  });

  test('still runs React Native\'s handlers when the callback throws', () => {
    onException.mockImplementation(() => { throw new Error('callback failed'); });
    load(false);
    const error = new Error('boom');

    globalHandler(error, true);
    exceptionsManager.handleException(error, true);

    expect(rnGlobalHandler).toHaveBeenCalledWith(error, true);
    expect(rnHandleException).toHaveBeenCalledTimes(2);
  });

  test('tracks unhandled promise rejections on Hermes in release builds', () => {
    load(false);
    const options = trackerOptions();
    const error = new Error('request failed');

    options.onUnhandled(0, error);
    options.onUnhandled(1, 'timeout');

    expect(options.allRejections).toBe(true);
    expect(onException).toHaveBeenNthCalledWith(1, 'Error', 'request failed', error.stack, false);
    expect(onException).toHaveBeenNthCalledWith(2, 'UnhandledRejection', 'timeout', '', false);
  });

  test('leaves React Native\'s own rejection tracker in place in dev', () => {
    load(true);

    expect(testGlobal.HermesInternal!.enablePromiseRejectionTracker).not.toHaveBeenCalled();
  });

  test('skips rejection tracking when Hermes is not the Promise implementation', () => {
    testGlobal.HermesInternal = { hasPromise: () => false, enablePromiseRejectionTracker: jest.fn() };
    load(false);

    expect(testGlobal.HermesInternal.enablePromiseRejectionTracker).not.toHaveBeenCalled();
  });

  test('stop restores React Native\'s handlers and silences the rejection tracker', () => {
    load(false);
    const options = trackerOptions();

    handler.stop();
    globalHandler(new Error('after stop'), true);
    options.onUnhandled(0, new Error('after stop'));

    expect(handler.isActive()).toBe(false);
    expect(globalHandler).toBe(rnGlobalHandler);
    expect(exceptionsManager.handleException).toBe(rnHandleException);
    expect(onException).not.toHaveBeenCalled();
  });

  test('a restart reuses the installed rejection tracker', () => {
    load(false);
    const options = trackerOptions();

    handler.stop();
    handler.start(onException);
    options.onUnhandled(0, new Error('after restart'));

    expect(testGlobal.HermesInternal!.enablePromiseRejectionTracker).toHaveBeenCalledTimes(1);
    expect(onException).toHaveBeenCalledWith('Error', 'after restart', expect.any(String), false);
  });
});
