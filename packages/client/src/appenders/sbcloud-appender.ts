import {
  InnerLog,
  Severity,
  SeverityUtil,
  Exception,
  eventEmitter,
  USER_CHANGE,
  CONNECTED,
  LogType,
  BaseEvent,
  Message
} from '@shipbook/core';
import type {
  BaseAppender,
  BaseLog,
  User,
  ConfigResponse,
  IStorage,
  IEventManager
} from '@shipbook/core';
import type { Login } from '../models';

enum DataType {
  Token = 'token',
  Login = 'login',
  User = 'user'
}

interface StorageData {
  type: string;
  data: unknown;
}

interface SessionData {
  token?: string;
  login?: Login;
  logs: BaseLog[];
  user?: User;
}

const SESSION_DATA = 'session_data';

/**
 * Dependencies required by SBCloudAppender
 */
export interface SBCloudAppenderDeps {
  storage: IStorage;
  eventManager: IEventManager;
  getToken: () => string | undefined;
  getLoginObj: () => Login | undefined;
  getUser: () => User | undefined;
  isPaused: () => boolean;
  isBlocked: () => boolean;
  isChosen: () => boolean;
  isLoggingIn: () => boolean;
  sendRequest: (url: string, body: object, method: string, keepalive?: boolean) => Promise<Response>;
}

export default class SBCloudAppender implements BaseAppender {
  name: string;
  private maxTime = 3;
  private flushSeverity = Severity.Verbose;
  private flushSize = 1000;
  private maxLogSize = 5000;

  private flushQueue: BaseLog[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private hasLog = false;
  private unsubscribeBackground?: () => void;

  private static _deps: SBCloudAppenderDeps;
  private deps: SBCloudAppenderDeps;

  static started = false;

  static setDeps(deps: SBCloudAppenderDeps): void {
    SBCloudAppender._deps = deps;
  }

  constructor(name: string, config?: ConfigResponse) {
    this.name = name;
    this.deps = SBCloudAppender._deps;
    this.update(config);

    // Subscribe to background events for flushing
    this.unsubscribeBackground = this.deps.eventManager.onBackground(async () => {
      InnerLog.d('Entered background');
      const sent = this.sendWaitingEvents();
      await this.send();
      await sent;
    });

    SBCloudAppender.started = true;

    this.changeUser = this.changeUser.bind(this);
    this.connected = this.connected.bind(this);
    eventEmitter.addListener(USER_CHANGE, this.changeUser);
    eventEmitter.addListener(CONNECTED, this.connected);
  }

  destructor(): void {
    InnerLog.d('destructor called');
    if (this.unsubscribeBackground) {
      this.unsubscribeBackground();
      this.unsubscribeBackground = undefined;
    }
    eventEmitter.removeListener(USER_CHANGE, this.changeUser);
    eventEmitter.removeListener(CONNECTED, this.connected);

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private changeUser(): void {
    InnerLog.i('user changed');
    const user = this.deps.getUser();
    InnerLog.i('user in changeUser', user);
    if (user && !this.deps.isPaused()) {
      this.saveToStorage(user);
      this.createTimer();
    }
  }

  private async connected(): Promise<void> {
    InnerLog.i('Connected!');
    if (!this.holdsEvents()) await this.saveWaitingEvents();
    this.send();
  }

  update(config?: ConfigResponse): void {
    if (!config) return;
    this.maxTime = (config.maxTime as number) ?? this.maxTime;
    this.flushSeverity = config.flushSeverity
      ? Severity[config.flushSeverity as keyof typeof Severity]
      : this.flushSeverity;
    this.flushSize = (config.flushSize as number) ?? this.flushSize;
  }

  async push(log: BaseLog): Promise<void> {
    if (this.deps.isPaused()) {
      this.flushQueue = [];
      return;
    }

    if (log.type === LogType.Message) {
      await this.pushMessage(log as Message);
    } else if (log.type === LogType.Exception) {
      await this.pushException(log as unknown as Exception);
    } else {
      await this.pushEvent(log as BaseEvent);
    }
  }

  private async pushMessage(log: Message): Promise<void> {
    const message = await log.getObj();
    this.flushQueue.push(message);

    if (SeverityUtil.value(this.flushSeverity) < SeverityUtil.value(message.severity)) {
      InnerLog.d('entered flush queue');
      if (this.flushQueue.length > this.flushSize) {
        this.flushQueue.shift();
      }
    } else {
      InnerLog.d('entered save');
      const flushQueue = [...this.flushQueue];
      this.flushQueue = [];
      await this.saveToStorage(flushQueue);
      this.createTimer();
    }
  }

  private async pushException(exception: Exception): Promise<void> {
    this.flushQueue.push(exception);
    const flushQueue = [...this.flushQueue];
    this.flushQueue = [];
    await this.saveToStorage(flushQueue);
  }

  private async pushEvent(event: BaseEvent): Promise<void> {
    this.flushQueue.push(event);
    // A hidden page may be gone before a save ends, so the upload that "hidden" starts gets this task to take the event from memory.
    if (this.deps.eventManager.getCurrentState?.() === 'background') await new Promise(resolve => setTimeout(resolve));
    if (this.holdsEvents()) {
      if (this.flushQueue.length > this.flushSize) {
        this.flushQueue.shift();
      }
      return;
    }

    await this.saveWaitingEvents();
    this.createTimer();
  }

  // Saved before the login answers, an event would be uploaded with the login and become a session of its own.
  private holdsEvents(): boolean {
    return this.deps.isLoggingIn() || (this.flushSeverity !== Severity.Verbose && !this.deps.isChosen());
  }

  // The logs in the flush queue keep waiting for one at the flush severity; only its events are saved.
  private async saveWaitingEvents(): Promise<void> {
    const events = this.flushQueue.filter(log => log.type !== LogType.Message);
    if (!events.length) return;
    this.flushQueue = this.flushQueue.filter(log => log.type === LogType.Message);
    await this.saveToStorage(events);
  }

  // The request leaves before the first await and outlives its page; storage could not be read or written in time.
  private async sendWaitingEvents(): Promise<void> {
    const token = this.deps.getToken();
    if (!token || this.deps.isBlocked() || this.holdsEvents()) return;
    const events = this.flushQueue.filter(log => log.type !== LogType.Message);
    if (!events.length) return;
    this.flushQueue = this.flushQueue.filter(log => log.type === LogType.Message);

    const taken = await this.deps.sendRequest('sessions/uploadSavedData', [{ token, logs: events }], 'POST', true)
      .then(resp => resp.ok, () => false);
    if (taken) return;
    // Not taken, or too large for the browser to keep alive: the next upload carries them.
    await this.saveToStorage(events);
    this.createTimer();
  }

  flush(): void {
    InnerLog.d('flushed logs');
    this.send();
  }

  private async send(): Promise<void> {
    InnerLog.d('entered send');

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    if (this.deps.isBlocked() || !this.deps.getToken()) return;

    try {
      // Before the read, so what is saved during it starts a batch of its own and keeps its session.
      this.hasLog = false;
      const storageData = await this.deps.storage.popAllArrayObj(SESSION_DATA) as StorageData[];
      const sessionsData = await this.loadSessionData(storageData);
      if (sessionsData.length === 0) return;

      const resp = await this.deps.sendRequest(
        'sessions/uploadSavedData',
        sessionsData,
        'POST'
      );

      if (resp.ok) {
        const text = await resp.text();
        InnerLog.i('got ok of upload ' + text);
      } else {
        const text = await resp.text();
        InnerLog.e('got not ok of upload ' + text);
        // A server that paused the SDK or is busy did not take the batch, so it stays on the device.
        if (this.deps.isBlocked()) await this.deps.storage.pushArrayObj(SESSION_DATA, storageData);
      }
    } catch (error) {
      InnerLog.e('Failed to send session data', error);
    }
  }

  private async loadSessionData(storageData: StorageData[]): Promise<SessionData[]> {
    const sessionsData: SessionData[] = [];
    let sessionData: SessionData | undefined = undefined;

    if (storageData.length === 0) return [];

    for (const data of storageData) {
      switch (data.type) {
        case DataType.Token:
          if (sessionData) sessionsData.push(sessionData);
          sessionData = { token: (data.data as { token: string }).token, logs: [] };
          break;

        case DataType.Login:
          if (sessionData) sessionsData.push(sessionData);
          sessionData = { login: data.data as Login, logs: [] };
          break;

        case DataType.User:
          if (sessionData) {
            sessionData.user = data.data as User;
          }
          InnerLog.i('the user data', sessionData?.user);
          break;

        case LogType.Exception: {
          const stored = data.data as Exception;
          const exception = new Exception(stored.name, stored.reason, stored.stack);
          // It happened when it was stored, not now that it is read back for the upload.
          exception.time = new Date(stored.time);
          exception.orderId = stored.orderId;
          sessionData?.logs.push(await exception.getObj());
          break;
        }

        default:
          sessionData?.logs.push(data.data as BaseLog);
          break;
      }
    }

    if (sessionData) sessionsData.push(sessionData);
    return sessionsData;
  }

  private async saveToStorage(data: BaseLog[] | User): Promise<void> {
    const size = await this.deps.storage.arraySize(SESSION_DATA);
    if (size > this.maxLogSize) {
      await this.deps.storage.popAllArrayObj(SESSION_DATA);
    }

    const storageData: StorageData[] = [];

    if (!this.hasLog) {
      this.hasLog = true;
      const token = this.deps.getToken();
      const loginObj = this.deps.getLoginObj();

      if (token) {
        storageData.push({
          type: DataType.Token,
          data: { token }
        });
      } else if (loginObj) {
        storageData.push({
          type: DataType.Login,
          data: loginObj
        });
      }
    }

    if (Array.isArray(data)) {
      const logs = data as BaseLog[];
      logs.forEach(log => {
        storageData.push({
          type: log.type,
          data: log
        });
      });
    } else {
      storageData.push({
        type: DataType.User,
        data
      });
    }

    await this.deps.storage.pushArrayObj(SESSION_DATA, storageData);
  }

  private createTimer(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.send();
      this.timer = undefined;
    }, this.maxTime * 1000);
  }
}
