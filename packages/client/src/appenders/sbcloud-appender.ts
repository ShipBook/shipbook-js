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
const DEFAULT_MAX_EVENT_TIME = 30; // seconds
const DEFAULT_MAX_SESSION_EVENTS = 2000;

/**
 * Dependencies required by SBCloudAppender
 */
export interface SBCloudAppenderDeps {
  storage: IStorage;
  eventManager: IEventManager;
  getToken: () => string | undefined;
  getTabToken: () => string | undefined;
  getLoginObj: () => Login | undefined;
  getUser: () => User | undefined;
  isPaused: () => boolean;
  isBlocked: () => boolean;
  awaitsToken: () => boolean;
  isEventClosed: (type: string) => boolean;
  countEvent: (limit: number) => boolean;
  onStore: () => void;
  sendRequest: (url: string, body: string, method: string, keepalive: boolean) => Promise<Response>;
}

export default class SBCloudAppender implements BaseAppender {
  name: string;
  private maxTime = 3;
  private flushSeverity = Severity.Verbose;
  private flushSize = 1000;
  private maxLogSize = 5000;
  private maxEventTime = DEFAULT_MAX_EVENT_TIME;
  private maxSessionEvents = DEFAULT_MAX_SESSION_EVENTS;

  private flushQueue: BaseLog[] = [];
  // Saved before its token arrives, a row would be uploaded with the login and become a session of its own.
  private waitingForToken: StorageData[] = [];
  // Rows whose save waits for the storage to answer.
  private saving = new Set<StorageData>();
  private timer?: ReturnType<typeof setTimeout>;
  private eventTimer?: ReturnType<typeof setTimeout>;
  private hasLog = false;
  private failures = 0;
  private keepaliveBytesOut = 0;
  private removed = false;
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
    this.unsubscribeBackground = this.deps.eventManager.onBackground(() => {
      InnerLog.d('Entered background');
      this.sendUnsaved();
      this.send(true);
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
    this.removed = true;
    if (this.unsubscribeBackground) {
      this.unsubscribeBackground();
      this.unsubscribeBackground = undefined;
    }
    eventEmitter.removeListener(USER_CHANGE, this.changeUser);
    eventEmitter.removeListener(CONNECTED, this.connected);
    eventEmitter.removeListener(TOKEN_REQUEST_ENDED, this.saveWaitingForToken);
    // The configuration a login brings can replace this appender before it hears that the token came.
    this.saveWaitingForToken();

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    clearTimeout(this.eventTimer);
    this.eventTimer = undefined;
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
    this.send();
  }

  update(config?: ConfigResponse): void {
    this.maxEventTime = this.positive(config?.maxEventTime) ?? DEFAULT_MAX_EVENT_TIME;
    this.maxSessionEvents = this.positive(config?.maxSessionEvents) ?? DEFAULT_MAX_SESSION_EVENTS;
    if (!config) return;
    this.maxTime = (config.maxTime as number) ?? this.maxTime;
    this.flushSeverity = config.flushSeverity
      ? Severity[config.flushSeverity as keyof typeof Severity]
      : this.flushSeverity;
    this.flushSize = (config.flushSize as number) ?? this.flushSize;
  }

  private positive(value: unknown): number | undefined {
    return typeof value === 'number' && value > 0 ? value : undefined;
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
    if (!this.deps.countEvent(this.maxSessionEvents)) return;
    // Not through the flush queue, which waits for a log of the flush severity.
    await this.saveToStorage([event]);
    this.createEventTimer();
  }

  flush(): void {
    InnerLog.d('flushed logs');
    this.send();
  }

  // No storage answers a page that is leaving, so what is not saved yet, the event that it leaves too, goes from memory.
  private async sendUnsaved(): Promise<void> {
    const rows = [...this.waitingForToken, ...this.saving];
    if (!rows.length) return;
    this.waitingForToken = [];
    this.saving.clear();

    const token = this.deps.getToken();
    // While a token is renewed the tab keeps the old one, which still says whose rows they are.
    const batch = [...this.marker(token ?? this.deps.getTabToken()), ...rows];
    if (token && !this.deps.isBlocked()) await this.upload(batch, token, true);
    else await this.putBack(batch, true);
  }

  private async send(leaving = false): Promise<void> {
    InnerLog.d('entered send');
    // A leaving page sends only what outlives it, and the retry of a failed upload does not.
    if (leaving && this.failures) return;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    clearTimeout(this.eventTimer);
    this.eventTimer = undefined;

    const token = this.deps.getToken();
    if (!token) return;
    const loginTime = this.deps.getLoginObj()?.time.getTime();
    if (this.deps.isBlocked()) {
      // What a failed upload left in storage is tried again once the server takes requests.
      if (this.failures) this.createTimer();
      return;
    }

    try {
      // Before the read, so what is saved during it starts a batch of its own and keeps its session.
      this.hasLog = false;
      const saved = await this.deps.storage.popAllArrayObj(SESSION_DATA) as StorageData[];
      let rows = this.joinLogins(saved)
        .filter(row => !this.isEvent(row) || !this.deps.isEventClosed(row.type))
        // A login makes a session each time it is uploaded, and this one has its session by now: the token's.
        .map(row => row.type === DataType.Login && new Date((row.data as Login).time).getTime() === loginTime
          ? { type: DataType.Token, data: { token } }
          : row);

      if (leaving) {
        // Its upload has to fit a keepalive request: the newest rows go, the older ones wait in storage.
        let cut = rows.length;
        let estimate = this.keepaliveBytesOut + this.byteLength(token);
        while (cut > 0) {
          const row = rows[cut - 1];
          // An exception is sent with its stack parsed, which the stored row does not hold yet.
          estimate += this.byteLength(JSON.stringify(row)) * (row.type === LogType.Exception ? 4 : 1);
          if (estimate > KEEPALIVE_MAX_BYTES) break;
          cut--;
        }
        const marker = rows.slice(0, cut).reverse().find(this.isMarker);
        // An upload of a login makes a session, so its rows are never split.
        if (marker?.type === DataType.Login) {
          while (cut < rows.length && !this.isMarker(rows[cut])) cut++;
        }
        if (cut > 0) {
          await this.putBack(rows.slice(0, cut), true);
          const newest = rows.slice(cut);
          rows = marker?.type === DataType.Token && newest.length && !this.isMarker(newest[0]) ? [marker, ...newest] : newest;
        }
      }

      await this.upload(rows, token, leaving);
    } catch (error) {
      InnerLog.e('Failed to send session data', error);
    }
  }

  private async upload(rows: StorageData[], token: string, leaving: boolean): Promise<void> {
    try {
      const sessionsData = await this.loadSessionData(rows);
      if (sessionsData.length === 0) return;

      const body = JSON.stringify(sessionsData);
      const bytes = this.byteLength(body);
      // Not after a failure, in case it was the browser that refused the request.
      const keepalive = !this.failures && this.keepaliveBytesOut + bytes <= KEEPALIVE_MAX_BYTES;
      if (leaving && !keepalive) {
        await this.putBack(rows, true);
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
      if (resp) InnerLog.e('got not ok of upload ' + await resp.text().catch(() => ''));
      // Any other refusal would be the same the next time, so the batch is dropped.
      if (resp && resp.status < 500 && resp.status !== 429 && !this.deps.isBlocked() && this.deps.getToken() === token) return;

      // No answer, a busy or failing server, a pause, or a token lost or replaced meanwhile: the batch was not taken, so it stays on the device.
      this.failures++;
      await this.putBack(rows);
    } catch (error) {
      InnerLog.e('Failed to send session data', error);
    }
  }

  // Rows go back behind what was saved since, so the next row saved starts a batch of its own.
  private async putBack(rows: StorageData[], leaving = false): Promise<void> {
    this.hasLog = false;
    await this.deps.storage.pushArrayObj(SESSION_DATA, rows, leaving);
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
          const { name, reason, stack } = data.data as { name: string; reason: string; stack: string };
          const exception = await new Exception(name, reason, stack).getObj();
          sessionData?.logs.push(exception);
          break;
        }

        default:
          sessionData?.logs.push(data.data as BaseLog);
          break;
      }
    }

    if (sessionData) sessionsData.push(sessionData);
    // A session whose rows were all of closed types has nothing to say.
    return sessionsData.filter(({ logs, user }) => logs.length || user);
  }

  private isMarker({ type }: StorageData): boolean {
    return type === DataType.Token || type === DataType.Login;
  }

  // An upload of a login makes a session, so what was saved with one login at different times goes under it once.
  private joinLogins(rows: StorageData[]): StorageData[] {
    const loginTime = ({ type, data }: StorageData) => type === DataType.Login ? new Date((data as Login).time).getTime() : undefined;
    let group: StorageData[] = [];
    const groups = [group];
    for (const row of rows) {
      const time = loginTime(row);
      const sameLogin = time && groups.find(([first]) => first && loginTime(first) === time);
      if (sameLogin) {
        group = sameLogin;
        continue;
      }
      if (this.isMarker(row)) groups.push(group = []);
      group.push(row);
    }
    return groups.flat();
  }

  private isEvent({ type }: StorageData): boolean {
    return ![DataType.Token, DataType.Login, DataType.User, LogType.Message, LogType.Exception].some(other => other === type);
  }

  private async saveToStorage(data: BaseLog[] | User): Promise<void> {
    await this.store(Array.isArray(data)
      ? data.map(log => ({ type: log.type, data: log }))
      : [{ type: DataType.User, data }]);
  }

  // Under the token when it came, with the login when it did not, as a start with no connection always did.
  private async saveWaitingForToken(): Promise<void> {
    if (!this.waitingForToken.length) return;
    const rows = this.waitingForToken;
    this.waitingForToken = [];
    // The rows saved before may be under another token.
    this.hasLog = false;
    this.createTimer();
    await this.store(rows, true);
  }

  private async store(rows: StorageData[], evenWithoutToken = false): Promise<void> {
    rows.forEach(row => this.saving.add(row));
    const size = await this.deps.storage.arraySize(SESSION_DATA);
    // Without those a page that went to the background took along meanwhile.
    rows = rows.filter(row => this.saving.delete(row));
    if (!rows.length) return;

    if (size > this.maxLogSize) {
      // Only a log may empty a full storage: events must not cost the logs in it.
      if (rows.every(row => this.isEvent(row))) return;
      await this.deps.storage.popAllArrayObj(SESSION_DATA);
      // The token or login the rows were under went with them.
      this.hasLog = false;
    }

    // After the reads above, since a token refresh may start during them.
    if (!evenWithoutToken && this.deps.awaitsToken()) {
      this.waitingForToken.push(...rows);
      if (this.waitingForToken.length > this.maxLogSize) {
        this.waitingForToken.splice(0, this.waitingForToken.length - this.maxLogSize);
      }
      return;
    }

    const storageData: StorageData[] = [];

    if (!this.hasLog) {
      this.hasLog = true;
      storageData.push(...this.marker(this.deps.getToken()));
    }

    this.deps.onStore();
    await this.deps.storage.pushArrayObj(SESSION_DATA, [...storageData, ...rows]);
  }

  // The row before a batch that says whose session it is.
  private marker(token?: string): StorageData[] {
    if (token) return [{ type: DataType.Token, data: { token } }];
    const loginObj = this.deps.getLoginObj();
    return loginObj ? [{ type: DataType.Login, data: loginObj }] : [];
  }

  private createTimer(): void {
    // A renewal can bring the Off config in the middle of an upload; what that upload leaves waits for the next start.
    if (this.timer || this.removed) return;
    const seconds = this.failures ? Math.min(this.maxTime * 2 ** this.failures, FAILURE_MAX_SECONDS) : this.maxTime;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.send();
    }, seconds * 1000);
  }

  private createEventTimer(): void {
    if (this.eventTimer || this.removed) return;
    this.eventTimer = setTimeout(() => {
      this.eventTimer = undefined;
      // After a failed upload the retry's own timer takes the events along, so they don't cut its wait short.
      if (!this.failures) this.send();
    }, this.maxEventTime * 1000);
  }
}
