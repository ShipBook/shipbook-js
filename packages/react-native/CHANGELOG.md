# Changelog

## Unreleased
- A logged error arrives with its own stack trace. `log.e('Payment failed', error)` recorded the error's type and message, but the stack of the line that logged it, so the place that threw was missing. The log's own file and line are still those of the `log.e` call.

## 2.1.0
- New `Shipbook.registerAppender(type, appenderClass)`. Register your own appender class before `start()`, name its type in the app's Custom configuration in the Shipbook console, and it receives your logs as well. The `BaseAppender`, `BaseLog`, `Message` and `ConfigResponse` types are exported for writing one in TypeScript.
- Requires `@shipbook/client` 2.1.0.

## 2.0.1
- Render errors are now recorded. On React Native 0.78 and later (React 19), an error thrown while rendering went straight to React Native's exception manager and crashed a release build without a Shipbook exception. Shipbook now records it: fatal when nothing caught it, non-fatal when an error boundary did, with the component stack added to the stack trace.
- Unhandled promise rejections are now recorded in release builds too. React Native tracks them only in debug builds; on Hermes, Shipbook now turns tracking on in release builds and records each rejection as a non-fatal exception. With JSC, release-build rejections are still not recorded.
- Errors still reach React Native after Shipbook records them, so LogBox in debug and the crash in release behave as before.

## 2.0.0
- Upgrade to get an SDK that follows the Shipbook server: it stops sending when the server refuses your app or is busy, and calling `Shipbook.start` again costs nothing.
- The SDK obeys the server. If the server refuses the app (an unknown app ID, or traffic far past fair use), the SDK pauses: it sends nothing and drops new logs until the pause ends, at most 30 days and across restarts. If the server or a proxy answers busy (429 or 503), it waits (the `Retry-After` time, 5 minutes without one, at most an hour) and sends the saved logs afterwards. With inner logging on, the SDK prints `paused until …` or `backing off until …`.
- Every request carries `x-shipbook-app-id` and `x-shipbook-sdk: react-native/2.0.0`.
- Calling `Shipbook.start` again with the same app ID and key returns the first call's result without logging in again.
- Depends on `@shipbook/client` 2.0.0 and `@shipbook/core` 2.6.0.

## 1.2.1
- A corrupt value in AsyncStorage no longer makes `Shipbook.start()` fail. The SDK removes the bad value, falls back to the default config, and connects as usual.

## 1.2.0
- New `Shipbook.getSessionHeaders()`. Add it to requests to your own backend to link app sessions with your Node.js backend's sessions in the Shipbook console.

## 1.1.1
- Handle non-`Error` values thrown to the global exception handler.

## 1.1.0
- Rebuilt on the new `@shipbook/core` + `@shipbook/client` split.

## 1.0.2
- SDK platform version is now reported automatically.

## 1.0.1
- Packaged as part of the multiplatform monorepo; added README.
