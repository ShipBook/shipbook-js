import { InnerLog, connectionClient, HttpMethod } from '@shipbook/core';
import type { ConfigResponse } from '@shipbook/core';
import { setUnrefTimeout } from '../utils/before-exit';

export interface LoginResult {
  token: string;
  config: ConfigResponse;
}

class AuthManager {
  private token?: string;
  private expiresAt?: Date;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private appId?: string;
  private appKey?: string;
  // The app's version, as on mobile where the appender reads it from SessionManager's login.
  appVersion?: string;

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

      if (!response.ok) {
        const text = await response.text();
        if (response.status >= 400 && response.status < 500) {
          // 4xx on loginSdkServer = integration error (bad appId/appKey, app deleted). Retrying won't help — caller must fix the integration. Don't reschedule refresh.
          InnerLog.e(`loginSdkServer rejected with ${response.status} — check appId/appKey. Will not retry. body: ${text}`);
        }
        else InnerLog.e('Auth failed:', text);
        return undefined;
      }

      const data: LoginResult = await response.json();
      this.setToken(data.token);
      return data;
    } catch (error) {
      InnerLog.e('Auth error:', error);
      return undefined;
    }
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

    this.refreshTimer = setUnrefTimeout(() => {
      this.doLogin();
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
