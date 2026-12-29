import { Shipbook } from '@shipbook/client';
import { storage, tabStorage, platform, eventManager, exceptionHandler } from './adapters';
import { PLATFORM_VERSION } from './generated/version';

// Configure Shipbook with Browser adapters
Shipbook.init({
  storage,
  tabStorage,
  platform,
  eventManager,
  exceptionHandler,
  platformVersion: PLATFORM_VERSION
});

// A server renders for many users and has no browser session of its own: the same call on the page starts it.
if (typeof document === 'undefined') Shipbook.start = async () => undefined;

// Re-export Shipbook as default and named export
export default Shipbook;
export { Shipbook };

// Re-export commonly used types and classes from core
export {
  Log,
  Severity,
  SeverityUtil,
  type BaseAppender,
  type BaseLog,
  type ConfigResponse,
  type Message,
  type User,
  type IStorage,
  type IPlatform,
  type IEventManager,
  type IExceptionHandler,
  type PlatformAdapters
} from '@shipbook/core';
