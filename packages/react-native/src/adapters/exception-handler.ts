import type { IExceptionHandler, ExceptionCallback } from '@shipbook/core';

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;

// React Native's ErrorUtils is a global
declare const ErrorUtils: {
  getGlobalHandler(): GlobalHandler;
  setGlobalHandler(handler: GlobalHandler): void;
};

interface ExceptionsManager {
  handleException(error: unknown, isFatal: boolean): void;
}

interface HermesInternal {
  hasPromise?(): boolean;
  enablePromiseRejectionTracker?(options: {
    allRejections: boolean;
    onUnhandled(id: number, rejection: unknown): void;
    onHandled(id: number): void;
  }): void;
}

const exceptionsManagerModule = require('react-native/Libraries/Core/ExceptionsManager') as { default?: ExceptionsManager };
// RN <= 0.76 exports it as module.exports, newer versions as the default export
const exceptionsManager = exceptionsManagerModule.default ?? (exceptionsManagerModule as ExceptionsManager);

/**
 * React Native exception handler adapter
 */
class ReactNativeExceptionHandler implements IExceptionHandler {
  private active = false;
  private callback?: ExceptionCallback;
  private originalGlobalHandler?: GlobalHandler;
  private originalHandleException?: ExceptionsManager['handleException'];
  // RN's own global handler forwards to handleException, which must not report the same error twice
  private inGlobalHandler = false;
  // Hermes can't read or remove a tracker, so it is installed once and goes quiet after stop()
  private rejectionTrackerInstalled = false;

  private describeUnknown(error: unknown): string {
    if (error == null) return 'Unknown error';
    if (typeof error === 'object') {
      try { return JSON.stringify(error); } catch { /* circular ref */ }
    }
    return String(error);
  }

  private report(error: unknown, isFatal: boolean | undefined, nonErrorName: string): void {
    try {
      if (!(error instanceof Error)) {
        this.callback?.(nonErrorName, this.describeUnknown(error), '', isFatal);
        return;
      }
      const { componentStack } = error as Error & { componentStack?: string };
      const stack = componentStack ? `${error.stack ?? ''}\n\nComponent stack:${componentStack}` : error.stack;
      this.callback?.(error.name, error.message, stack, isFatal);
    } catch {
      // Reporting must never stop React Native's own handling of the error
    }
  }

  start(onException: ExceptionCallback): void {
    if (this.active) return;

    this.callback = onException;

    const originalGlobalHandler = ErrorUtils.getGlobalHandler();
    this.originalGlobalHandler = originalGlobalHandler;
    ErrorUtils.setGlobalHandler((error, isFatal) => {
      this.report(error, isFatal, 'Exception');
      this.inGlobalHandler = true;
      try {
        originalGlobalHandler(error, isFatal);
      } finally {
        this.inGlobalHandler = false;
      }
    });

    // RN >= 0.78 sends uncaught render errors here without passing through ErrorUtils
    const originalHandleException = exceptionsManager.handleException;
    this.originalHandleException = originalHandleException;
    exceptionsManager.handleException = (error, isFatal) => {
      if (!this.inGlobalHandler) this.report(error, isFatal, 'Exception');
      originalHandleException(error, isFatal);
    };

    // RN tracks rejections only in dev, where they already reach handleException
    const hermes = (globalThis as { HermesInternal?: HermesInternal }).HermesInternal;
    if (!__DEV__ && !this.rejectionTrackerInstalled && hermes?.hasPromise?.() && hermes.enablePromiseRejectionTracker) {
      hermes.enablePromiseRejectionTracker({
        allRejections: true,
        onUnhandled: (_id, rejection) => this.report(rejection, false, 'UnhandledRejection'),
        onHandled: () => { /* the default prints a console warning */ }
      });
      this.rejectionTrackerInstalled = true;
    }

    this.active = true;
  }

  stop(): void {
    if (!this.active) return;

    if (this.originalGlobalHandler) {
      ErrorUtils.setGlobalHandler(this.originalGlobalHandler);
    }
    if (this.originalHandleException) {
      exceptionsManager.handleException = this.originalHandleException;
    }

    this.active = false;
    this.callback = undefined;
    this.originalGlobalHandler = undefined;
    this.originalHandleException = undefined;
  }

  isActive(): boolean {
    return this.active;
  }
}

export const exceptionHandler = new ReactNativeExceptionHandler();
