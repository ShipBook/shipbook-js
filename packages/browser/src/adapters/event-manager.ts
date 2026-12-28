import { InnerLog, PathChange } from '@shipbook/core';
import type { IEventManager, AppState } from '@shipbook/core';

interface PathWatcher {
  callback: (event: PathChange, path: string, from?: string) => void;
  path?: string;
}

type HistoryMethod = 'pushState' | 'replaceState';

interface HistoryWrap {
  wrapper: History[HistoryMethod];
  // Undefined when the page had it from the prototype, as it is unless a library has put its own there.
  own?: History[HistoryMethod];
}

/**
 * Browser event manager adapter using the Page Visibility, History and Navigation APIs
 */
class BrowserEventManager implements IEventManager {
  private backgroundCallbacks: Array<() => void> = [];
  private foregroundCallbacks: Array<() => void> = [];
  private stateChangeCallbacks: Array<(state: AppState) => void> = [];
  private visibilityHandler?: () => void;
  private beforeUnloadHandler?: () => void;
  private pathWatchers: PathWatcher[] = [];
  private historyWraps: { [method in HistoryMethod]?: HistoryWrap } = {};

  constructor() {
    this.setupListeners();
  }

  private setupListeners(): void {
    // A server imports the SDK too, to render the page.
    if (typeof document === 'undefined') return;

    // Visibility change handler
    this.visibilityHandler = () => {
      const isVisible = document.visibilityState === 'visible';
      const state: AppState = isVisible ? 'active' : 'background';
      
      this.stateChangeCallbacks.forEach(cb => cb(state));

      if (isVisible) {
        this.foregroundCallbacks.forEach(cb => cb());
      } else {
        this.backgroundCallbacks.forEach(cb => cb());
      }
    };

    // Before unload handler (treat as background)
    this.beforeUnloadHandler = () => {
      this.backgroundCallbacks.forEach(cb => cb());
    };

    document.addEventListener('visibilitychange', this.visibilityHandler);
    window.addEventListener('beforeunload', this.beforeUnloadHandler);
  }

  onBackground(callback: () => void): () => void {
    this.backgroundCallbacks.push(callback);
    return () => {
      const index = this.backgroundCallbacks.indexOf(callback);
      if (index > -1) {
        this.backgroundCallbacks.splice(index, 1);
      }
    };
  }

  onForeground(callback: () => void): () => void {
    this.foregroundCallbacks.push(callback);
    return () => {
      const index = this.foregroundCallbacks.indexOf(callback);
      if (index > -1) {
        this.foregroundCallbacks.splice(index, 1);
      }
    };
  }

  onStateChange(callback: (state: AppState) => void): () => void {
    this.stateChangeCallbacks.push(callback);
    return () => {
      const index = this.stateChangeCallbacks.indexOf(callback);
      if (index > -1) {
        this.stateChangeCallbacks.splice(index, 1);
      }
    };
  }

  onPathChange(callback: PathWatcher['callback']): () => void {
    if (typeof document === 'undefined') return () => {};

    const watcher: PathWatcher = { callback };
    if (!this.pathWatchers.length) this.listenToPath();
    this.pathWatchers.push(watcher);
    this.checkPath(PathChange.Load);
    return () => {
      this.pathWatchers = this.pathWatchers.filter(other => other !== watcher);
      if (!this.pathWatchers.length) this.stopListeningToPath();
    };
  }

  private listenToPath(): void {
    window.addEventListener('popstate', this.locationHandler);
    window.addEventListener('hashchange', this.locationHandler);
    this.navigation?.addEventListener('currententrychange', this.entryHandler);
    this.wrapHistory('pushState', PathChange.Push);
    this.wrapHistory('replaceState', PathChange.Replace);
  }

  private stopListeningToPath(): void {
    window.removeEventListener('popstate', this.locationHandler);
    window.removeEventListener('hashchange', this.locationHandler);
    this.navigation?.removeEventListener('currententrychange', this.entryHandler);
    this.unwrapHistory('pushState');
    this.unwrapHistory('replaceState');
  }

  private wrapHistory(method: HistoryMethod, event: PathChange): void {
    // Still there from before, under a wrapper of another library.
    if (this.historyWraps[method]) return;

    try {
      const { history } = window;
      const original = history[method];
      const own = Object.prototype.hasOwnProperty.call(history, method) ? original : undefined;
      const checkPath = (change: PathChange) => this.checkPath(change);
      const wrapper = function (this: History, ...args: Parameters<History['pushState']>) {
        // The app's popstate listener may redirect before ours runs, and the path it came through counts too.
        checkPath(PathChange.Pop);
        const result = original.apply(this, args);
        checkPath(event);
        return result;
      };
      history[method] = wrapper;
      this.historyWraps[method] = { wrapper, own };
    } catch (e) {
      InnerLog.e(`the page does not let its ${method} be wrapped`, e);
    }
  }

  private unwrapHistory(method: HistoryMethod): void {
    const history: Partial<History> = window.history;
    const wrap = this.historyWraps[method];
    // Another library's wrapper calls ours, so then ours stays, and only calls through while nobody watches.
    if (!wrap || history[method] !== wrap.wrapper) return;
    try {
      if (wrap.own) history[method] = wrap.own;
      else delete history[method];
      this.historyWraps[method] = undefined;
    } catch (e) {
      InnerLog.e(`the page does not let its ${method} be restored`, e);
    }
  }

  // Not in TypeScript's DOM types, nor in Safari before 26.2 and Firefox before 147.
  private get navigation(): EventTarget | undefined {
    return (window as { navigation?: EventTarget }).navigation;
  }

  // Comes before popstate, which a followed hash link fires as well as back and forward do; only this tells them apart.
  private entryHandler = (e: Event): void => {
    const { navigationType } = e as Event & { navigationType: string | null };
    if (navigationType === 'push') this.checkPath(PathChange.Push);
    else if (navigationType === 'replace') this.checkPath(PathChange.Replace);
    else this.checkPath(PathChange.Pop);
  };

  private locationHandler = (): void => this.checkPath(PathChange.Pop);

  private checkPath(event: PathChange): void {
    if (!this.pathWatchers.length) return;
    try {
      const { pathname, hash } = window.location;
      // Without the search part, which may hold emails or tokens; only a hash that is a route belongs to the path.
      const path = pathname + (hash.startsWith('#/') ? hash.split('?')[0] : '');
      this.pathWatchers.forEach(watcher => {
        const from = watcher.path;
        if (path === from) return;
        watcher.path = path;
        watcher.callback(event, path, from);
      });
    } catch (e) {
      InnerLog.e('failed to report a path change', e);
    }
  }

  getCurrentState(): AppState {
    return document.visibilityState === 'visible' ? 'active' : 'background';
  }

  getOrientation(): string {
    if (typeof screen !== 'undefined' && screen.orientation) {
      return screen.orientation.type.includes('portrait') ? 'portrait' : 'landscape';
    }
    return window.innerHeight >= window.innerWidth ? 'portrait' : 'landscape';
  }

  destroy(): void {
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
    }
    if (this.beforeUnloadHandler) {
      window.removeEventListener('beforeunload', this.beforeUnloadHandler);
    }
    
    this.backgroundCallbacks = [];
    this.foregroundCallbacks = [];
    this.stateChangeCallbacks = [];
    if (this.pathWatchers.length) this.stopListeningToPath();
    this.pathWatchers = [];
  }
}

export const eventManager = new BrowserEventManager();
