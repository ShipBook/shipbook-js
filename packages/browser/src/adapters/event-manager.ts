import { v4 as uuidv4 } from 'uuid';
import {
  ActionEvent,
  RequestEvent,
  RequestEventPhase,
  RequestKind,
  RequestOutcome,
  ScreenEvent,
  InnerLog,
  connectionClient
} from '@shipbook/core';
import type { IEventManager, AppState, BaseEvent } from '@shipbook/core';

/**
 * What the browser SDK captures by itself, set with the `autoCapture` start option.
 * API calls have no option here: the app's switch in the Shipbook console decides.
 */
export interface AutoCapture {
  /** Route changes as screens (default true) */
  routes?: boolean;
  /** Clicks on links, buttons and form controls as actions (default true) */
  clicks?: boolean;
  /** Names the screen of a path; without it, id-like segments are collapsed. Return undefined to skip a route. */
  screenName?: (path: string) => string | undefined;
}

/**
 * Browser event manager adapter: tab visibility, and the capture of routes, clicks and API calls
 */
class BrowserEventManager implements IEventManager {
  private static readonly ID_SEGMENT = /^(\d+|[0-9a-f]{16,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
  // Roles a user acts on, without the ones whose text is what the user typed (textbox, searchbox, combobox).
  private static readonly CONTROLS = ['a', 'button', 'summary', 'input', 'select', 'textarea', '[data-shipbook]',
    ...['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'checkbox', 'radio', 'switch', 'treeitem']
      .map(role => `[role=${role}]`)].join(', ');
  private static readonly MAX_URL_LENGTH = 1024;
  private static readonly MAX_TITLE_LENGTH = 40;
  private static readonly MAX_CLICKS_PER_SECOND = 20;
  private static readonly REPEAT_MS = 500;

  autoCapture: AutoCapture = {};

  private backgroundCallbacks: Array<() => void> = [];
  private foregroundCallbacks: Array<() => void> = [];
  private stateChangeCallbacks: Array<(state: AppState) => void> = [];
  private eventCallbacks: Array<(event: BaseEvent) => void> = [];
  private stopCapture: Array<() => void> = [];
  private visibilityHandler?: () => void;
  private beforeUnloadHandler?: () => void;

  constructor() {
    this.setupListeners();
  }

  private setupListeners(): void {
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

  onEvent(callback: (event: BaseEvent) => void): () => void {
    this.eventCallbacks.push(callback);
    if (this.eventCallbacks.length === 1) {
      this.captureRequests();
      if (this.autoCapture.clicks !== false) this.captureClicks();
      if (this.autoCapture.routes !== false) this.captureRoutes();
    }
    return () => {
      const index = this.eventCallbacks.indexOf(callback);
      if (index > -1) {
        this.eventCallbacks.splice(index, 1);
      }
      if (this.eventCallbacks.length === 0) this.endCapture();
    };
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
    this.endCapture();

    this.backgroundCallbacks = [];
    this.foregroundCallbacks = [];
    this.stateChangeCallbacks = [];
    this.eventCallbacks = [];
  }

  private endCapture(): void {
    this.stopCapture.forEach(stop => stop());
    this.stopCapture = [];
  }

  private emit(event: BaseEvent): void {
    this.eventCallbacks.forEach(cb => cb(event));
  }

  // A hook runs inside the app's own navigation, click or request, which it must never fail.
  private guarded<T>(capture: () => T): T | undefined {
    try {
      return capture();
    } catch (error) {
      InnerLog.e('capture failed', error);
      return undefined;
    }
  }

  private captureRoutes(): void {
    const { screenName } = this.autoCapture;
    let path: string | undefined;
    // A screen is a new path: a change of only the query or the hash is the same screen.
    const changed = () => this.guarded(() => {
      if (location.pathname === path) return;
      path = location.pathname;
      const name = screenName ? screenName(path) : this.collapseIds(path);
      if (name) this.emit(new ScreenEvent(name));
    });

    const { pushState, replaceState } = history;
    history.pushState = function (...args) {
      pushState.apply(this, args);
      changed();
    };
    history.replaceState = function (...args) {
      replaceState.apply(this, args);
      changed();
    };
    window.addEventListener('popstate', changed);
    this.stopCapture.push(() => {
      history.pushState = pushState;
      history.replaceState = replaceState;
      window.removeEventListener('popstate', changed);
    });

    changed();
  }

  private captureClicks(): void {
    let last = '';
    let lastTime = 0;
    let recent: number[] = [];

    const clicked = (event: MouseEvent) => this.guarded(() => {
      // Only a control is recorded: the text of anything else on the page may be the user's own data.
      const control = event.target instanceof Element ? event.target.closest(BrowserEventManager.CONTROLS) : undefined;
      if (!control) return;

      const tag = control.tagName.toLowerCase();
      const role = control.getAttribute('role');
      const sender = tag + (control.id ? `#${control.id}` : '') + (role ? `[role=${role}]` : '');
      const title = this.controlTitle(control);
      const now = Date.now();
      const key = `${sender}|${title}`;
      recent = recent.filter(time => now - time < 1000);
      const repeated = key === last && now - lastTime < BrowserEventManager.REPEAT_MS;
      last = key;
      lastTime = now;
      if (repeated || recent.length >= BrowserEventManager.MAX_CLICKS_PER_SECOND) return;

      recent.push(now);
      this.emit(new ActionEvent('click', sender, title));
    });

    // In the capture phase, so a click whose propagation the app stops is still seen.
    document.addEventListener('click', clicked, true);
    this.stopCapture.push(() => document.removeEventListener('click', clicked, true));
  }

  // A name the app gave (data-shipbook), then the label; never what the user typed or chose.
  private controlTitle(control: Element): string | undefined {
    const formControl = control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement;
    const text = formControl ? control.labels?.[0]?.textContent : control.textContent;
    const title = control.getAttribute('data-shipbook') || control.getAttribute('aria-label') || text?.replace(/\s+/g, ' ').trim();
    return title ? title.slice(0, BrowserEventManager.MAX_TITLE_LENGTH) : undefined;
  }

  private captureRequests(): void {
    const originalFetch = window.fetch;
    window.fetch = (input, init) => {
      const end = this.guarded(() => {
        const method = init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET');
        const url = typeof input === 'string' ? input : 'href' in input ? input.href : input.url;
        return this.startRequest(method, url);
      });
      const response = originalFetch(input, init);
      // A response with no status (no-cors) arrived all the same; only a rejection has no answer.
      if (end) response.then(resp => end(resp.status), () => end());
      return response;
    };
    this.stopCapture.push(() => { window.fetch = originalFetch; });

    const { open, send } = XMLHttpRequest.prototype;
    const opened = new WeakMap<XMLHttpRequest, [string, string]>();
    const startRequest = (method: string, url: string) => this.guarded(() => this.startRequest(method, url));
    // The rest arguments keep their count: an explicit undefined for `async` would make the request synchronous.
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: [string, string | URL, boolean?, (string | null)?, (string | null)?]) {
      opened.set(this, [args[0], String(args[1])]);
      return open.apply(this, args as Parameters<typeof open>);
    };
    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body) {
      const request = opened.get(this);
      const end = request && startRequest(...request);
      // Once: the same object can be opened and sent again, and its earlier requests are done.
      if (end) this.addEventListener('loadend', () => end(this.status || undefined), { once: true });
      return send.call(this, body);
    };
    this.stopCapture.push(() => {
      XMLHttpRequest.prototype.open = open;
      XMLHttpRequest.prototype.send = send;
    });
  }

  // Writes the request's start and returns what writes its end; nothing for the SDK's own calls to Shipbook.
  private startRequest(method: string, rawUrl: string): ((status?: number) => void) | undefined {
    const url = new URL(rawUrl, location.href);
    if (!url.protocol.startsWith('http') || url.href.startsWith(connectionClient.BASE_URL)) return undefined;

    // Only the origin and the path, with ids collapsed: the query, the fragment and credentials never leave the page.
    const route = ((url.origin === location.origin ? '' : url.origin) + this.collapseIds(url.pathname))
      .slice(0, BrowserEventManager.MAX_URL_LENGTH);
    const start = new RequestEvent(RequestEventPhase.Start, RequestKind.Http, method.toUpperCase(), route);
    start.requestId = uuidv4();
    start.requestTime = start.time;
    this.emit(start);

    return (status) => this.guarded(() => {
      // For the caller a 4xx failed too, and so did a call that got no answer.
      const outcome = status === undefined || status >= 400 ? RequestOutcome.Error : RequestOutcome.Ok;
      const end = new RequestEvent(RequestEventPhase.End, RequestKind.Http, start.method, route, undefined, undefined, undefined, undefined, undefined,
        start.time, start.orderId, status || undefined, outcome, Date.now() - start.time.getTime());
      end.requestId = start.requestId;
      end.requestTime = start.time;
      this.emit(end);
    });
  }

  private collapseIds(path: string): string {
    return path.split('/').map(segment => BrowserEventManager.ID_SEGMENT.test(segment) ? '{id}' : segment).join('/');
  }
}

export const eventManager = new BrowserEventManager();
