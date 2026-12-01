import { InnerLog, connectionClient, HttpMethod } from '@shipbook/core';
import type { ConfigResponse } from '@shipbook/core';

// A failed login is tried again, waiting twice as long each time (6 s, 12 s, …) up to the cap, as the appender does after a failed upload.
const RETRY_SECONDS = 3;
const RETRY_MAX_SECONDS = 300;
// Busy (429/503): wait Retry-After, 300 s without one, at most an hour, as the mobile SDKs do.
const BUSY_DEFAULT_SECONDS = 300;
const BUSY_MAX_SECONDS = 3600;

export interface LoginResult {
  token: string;
  config: ConfigResponse;
}

export function busySeconds(response: Response): number {
  const retryAfter = parseInt(response.headers.get('Retry-After') ?? '', 10);
  return Math.min(retryAfter > 0 ? retryAfter : BUSY_DEFAULT_SECONDS, BUSY_MAX_SECONDS);
}

class AuthManager {
  private token?: string;
  private expiresAt?: Date;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private appId?: string;
  private appKey?: string;
  // The app's version, as on mobile where the appender reads it from SessionManager's login.
  appVersion?: string;
  // Gets the config of a login the timer made (the refresh, a retry); login() returns its own to the caller.
  onLogin?: (config: ConfigResponse) => void;

  async login(appId: string, appKey: string): Promise<LoginResult | undefined> {
    this.appId = appId;
    this.appKey = appKey;
    return this.doLogin();
  }

  private async doLogin(): Promise<LoginResult | undefined> {
    InnerLog.i('Attempting login to auth/loginSdkServer');
    try {
      const response = await connectionClient.request(
        'auth/loginSdkServer',
        { appId: this.appId, appKey: this.appKey },
        HttpMethod.POST
      );

      if (response.ok) {
        const data: LoginResult = await response.json();
        this.failures = 0;
        this.setToken(data.token);
        return data;
      }

      const text = await response.text();
      if (response.status === 429 || response.status === 503) {
        InnerLog.e(`Auth failed, the server is busy (${response.status}):`, text);
        this.retryIn(busySeconds(response));
        return undefined;
      }
      if (response.status >= 400 && response.status < 500) {
        // 4xx on loginSdkServer = integration error (bad appId/appKey, app deleted). Retrying won't help — caller must fix the integration. Don't reschedule refresh.
        InnerLog.e(`loginSdkServer rejected with ${response.status} — check appId/appKey. Will not retry. body: ${text}`);
        return undefined;
      }
      InnerLog.e('Auth failed:', text);
    } catch (error) {
      InnerLog.e('Auth error:', error);
    }
    // Unreachable or a server error: without another try the token runs out and nothing is uploaded until a restart.
    this.failures++;
    this.retryIn(Math.min(RETRY_SECONDS * 2 ** this.failures, RETRY_MAX_SECONDS));
    return undefined;
  }

  private retryIn(seconds: number): void {
    InnerLog.i('Next login in', seconds, 'seconds');
    this.scheduleRefresh(seconds * 1000);
    // A retry must not keep a process alive that is otherwise done; React Native's global typings call the timer a number here.
    (this.refreshTimer as unknown as NodeJS.Timeout).unref();
  }

  private setToken(token: string): void {
    this.token = token;

    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
    this.expiresAt = new Date(payload.exp * 1000);

    const expiresIn = Math.floor((this.expiresAt.getTime() - Date.now()) / 1000);
    InnerLog.i('Auth succeeded, token expires in', expiresIn, 'seconds');

    this.scheduleRefresh(expiresIn * 0.8 * 1000);
  }

  private scheduleRefresh(ms: number): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = setTimeout(async () => {
      const result = await this.doLogin();
      if (result) this.onLogin?.(result.config);
    }, ms);
  }

  getToken(): string | undefined {
    if (this.expiresAt && new Date() >= this.expiresAt) {
      return undefined;
    }
    return this.token;
  }

  destroy(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
  }
}

export const authManager = new AuthManager();
