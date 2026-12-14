import type { ConfigResponse } from '@shipbook/core';

/**
 * Response from auth/loginSdk endpoint
 */
export interface LoginResponse {
  token: string;
  config: ConfigResponse;
  sessionUrl: string;
  sessionLink?: string; // Opaque x-shipbook-session value; absent when the device is silenced
}

/**
 * Response from auth/refreshSdkToken endpoint
 */
export interface RefreshTokenResponse {
  token: string;
  config?: ConfigResponse; // absent from a server that predates it
}
