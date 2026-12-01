export enum HttpMethod {
  GET = 'GET',
  POST = 'POST',
  DELETE = 'DELETE',
  PUT = 'PUT'
}

// Client SDKs only: identifies the caller in headers and lets the server stop the SDK's requests for a while.
interface ControlPlane {
  getHeaders: () => Record<string, string>;
  isBlocked: () => boolean;
  onResponse: (resp: Response, requestHeaders: Headers) => void;
}

/**
 * Connection client for API requests
 * Manages authentication and token refresh
 */
class ConnectionClient {
  public BASE_URL = 'https://api.shipbook.io/v2/';
  
  private getToken: () => string | undefined = () => undefined;
  private refreshTokenFn: () => Promise<boolean> = async () => false;
  private controlPlane?: ControlPlane;
  private refreshing = false;

  setDeps(options: {
    getToken: () => string | undefined;
    refreshToken: () => Promise<boolean>;
    controlPlane?: ControlPlane;
  }): void {
    this.getToken = options.getToken;
    this.refreshTokenFn = options.refreshToken;
    this.controlPlane = options.controlPlane;
  }

  async request(url: string, body?: object | string, method?: HttpMethod, keepalive?: boolean): Promise<Response> {
    if (this.controlPlane?.isBlocked()) return new Response(null, { status: 429 });

    const headers: Headers = new Headers({
      'Content-Type': 'application/json',
      ...this.controlPlane?.getHeaders()
    });
    
    const token = this.getToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    
    const init: RequestInit = { headers };

    if (body) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }

    if (method) {
      init.method = method;
    }

    // The browser finishes such a request even when its page closes; it refuses one whose body is over 64 KiB.
    if (keepalive) {
      init.keepalive = true;
    }

    const resp = await fetch(this.BASE_URL + url, init);
    this.controlPlane?.onResponse(resp, headers);

    if (resp.status !== 401 || this.refreshing) return resp;
    // The server names the error in the body only: a 401's status text is "Unauthorized", or empty over HTTP/2.
    const error = await resp.clone().json().catch(() => undefined) as { name?: string } | undefined;
    if (error?.name !== 'TokenExpired') return resp;

    // Set until the second answer: one that is TokenExpired again, or the refresh's own request answered so, must not loop.
    this.refreshing = true;
    try {
      return await this.refreshTokenFn() ? await this.request(url, body, method, keepalive) : resp;
    } finally {
      this.refreshing = false;
    }
  }
}

export default new ConnectionClient();
