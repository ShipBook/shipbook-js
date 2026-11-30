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
  AppEvent,
  CORE_VERSION,
  SESSION_LINK_HEADER,
  APP_ID_HEADER,
  SDK_HEADER,
  PAUSE_HEADER,
  EVENT_KIND,
  EventState
} from '@shipbook/core';
import type {
  User,
  ConfigResponse,
  BaseEvent,
  IStorage,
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

interface Pause {
  appId: string;
  sdkVersion: string;
  until: number;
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
  private eventsUnsubscribe?: () => void;

  // Platform adapters
  private storage!: IStorage;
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
    platform: IPlatform;
    eventManager: IEventManager;
    exceptionHandler: IExceptionHandler;
    platformVersion?: string;
  }): void {
    this.storage = options.storage;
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
    this.eventsUnsubscribe?.();
    this.eventsUnsubscribe = undefined;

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
      getLoginObj: () => this.loginObj,
      getUser: () => this.user,
      isPaused: () => this.dropsLogs(),
      isBlocked: () => this.isBlocked(),
      isChosen: () => !!this.config.monitoring?.chosen,
      awaitsToken: () => this.isInLoginRequest || this.isRefreshing,
      sendRequest: (url, body, method, keepalive) =>
        connectionClient.request(url, body, method as HttpMethod, keepalive)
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
    this.loginObj = new Login(appId, appKey, this.platform, this.storage, this.sdkVersion, options);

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

    let config: ConfigResponse | undefined;
    try {
      config = await this.storage.getObj<ConfigResponse>('config');
    } catch (e) {
      // A corrupt cached config must never block login, otherwise the SDK stays silent until app data is cleared.
      InnerLog.w('cached config is corrupt, deleting it and falling back to the default config', e);
      await this.storage.removeItem('config');
    }
    this.readConfig(config ?? defaultConfig);

    const sessionUrl = this.innerLogin();
    // Once the login request is out, so the first events wait for its token.
    this.subscribeEvents();
    return sessionUrl;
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

        // Set config information
        this.readConfig(json.config);
        eventEmitter.emit(CONNECTED);

        this.storage.setObj('config', json.config);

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

  private readConfig(config: ConfigResponse): void {
    this.config = config;
    if (!config.exceptionReportDisabled) {
      this.startExceptionHandler();
    }
    logManager.config(config);
  }

  private startExceptionHandler(): void {
    this.exceptionHandler.start((name, message, stack, isFatal) => {
      InnerLog.i(`exception error isFatal("${isFatal}") name(${name}) message("${message}"), \nstack - ${stack}`);
      const exception = new Exception(name, message, stack ?? '');
      logManager.push(exception);
    });
  }

  // Subscribed once; pushEvent decides per event, so a new answer applies at once.
  private subscribeEvents(): void {
    if (this.eventsUnsubscribe) return;

    const unsubscribeState = this.eventManager.onStateChange?.((state) => {
      const orientation = this.eventManager.getOrientation?.() ?? 'unknown';
      this.pushEvent(new AppEvent('change', state, orientation));
    });
    const unsubscribeEvent = this.eventManager.onEvent?.(event => this.pushEvent(event));
    this.eventsUnsubscribe = () => {
      unsubscribeState?.();
      unsubscribeEvent?.();
    };
  }

  // Every event of a client SDK passes here: the app's switches and the monitoring sample decide whether it is captured.
  pushEvent(event: BaseEvent, automatic = true): void {
    const { events, monitoring, eventLoggingDisabled } = this.config;
    // A config from before the switches has one flag, and it stops automatic capture only.
    const captured = monitoring?.chosen
      || (events ? events[EVENT_KIND[event.type]!] === EventState.On : !automatic || !eventLoggingDisabled);
    if (captured) logManager.push(event);
  }

  logout(): void {
    this.token = undefined;
    this.user = undefined;
    if (this.appId && this.appKey) {
      this.loginObj = new Login(this.appId, this.appKey, this.platform, this.storage, this.sdkVersion);
    }
    this.innerLogin();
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
    const refresh = {
      token: this.token,
      appKey: this.loginObj!.appKey
    };
    this.token = undefined;
    this.isRefreshing = true;

    try {
      const resp = await connectionClient.request('auth/refreshSdkToken', refresh, HttpMethod.POST);
      if (resp.ok) {
        const json = await resp.json() as RefreshTokenResponse;
        this.token = json.token;
        if (json.config) {
          this.readConfig(json.config);
          this.storage.setObj('config', json.config);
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
