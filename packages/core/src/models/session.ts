import type { Attributes } from './attributes';
import type User from './user';
import type BaseLog from './base-log';

// =============================================================================
// Platform Types
// =============================================================================

/**
 * Platform enum matching server's Platform enum.
 * @see Server: src/models/interfaces/platform.interface.ts
 */
export enum Platform {
  IOS = 'ios',
  TVOS = 'tvos',
  ANDROID = 'android',
  REACT_NATIVE = 'react-native',
  FLUTTER = 'flutter',
  BROWSER = 'browser',
  NODE = 'node'
}

// =============================================================================
// Device Types
// =============================================================================

/**
 * Browser information.
 * @see Server: src/models/interfaces/device.interface.ts - IBrowser
 */
export interface Browser {
  userAgent: string;
  name: string;
  version: string;
}

/**
 * Device information.
 * @see Server: src/models/interfaces/device.interface.ts - IDevice
 */
export interface DeviceInfo {
  udid: string;
  manufacturer?: string;
  deviceModel?: string;
  deviceName?: string;
  advertisementId?: string;
  os: Platform;
  config?: object;
  browser?: Browser;
}

// =============================================================================
// Version Types
// =============================================================================

/**
 * Version information.
 * @see Server: src/models/interfaces/session.interface.ts - IVersionInfo
 */
export interface VersionInfo {
  version?: string;
  versionCode?: number;
  build?: string;
}

/**
 * Application version information.
 * @see Server: src/models/interfaces/session.interface.ts - IAppVersionInfo
 */
export interface AppVersionInfo extends VersionInfo {
  isDebug?: boolean;
  isObfuscated?: boolean;
}

/**
 * Operating system information.
 * @see Server: src/models/interfaces/session.interface.ts - os field
 */
export interface OsInfo {
  name: string;
  version: string;
}

/**
 * Cell/network information.
 * @see Server: src/models/interfaces/session.interface.ts - cellInfo field
 */
export interface CellInfo {
  country: string;
  networkId: string;
}


// =============================================================================
// Session Types
// =============================================================================

/**
 * Session data structure sent to the server.
 * @see Server: src/models/interfaces/session.interface.ts
 *
 * Note: Server-only fields excluded: app, _id, _index, joinField
 */
export interface Session {
  sessionId?: string;
  platform: Platform;
  attributes?: Attributes; // the app's own facts about a job's session
  isBackground?: boolean;
  jobName?: string;
  callerSessionLink?: string; // Raw x-shipbook-session header from the incoming request; the server parses it
  deviceInfo: DeviceInfo;
  time: string;  // ISO string, server parses as Date
  deviceTime?: string;  // ISO string, server parses as Date
  ipAddress?: string;
  language?: string;
  appInfo: AppVersionInfo;
  sdkInfo: VersionInfo;
  cellInfo?: CellInfo;
  os: OsInfo;
  userInfo?: User;
  logs?: BaseLog[];
  requests?: number;  // Server SDKs: requests started in this session during the upload; the server counts them
}

// Cross-app session link: client SDKs forward the server-minted value; backend SDKs pass it back raw.
export const SESSION_LINK_HEADER = 'x-shipbook-session';

// Sent by the client SDKs on every request, so the caller is known without parsing the body.
export const APP_ID_HEADER = 'x-shipbook-app-id';
export const SDK_HEADER = 'x-shipbook-sdk';

// Sent by the client SDKs on every upload: the version of the config they hold, so the answer can carry a changed one.
export const CONFIG_VERSION_HEADER = 'x-shipbook-config-version';

// Only the Shipbook server sends it, on a refusal: the client SDK stops and drops logs for that many seconds.
export const PAUSE_HEADER = 'x-shipbook-pause';

