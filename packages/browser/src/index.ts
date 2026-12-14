import { Shipbook as ClientShipbook } from '@shipbook/client';
import type { LoginOptions } from '@shipbook/client';
import { storage, platform, eventManager, exceptionHandler } from './adapters';
import type { AutoCapture } from './adapters';
import { PLATFORM_VERSION } from './generated/version';

export interface BrowserOptions extends LoginOptions {
  autoCapture?: AutoCapture;
}

class Shipbook extends ClientShipbook {
  /**
   * Start Shipbook with your app credentials.
   *
   * @param options appVersion, appBuild, and autoCapture to turn the capture of routes or clicks off or name the screens
   */
  static start(appId: string, appKey: string, options?: BrowserOptions): Promise<string | undefined> {
    eventManager.autoCapture = options?.autoCapture ?? {};
    return super.start(appId, appKey, options);
  }
}

// Configure Shipbook with Browser adapters
Shipbook.init({
  storage,
  platform,
  eventManager,
  exceptionHandler,
  platformVersion: PLATFORM_VERSION
});

// Re-export Shipbook as default and named export
export default Shipbook;
export { Shipbook };
export type { AutoCapture };

// Re-export commonly used types and classes from core
export {
  Log,
  Severity,
  SeverityUtil,
  type User,
  type Attributes,
  type IStorage,
  type IPlatform,
  type IEventManager,
  type IExceptionHandler,
  type PlatformAdapters
} from '@shipbook/core';
