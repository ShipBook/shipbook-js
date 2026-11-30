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
// Emitted when a login or a token refresh ends, with a token or without one.
export const TOKEN_REQUEST_ENDED = 'io.shipbook.ShipBookSDK.tokenRequestEnded';
// A browser refuses a keepalive request once the bodies still out pass 64 KiB.
const KEEPALIVE_MAX_BYTES = 60 * 1024;
// After a failed upload the timer's wait doubles from maxTime up to this, as in the Node SDK.
const FAILURE_MAX_SECONDS = 300;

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
  awaitsToken: () => boolean;
  sendRequest: (url: string, body: string, method: string, keepalive: boolean) => Promise<Response>;
}

export default class SBCloudAppender implements BaseAppender {
  name: string;
  private maxTime = 3;
  private flushSeverity = Severity.Verbose;
  private flushSize = 1000;
  private maxLogSize = 5000;

  private flushQueue: BaseLog[] = [];
  // Saved before its token arrives, a row would be uploaded with the login and become a session of its own.
  private waitingForToken: StorageData[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private hasLog = false;
  private failures = 0;
  private keepaliveBytesOut = 0;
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
      // The page may be gone before the token comes, so what waits for it is saved as it is.
      await this.saveWaitingForToken();
      await this.send(true);
    });

    SBCloudAppender.started = true;

    this.changeUser = this.changeUser.bind(this);
    this.connected = this.connected.bind(this);
    this.saveWaitingForToken = this.saveWaitingForToken.bind(this);
    eventEmitter.addListener(USER_CHANGE, this.changeUser);
    eventEmitter.addListener(CONNECTED, this.connected);
    eventEmitter.addListener(TOKEN_REQUEST_ENDED, this.saveWaitingForToken);
  }

  destructor(): void {
    InnerLog.d('destructor called');
    if (this.unsubscribeBackground) {
      this.unsubscribeBackground();
      this.unsubscribeBackground = undefined;
    }
    eventEmitter.removeListener(USER_CHANGE, this.changeUser);
    eventEmitter.removeListener(CONNECTED, this.connected);
    eventEmitter.removeListener(TOKEN_REQUEST_ENDED, this.saveWaitingForToken);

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
    await this.saveWaitingForToken();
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
    if (this.holdsEvents()) {
      if (this.flushQueue.length > this.flushSize) {
        this.flushQueue.shift();
      }
      return;
    }

    await this.saveWaitingEvents();
    this.createTimer();
  }

  // Where logs are held back an event waits with them, unless the device is chosen for monitoring.
  private holdsEvents(): boolean {
    return this.flushSeverity !== Severity.Verbose && !this.deps.isChosen();
  }

  // The logs in the flush queue keep waiting for one at the flush severity; only its events are saved.
  private async saveWaitingEvents(): Promise<void> {
    const events = this.flushQueue.filter(log => log.type !== LogType.Message);
    if (!events.length) return;
    this.flushQueue = this.flushQueue.filter(log => log.type === LogType.Message);
    await this.saveToStorage(events);
  }

  flush(): void {
    InnerLog.d('flushed logs');
    this.send();
  }

  private async send(leaving = false): Promise<void> {
    InnerLog.d('entered send');
    // A leaving page sends only what outlives it, and the retry of a failed upload does not.
    if (leaving && this.failures) return;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    if (!this.deps.getToken()) return;
    if (this.deps.isBlocked()) {
      // What a failed upload left in storage is tried again once the server takes requests.
      if (this.failures) this.createTimer();
      return;
    }

    try {
      // Before the read, so what is saved during it starts a batch of its own and keeps its session.
      this.hasLog = false;
      let rows = await this.deps.storage.popAllArrayObj(SESSION_DATA) as StorageData[];

      if (leaving) {
        // Its upload has to fit a keepalive request: the newest rows go, the older ones wait in storage.
        const isMarker = (row: StorageData) => row.type === DataType.Token || row.type === DataType.Login;
        let cut = rows.length;
        let estimate = this.keepaliveBytesOut;
        while (cut > 0) {
          const row = rows[cut - 1];
          // An exception is sent with its stack parsed, which the stored row does not hold yet.
          estimate += this.byteLength(JSON.stringify(row)) * (row.type === LogType.Exception ? 4 : 1);
          if (estimate > KEEPALIVE_MAX_BYTES) break;
          cut--;
        }
        const marker = rows.slice(0, cut).reverse().find(isMarker);
        // A login makes a session each time it is uploaded, so its rows are never split.
        if (marker?.type === DataType.Login) {
          while (cut < rows.length && !isMarker(rows[cut])) cut++;
        }
        if (cut > 0) {
          await this.putBack(rows.slice(0, cut));
          const newest = rows.slice(cut);
          rows = marker?.type === DataType.Token && newest.length && !isMarker(newest[0]) ? [marker, ...newest] : newest;
        }
      }

      const sessionsData = await this.loadSessionData(rows);
      if (sessionsData.length === 0) return;

      const body = JSON.stringify(sessionsData);
      const bytes = this.byteLength(body);
      // Not after a failure, in case it was the browser that refused the request.
      const keepalive = !this.failures && this.keepaliveBytesOut + bytes <= KEEPALIVE_MAX_BYTES;
      if (leaving && !keepalive) {
        await this.putBack(rows);
        return;
      }

      let resp: Response | undefined;
      if (keepalive) this.keepaliveBytesOut += bytes;
      try {
        resp = await this.deps.sendRequest('sessions/uploadSavedData', body, 'POST', keepalive);
      } catch (error) {
        InnerLog.e('Failed to send session data', error);
      } finally {
        if (keepalive) this.keepaliveBytesOut -= bytes;
      }

      if (resp?.ok) {
        this.failures = 0;
        InnerLog.i('got ok of upload ' + await resp.text());
        return;
      }
      if (resp) InnerLog.e('got not ok of upload ' + await resp.text());
      // Any other refusal would be the same the next time, so the batch is dropped, as before.
      if (resp && resp.status < 500 && resp.status !== 429 && !this.deps.isBlocked() && this.deps.getToken()) return;

      // No answer, a busy or failing server, a pause or a lost token: the batch was not taken, so it stays on the device.
      this.failures++;
      await this.putBack(rows);
    } catch (error) {
      InnerLog.e('Failed to send session data', error);
    }
  }

  // Rows go back behind what was saved since, so the next row saved starts a batch of its own.
  private async putBack(rows: StorageData[]): Promise<void> {
    this.hasLog = false;
    await this.deps.storage.pushArrayObj(SESSION_DATA, rows);
    this.createTimer();
  }

  // UTF-8 bytes, the unit of the keepalive limit; a character outside the basic plane is counted high.
  private byteLength(text: string): number {
    let bytes = text.length;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code > 0x7f) bytes += code > 0x7ff ? 2 : 1;
    }
    return bytes;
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
    const rows: StorageData[] = Array.isArray(data)
      ? data.map(log => ({ type: log.type, data: log }))
      : [{ type: DataType.User, data }];

    if (this.deps.awaitsToken()) {
      this.waitingForToken.push(...rows);
      if (this.waitingForToken.length > this.maxLogSize) {
        this.waitingForToken.splice(0, this.waitingForToken.length - this.maxLogSize);
      }
      return;
    }

    await this.store(rows);
  }

  // Under the token when it came, with the login when it did not, as a start with no connection always did.
  private async saveWaitingForToken(): Promise<void> {
    if (!this.waitingForToken.length) return;
    const rows = this.waitingForToken;
    this.waitingForToken = [];
    // The rows saved before may be under another token.
    this.hasLog = false;
    await this.store(rows);
    this.createTimer();
  }

  private async store(rows: StorageData[]): Promise<void> {
    const size = await this.deps.storage.arraySize(SESSION_DATA);
    if (size > this.maxLogSize) {
      await this.deps.storage.popAllArrayObj(SESSION_DATA);
      // The token or login the rows were under went with them.
      this.hasLog = false;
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

    await this.deps.storage.pushArrayObj(SESSION_DATA, [...storageData, ...rows]);
  }

  private createTimer(): void {
    if (this.timer) return;
    const seconds = this.failures ? Math.min(this.maxTime * 2 ** this.failures, FAILURE_MAX_SECONDS) : this.maxTime;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.send();
    }, seconds * 1000);
  }
}
