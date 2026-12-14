import { InnerLog, Log, logManager } from '@shipbook/core';
import type { PlatformAdapters } from '@shipbook/core';
import { connectionClient } from '@shipbook/core';
import { ScreenEvent, CustomEvent, TimeEvent, Message } from '@shipbook/core';
import type { Attributes } from '@shipbook/core';
import sessionManager from './session-manager';
import type { LoginOptions } from './models';

/**
 * Main Shipbook SDK class for client platforms (browser, React Native).
 *
 * Usage:
 * 1. Platform packages call Shipbook.configure() with platform adapters
 * 2. Users call Shipbook.start() with their app credentials
 * 3. Users get loggers via Shipbook.getLogger()
 */
export default class Shipbook {
  private static configured = false;
  private static started?: { appId: string; appKey: string; sessionUrl: Promise<string | undefined> };

  /**
   * Initialize Shipbook with platform-specific adapters.
   * Called by platform packages (react-native, browser).
   */
  static init(adapters: PlatformAdapters & { platformVersion?: string }): void {
    sessionManager.init(adapters);
    Shipbook.configured = true;
    Shipbook.started = undefined;
  }

  /**
   * Start Shipbook with your app credentials.
   * Calling it again with the same credentials does not log in again: it returns the first call's result.
   *
   * @param appId Your Shipbook app ID
   * @param appKey Your Shipbook app key
   * @param options Optional configuration (appVersion, appBuild)
   * @returns Session URL if successful
   */
  static async start(
    appId: string,
    appKey: string,
    options?: LoginOptions
  ): Promise<string | undefined> {
    if (!Shipbook.configured) {
      throw new Error(
        'Shipbook not configured. Import from a platform package (@shipbook/react-native, @shipbook/browser, or @shipbook/node)'
      );
    }
    if (Shipbook.started?.appId === appId && Shipbook.started.appKey === appKey) return Shipbook.started.sessionUrl;

    const sessionUrl = sessionManager.login(appId, appKey, options);
    Shipbook.started = { appId, appKey, sessionUrl };
    // A start that threw made no login request, so the next call may try again.
    sessionUrl.catch(() => {
      if (Shipbook.started?.sessionUrl === sessionUrl) Shipbook.started = undefined;
    });
    return sessionUrl;
  }

  /**
   * Enable or disable internal SDK logging (for debugging)
   */
  static enableInnerLog(enable: boolean): void {
    InnerLog.enabled = enable;
  }

  /**
   * Set a custom API URL (for enterprise deployments)
   */
  static setConnectionUrl(url: string): void {
    connectionClient.BASE_URL = url.endsWith('/') ? url : url + '/';
  }

  /**
   * Register the current user for tracking
   */
  static registerUser(
    userId: string,
    userName?: string,
    fullName?: string,
    email?: string,
    phoneNumber?: string,
    additionalInfo?: object
  ): void {
    sessionManager.registerUser(userId, userName, fullName, email, phoneNumber, additionalInfo);
  }

  /**
   * Logout the current user and start a new session
   */
  static logout(): void {
    sessionManager.logout();
  }

  /**
   * Get a logger instance for a specific tag/module
   *
   * @param tag The tag/module name for this logger
   * @returns A Log instance
   */
  static getLogger(tag: string): Log {
    return new Log(tag);
  }

  /**
   * Flush all pending logs to the server
   */
  static flush(): void {
    logManager.flush();
  }

  /**
   * Log a screen view event
   *
   * @param name The screen name
   */
  static screen(name: string): void {
    sessionManager.pushEvent(new ScreenEvent(name), false);
  }

  /**
   * Log an event of your own: something the user did or that happened in the app
   *
   * @param name The event name (up to 64 characters)
   * @param attributes Up to 20 facts about it, under keys of up to 64 characters; strings are cut at 128 characters
   * @param value A number to sum over the events, such as a price
   */
  static event(name: string, attributes?: Attributes, value?: number): void {
    sessionManager.pushEvent(new CustomEvent(name, attributes, value), false);
  }

  /**
   * Start timing something; call the returned function when it ends to log how long it took
   *
   * @param name The name of what is timed (up to 64 characters)
   * @param attributes Up to 20 facts about it, under keys of up to 64 characters; strings are cut at 128 characters
   * @returns A function that stops the clock and logs the time event
   */
  static time(name: string, attributes?: Attributes): () => void {
    const start = Date.now();
    return () => sessionManager.pushEvent(new TimeEvent(name, Date.now() - start, attributes), false);
  }

  /**
   * Log how long a promise takes to settle or a function takes to run; the result is passed through
   *
   * @param name The name of what is timed (up to 64 characters)
   * @param promiseOrFn A promise, or a function that is called at once and may return one
   */
  static measure<T>(name: string, promiseOrFn: Promise<T> | (() => Promise<T>)): Promise<T>;
  static measure<T>(name: string, fn: () => T): T;
  static measure<T>(name: string, promiseOrFn: Promise<T> | (() => T | Promise<T>)): T | Promise<T> {
    const stop = Shipbook.time(name);
    let result: T | Promise<T>;
    try {
      result = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
    } catch (error) {
      stop();
      throw error;
    }
    if (result instanceof Promise) result.then(stop, stop);
    else stop();
    return result;
  }

  /**
   * Register a wrapper class so the SDK skips it when determining the caller.
   * Matches any method on the class (e.g., Logger matches Logger.log, Logger.error, etc.)
   * Pass the class itself for minification safety, or a string for third-party internals.
   */
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  static addWrapperClass(cls: Function | string): void {
    const name = typeof cls === 'string' ? cls : cls.name;
    Message.ignoreClasses.add(name);
  }

  /**
   * Set extra stack frames to skip beyond the SDK internals.
   * Use this for third-party wrappers in minified code where you can't pass the class.
   */
  static setStackOffset(offset: number): void {
    Message.stackOffset = offset;
  }

  /**
   * Get the unique device ID
   */
  static getUUID(): string | undefined {
    return sessionManager.getUUID();
  }

  /**
   * Headers to attach to requests toward your own backend so its Shipbook sessions
   * link back to this app session ({} until login completes).
   */
  static getSessionHeaders(): Record<string, string> {
    return sessionManager.getSessionHeaders();
  }
}
