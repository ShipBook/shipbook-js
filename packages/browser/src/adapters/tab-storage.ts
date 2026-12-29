import { type ITabStorage, InnerLog } from '@shipbook/core';

const SESSION_KEY = 'shipbook.session';
const OPEN_KEY = 'shipbook.open';

/**
 * Browser tab storage adapter using sessionStorage, which a reload and a move to another page of the site keep
 */
class BrowserTabStorage implements ITabStorage {
  private opened = false;

  // Throws where the browser blocks the storage.
  private open(): Storage | undefined {
    // A frame shares the storage of the page it is in, and two open pages cannot write one session.
    if (window.top !== window) return undefined;

    const { sessionStorage } = window;
    if (this.opened) return sessionStorage;
    // A duplicated tab, or one from window.open, starts with a copy taken while the page it comes from was open.
    if (sessionStorage.getItem(OPEN_KEY)) sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.setItem(OPEN_KEY, 'true');
    this.opened = true;

    document.addEventListener('visibilitychange', () => this.markOpen(document.visibilityState === 'visible'));
    window.addEventListener('pageshow', () => this.markOpen(true));
    window.addEventListener('pagehide', () => this.markOpen(false));
    return sessionStorage;
  }

  // Taken off already when the page is hidden: a phone ends a hidden page without another event.
  private markOpen(isOpen: boolean): void {
    try {
      if (isOpen) window.sessionStorage.setItem(OPEN_KEY, 'true');
      else window.sessionStorage.removeItem(OPEN_KEY);
    } catch (error) {
      InnerLog.e('tab storage mark error', error);
    }
  }

  get<T = object>(): T | undefined {
    try {
      const value = this.open()?.getItem(SESSION_KEY);
      return value ? JSON.parse(value) as T : undefined;
    } catch (error) {
      InnerLog.e('tab storage get error', error);
      return undefined;
    }
  }

  set(value: object): void {
    try {
      this.open()?.setItem(SESSION_KEY, JSON.stringify(value));
    } catch (error) {
      InnerLog.e('tab storage set error', error);
      // The older one left there would give the next page order ids that are used already.
      this.remove();
    }
  }

  remove(): void {
    try {
      this.open()?.removeItem(SESSION_KEY);
    } catch (error) {
      InnerLog.e('tab storage remove error', error);
    }
  }
}

export const tabStorage = new BrowserTabStorage();
