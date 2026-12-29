import {
  CONNECTED,
  USER_CHANGE,
  eventEmitter,
  InnerLog,
  logManager,
  connectionClient,
  HttpMethod,
  appenderFactory,
  Exception,
  BaseLog,
  AppEvent,
  PathEvent,
  PathChange,
  LogType,
  CORE_VERSION,
  SESSION_LINK_HEADER,
  APP_ID_HEADER,
  SDK_HEADER,
  PAUSE_HEADER
} from '@shipbook/core';
import type {
  User,
  BaseEvent,
  ConfigResponse,
  IStorage,
  ITabStorage,
  IPlatform,
  IEventManager,
  IExceptionHandler
} from '@shipbook/core';
import { Login } from './models';
import type { LoginOptions, LoginResponse, RefreshTokenResponse } from './models';
import { SBCloudAppender, TOKEN_REQUEST_ENDED } from './appenders';
import { CLIENT_VERSION } from './generated';

const defaultConfig: ConfigResponse = {
  appenders: [
    {
      type: 'ConsoleAppender',
      name: 'console',
      config: { pattern: '$message' }
    },
    {
      type: 'SBCloudAppender',
      name: 'cloud',
      config: {
        maxTime: 5,
        flushSeverity: 'Warning'
      }
    }
  ],
  loggers: [
    {
      name: '',
      severity: 'Verbose',
      appenderRef: 'console'
    },
    {
      name: '',
      severity: 'Verbose',
      appenderRef: 'cloud'
    }
  ]
};

const PAUSE_KEY = 'pause';
const MAX_PAUSE_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_BACK_OFF_SECONDS = 5 * 60;
const MAX_BACK_OFF_SECONDS = 60 * 60;
const MAX_WAITING_EVENTS = 100;

interface Pause {
  appId: string;
  sdkVersion: string;
  until: number;
}

// What a page load needs to go on with the session of the page before it.
interface TabSession {
  appId: string;
  appKey: string;
  appVersion?: string;
  appBuild?: string;
  sdkVersion: string;
  token: string;
  sessionLink?: string;
  sessionUrl: string;
  config: ConfigResponse;
  orderId: number;
  events: number;
  path?: string;
}

class SessionManager {
  token?: string;
  sessionLink?: string;
  private _loginObj?: Login;
  user?: User;
  appId?: string;
  appKey?: string;

  private isInLoginRequest = false;
  private isRefreshing = false;
  private configured = false;
  private sdkVersion!: string;
  private pause?: Pause;
  private backOffUntil = 0;
  private loginDue = false;

  private config = defaultConfig;
  // False from a start with no saved config that names events, until the login brings one: events wait for it.
  private eventsDecided = true;
  private waitingEvents: BaseEvent[] = [];
  private sessionEvents = 0;
  private path?: string;

  private tabSession?: TabSession;
  // True while the session is one an earlier page logged in, whose token this page has not proved.
  private continued = false;
  private pathOfPageBefore?: string;
  private tabUnsubscribes: (() => void)[] = [];

  // Platform adapters
  private storage!: IStorage;
  private tabStorage?: ITabStorage;
  private platform!: IPlatform;
  private eventManager!: IEventManager;
  private exceptionHandler!: IExceptionHandler;

  get loginObj(): Login | undefined {
    if (this._loginObj) {
      this._loginObj.user = this.user;
    }
    return this._loginObj;
  }

  set loginObj(loginObj: Login | undefined) {
    this._loginObj = loginObj;
  }

  /**
   * Initialize the session manager with platform adapters and register SBCloudAppender.
   */
  init(options: {
    storage: IStorage;
    tabStorage?: ITabStorage;
    platform: IPlatform;
    eventManager: IEventManager;
    exceptionHandler: IExceptionHandler;
    platformVersion?: string;
  }): void {
    this.storage = options.storage;
    this.tabStorage = options.tabStorage;
    this.platform = options.platform;
    this.eventManager = options.eventManager;
    this.exceptionHandler = options.exceptionHandler;

    // Build concatenated SDK version string: "core:1.0.5/client:1.0.0/browser:1.0.4"
    const parts = [`core:${CORE_VERSION}`, `client:${CLIENT_VERSION}`];
    if (options.platformVersion) parts.push(`${this.platform.platformName}:${options.platformVersion}`);
    this.sdkVersion = parts.join('/');
    // Start over, as a restart would.
    this.pause = undefined;
    this.backOffUntil = 0;
    this.loginDue = false;
    this.config = defaultConfig;
    this.eventsDecided = true;
    this.waitingEvents = [];
    this.tabSession = undefined;
    this.continued = false;
    this.tabUnsubscribes.forEach(unsubscribe => unsubscribe());
    this.tabUnsubscribes = this.tabStorage ? [
      this.eventManager.onBackground(() => this.saveTabSession()),
      this.eventManager.onForeground(() => this.takeUpTabSession())
    ] : [];

    const sdkHeader = `${this.platform.platformName}/${options.platformVersion ?? CLIENT_VERSION}`;
    connectionClient.setDeps({
      getToken: () => this.token,
      refreshToken: () => this.refreshToken(),
      controlPlane: {
        getHeaders: () => {
          const headers: Record<string, string> = { [SDK_HEADER]: sdkHeader };
          if (this.appId) headers[APP_ID_HEADER] = this.appId;
          return headers;
        },
        isBlocked: () => this.isBlocked(),
        onResponse: (resp, requestHeaders) => this.readSignals(resp, requestHeaders)
      }
    });

    // Set deps and register class so the factory can create it during config()
    SBCloudAppender.setDeps({
      storage: this.storage,
      eventManager: this.eventManager,
      getToken: () => this.token,
      getTabToken: () => this.tabSession?.token,
      getLoginObj: () => this.loginObj,
      getUser: () => this.user,
      isPaused: () => this.dropsLogs(),
      isBlocked: () => this.isBlocked(),
      awaitsToken: () => this.isInLoginRequest || this.isRefreshing,
      isEventClosed: type => this.isEventClosed(type),
      countEvent: limit => {
        if (this.sessionEvents >= limit) return false;
        this.sessionEvents++;
        return true;
      },
      onStore: () => this.saveTabSession(),
      sendRequest: async (url, body, method, keepalive) => {
        const { token } = this;
        const resp = await connectionClient.request(url, body, method as HttpMethod, keepalive);
        const isRefused = resp.status === 401 && !this.isRefreshing && (!this.token || this.token === token);
        // The renewal did not help either. A page load always logged in, so a token kept from an earlier one ends here.
        if (this.continued && isRefused) this.innerLogin();
        return resp;
      }
    });
    appenderFactory.register('SBCloudAppender', SBCloudAppender);

    this.configured = true;
  }

  async login(
    appId: string,
    appKey: string,
    options?: LoginOptions
  ): Promise<string | undefined> {
    if (!this.configured) {
      throw new Error('SessionManager not configured. Call configure() first.');
    }

    this.appId = appId;
    this.appKey = appKey;
    // The login below runs it; left due, the first path row would start one of its own.
    this.loginDue = false;
    this.eventsDecided = false;
    this.waitingEvents = [];
    const loginObj = new Login(appId, appKey, this.platform, this.storage, this.sdkVersion, options);
    this.loginObj = loginObj;
    const tabSession = this.readTabSession();
    // Before anything is awaited, so what the app captures meanwhile is numbered after the page before.
    if (tabSession) BaseLog.continueFrom(tabSession.orderId);
    else this.dropTabSession();
    // The saved config, read below, decides whether to watch: until then the page's history is not touched.
    this.removePathChange();

    let pause: Pause | undefined;
    try {
      pause = await this.storage.getObj<Pause>(PAUSE_KEY);
    } catch (e) {
      InnerLog.w('stored pause is corrupt, deleting it', e);
      await this.storage.removeItem(PAUSE_KEY);
    }
    const now = Date.now();
    // A record further ahead than the longest pause was saved while the device clock was wrong.
    const paused = pause?.appId === appId && pause.sdkVersion === this.sdkVersion
      && pause.until > now && pause.until <= now + MAX_PAUSE_SECONDS * 1000;
    this.pause = paused ? pause : undefined;
    if (this.pause) {
      InnerLog.w(`paused until ${new Date(this.pause.until).toISOString()} (from an earlier run); nothing will be sent`);
    }
    if (pause && !paused) await this.storage.removeItem(PAUSE_KEY);

    if (tabSession && !this.isBlocked()) {
      // The device id, which is otherwise read for the login request.
      await loginObj.getObj();
      // Unless a logout or a start with another app came meanwhile.
      if (this._loginObj === loginObj) {
        this.continueTabSession(tabSession);
        // Registered before the start, a user goes with the login request, and there is none.
        if (this.user) eventEmitter.emit(USER_CHANGE);
        eventEmitter.emit(CONNECTED);
        return tabSession.sessionUrl;
      }
    }

    let config: ConfigResponse | undefined;
    try {
      config = await this.storage.getObj<ConfigResponse>('config');
    } catch (e) {
      // A corrupt cached config must never block login, otherwise the SDK stays silent until app data is cleared.
      InnerLog.w('cached config is corrupt, deleting it and falling back to the default config', e);
      await this.storage.removeItem('config');
    }
    this.eventsDecided = !!config?.events;
    this.readConfig(config ?? defaultConfig);

    return this.innerLogin();
  }

  async innerLogin(): Promise<string | undefined> {
    if (this.isInLoginRequest || !this.loginObj) return;
    if (this.isBlocked()) {
      this.loginDue = true;
      return;
    }

    this.isInLoginRequest = true;
    this.loginDue = false;
    this.token = undefined;
    this.sessionLink = undefined;
    this.sessionEvents = 0;
    this.dropTabSession();

    try {
      const loginObj = await this.loginObj.getObj();
      const resp = await connectionClient.request('auth/loginSdk', loginObj, HttpMethod.POST);

      if (resp.ok) {
        const json = await resp.json() as LoginResponse;
        InnerLog.i('Succeeded! : ' + JSON.stringify(json));
        this.token = json.token;
        this.sessionLink = json.sessionLink;
        // Not before the token is set: a row saved in between would be stored with the login.
        this.isInLoginRequest = false;

        this.startTabSession(json);
        this.takeConfig(json.config);
        eventEmitter.emit(CONNECTED);

        return json.sessionUrl;
      }
      else if (resp.status >= 400 && resp.status < 500 && !this.isBlocked()) {
        // 4xx on loginSdk = integration error (bad appId/appKey, app deleted). Retrying won't help — caller must fix the integration.
        const text = await resp.text();
        InnerLog.e(`loginSdk rejected with ${resp.status} — check appId/appKey. Will not retry. body: ${text}`);
        return;
      }
      else {
        InnerLog.e("didn't succeed to log");
        const text = await resp.text();
        if (text) {
          InnerLog.e('the info that was received: ' + text);
        }
        return;
      }
    } catch (e) {
      InnerLog.e('there was an error with the request', e);
      return;
    } finally {
      this.isInLoginRequest = false;
      eventEmitter.emit(TOKEN_REQUEST_ENDED);
    }
  }

  private isPaused(): boolean {
    return !!this.pause && Date.now() < this.pause.until;
  }

  private isBlocked(): boolean {
    return this.isPaused() || Date.now() < this.backOffUntil;
  }

  // The first log or user change after a pause or a back-off ends runs the login that is due: nothing else retries one.
  private dropsLogs(): boolean {
    if (this.isPaused()) return true;
    if (this.loginDue) this.innerLogin();
    return false;
  }

  private readSignals(resp: Response, requestHeaders: Headers): void {
    if (resp.status < 400) return;

    const pauseSeconds = this.headerSeconds(resp, PAUSE_HEADER);
    if (pauseSeconds) {
      // The answer is for the app that sent the request; a start() with another appId may have replaced it since.
      if ((requestHeaders.get(APP_ID_HEADER) ?? undefined) !== this.appId) return;
      this.pause = {
        appId: this.appId!,
        sdkVersion: this.sdkVersion,
        until: Date.now() + Math.min(pauseSeconds, MAX_PAUSE_SECONDS) * 1000
      };
      this.token = undefined;
      this.sessionLink = undefined;
      this.dropTabSession();
      this.loginDue = true;
      this.storage.setObj(PAUSE_KEY, this.pause);
      InnerLog.w(`paused until ${new Date(this.pause.until).toISOString()}: the server answered ${resp.status} with ${PAUSE_HEADER} ${pauseSeconds}`);
      return;
    }
    if (resp.status !== 429 && resp.status !== 503) return;

    const retryAfter = this.headerSeconds(resp, 'Retry-After');
    const seconds = retryAfter ? Math.min(retryAfter, MAX_BACK_OFF_SECONDS) : DEFAULT_BACK_OFF_SECONDS;
    this.backOffUntil = Date.now() + seconds * 1000;
    if (!this.token) this.loginDue = true;
    InnerLog.w(`backing off until ${new Date(this.backOffUntil).toISOString()}: the server answered ${resp.status}`);
  }

  private headerSeconds(resp: Response, name: string): number {
    const value = resp.headers.get(name) ?? '';
    return /^\d+$/.test(value) ? Number(value) : 0;
  }

  // Undefined from a Custom app that saved no configuration: logs keep the config they have, and events are closed.
  private takeConfig(config?: ConfigResponse): void {
    this.eventsDecided = true;
    this.readConfig(config ?? { ...this.config, events: undefined });
    if (config) this.storage.setObj('config', config);
    this.saveTabSession();
  }

  private startTabSession({ token, sessionLink, sessionUrl }: LoginResponse): void {
    if (!this.tabStorage) return;
    const { appId, appKey, appVersion, appBuild, sdkVersion } = this._loginObj!;
    this.tabSession = {
      appId, appKey, appVersion, appBuild, sdkVersion, token, sessionLink, sessionUrl,
      config: this.config, orderId: BaseLog.count, events: this.sessionEvents
    };
  }

  // Called with every row that is stored, so the next page never repeats an order id, also after a crash.
  private saveTabSession(): void {
    if (!this.tabSession) return;
    this.tabSession = {
      ...this.tabSession,
      config: this.config,
      orderId: BaseLog.count,
      events: this.sessionEvents,
      path: this.path
    };
    this.tabStorage!.set(this.tabSession);
  }

  private dropTabSession(): void {
    this.tabSession = undefined;
    this.continued = false;
    this.tabStorage?.remove();
  }

  // Undefined for another app, and for another version of the app or the SDK: a session on the server has one.
  private readTabSession(): TabSession | undefined {
    const session = this.tabStorage?.get<TabSession>();
    const login = this._loginObj!;
    if (!session || session.appId !== login.appId || session.appKey !== login.appKey || session.sdkVersion !== login.sdkVersion
      || session.appVersion !== login.appVersion || session.appBuild !== login.appBuild) return undefined;
    // With Off nothing is sent, so no renewal would ever bring another config: each page load asks for one, as before.
    return session.config.appenders.some(({ type }) => type === 'SBCloudAppender') ? session : undefined;
  }

  private continueTabSession(session: TabSession): void {
    this.tabSession = session;
    this.continued = true;
    this.token = session.token;
    this.sessionLink = session.sessionLink;
    this.sessionEvents = session.events;
    BaseLog.continueFrom(session.orderId);
    this.eventsDecided = true;
    this.pathOfPageBefore = session.path;
    this.readConfig(session.config);
    this.pathOfPageBefore = undefined;
  }

  // Back and forward can bring a page back as it was left, while the pages after it went on with the session.
  private takeUpTabSession(): void {
    if (!this.tabSession) return;
    const session = this.readTabSession();
    if (!session || (session.orderId <= BaseLog.count && session.token === this.tabSession.token)) return;
    const { path } = this;
    this.continueTabSession(session);
    if (this.pathUnsubscribe && path && session.path && path !== session.path) {
      this.captureEvent(new PathEvent(PathChange.Pop, path, session.path));
    }
  }

  private readConfig(config: ConfigResponse): void {
    this.config = config;
    if (!config.exceptionReportDisabled) {
      this.startExceptionHandler();
    }
    if (this.isEventClosed(LogType.AppEvent)) {
      this.removeAppState();
    } else {
      this.enableAppState();
    }
    logManager.config(config);

    // A path row left waiting would be there twice once a later config opens the type and writes the first one again.
    this.waitingEvents = this.waitingEvents.filter(event => !this.isEventClosed(event.type));
    if (this.isEventClosed(LogType.PathEvent)) {
      this.removePathChange();
    } else {
      this.enablePathChange();
    }

    if (!this.eventsDecided) return;
    const events = this.waitingEvents;
    this.waitingEvents = [];
    events.forEach(event => this.captureEvent(event));
  }

  private isEventClosed(type: string): boolean {
    const { events, eventLoggingDisabled } = this.config;
    // The ones the SDK captures by itself.
    if ((type === LogType.AppEvent || type === LogType.PathEvent) && eventLoggingDisabled) return true;
    if (!this.eventsDecided) return false;
    return events?.[type] !== true;
  }

  captureEvent(event: BaseEvent): void {
    if (this.dropsLogs() || this.isEventClosed(event.type)) return;
    if (!this.eventsDecided) {
      this.waitingEvents.push(event);
      if (this.waitingEvents.length > MAX_WAITING_EVENTS) this.waitingEvents.shift();
      return;
    }
    logManager.push(event);
  }

  private startExceptionHandler(): void {
    this.exceptionHandler.start((name, message, stack, isFatal) => {
      InnerLog.i(`exception error isFatal("${isFatal}") name(${name}) message("${message}"), \nstack - ${stack}`);
      const exception = new Exception(name, message, stack ?? '');
      logManager.push(exception);
    });
  }

  private appStateUnsubscribe?: () => void;

  private enableAppState(): void {
    if (this.appStateUnsubscribe) return;

    this.appStateUnsubscribe = this.eventManager.onStateChange?.((state) => {
      if (state === 'active') this.takeUpTabSession();
      const orientation = this.eventManager.getOrientation?.() ?? 'unknown';
      this.captureEvent(new AppEvent('change', state, orientation));
    });
  }

  private removeAppState(): void {
    if (this.appStateUnsubscribe) {
      this.appStateUnsubscribe();
      this.appStateUnsubscribe = undefined;
    }
  }

  private pathUnsubscribe?: () => void;

  private enablePathChange(): void {
    if (this.pathUnsubscribe) return;

    this.pathUnsubscribe = this.eventManager.onPathChange?.((event, path, from) => {
      this.path = path;
      this.captureEvent(new PathEvent(event, path, from ?? this.pathOfPageBefore));
      this.saveTabSession();
    });
  }

  private removePathChange(): void {
    this.pathUnsubscribe?.();
    this.pathUnsubscribe = undefined;
    this.path = undefined;
  }

  logout(): void {
    this.token = undefined;
    this.user = undefined;
    this.dropTabSession();
    if (this.appId && this.appKey) {
      this.loginObj = new Login(this.appId, this.appKey, this.platform, this.storage, this.sdkVersion);
    }
    // While a login is out, or its config still awaited, the session it brings has its first path row already.
    const hasPath = this.isInLoginRequest || !this.eventsDecided;
    this.innerLogin();
    if (hasPath || this.isEventClosed(LogType.PathEvent)) return;
    // A session's first path row is where the browser is when it starts.
    this.removePathChange();
    this.enablePathChange();
  }

  registerUser(
    userId: string,
    userName?: string,
    fullName?: string,
    email?: string,
    phoneNumber?: string,
    additionalInfo?: object
  ): void {
    this.user = {
      userId,
      userName,
      fullName,
      email,
      phoneNumber,
      additionalInfo
    };
    if (this._loginObj) {
      eventEmitter.emit(USER_CHANGE);
    }
  }

  async refreshToken(): Promise<boolean> {
    const loginObj = this.loginObj!;
    const refresh = {
      token: this.token,
      appKey: loginObj.appKey
    };
    this.token = undefined;
    this.isRefreshing = true;

    try {
      const resp = await connectionClient.request('auth/refreshSdkToken', refresh, HttpMethod.POST);
      if (resp.ok) {
        const json = await resp.json() as RefreshTokenResponse;
        this.token = json.token;
        // After a logout or a start with another app the answer is about a session that is over.
        if (this.loginObj === loginObj) {
          if (this.tabSession) this.tabSession.token = json.token;
          this.takeConfig(json.config);
        }
        return true;
      } else {
        InnerLog.e('Failed to refresh token: HTTP error', resp.status);
        return false;
      }
    } catch (error) {
      InnerLog.e('Failed to refresh token: network error', error);
      return false;
    } finally {
      this.isRefreshing = false;
      eventEmitter.emit(TOKEN_REQUEST_ENDED);
    }
  }

  getUUID(): string | undefined {
    return this.loginObj?.udid;
  }

  // Empty until login completes and on silenced devices, so callers can always spread it.
  getSessionHeaders(): Record<string, string> {
    if (!this.sessionLink) return {};
    return { [SESSION_LINK_HEADER]: this.sessionLink };
  }
}

export default new SessionManager();
