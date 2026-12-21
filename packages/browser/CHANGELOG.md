# Changelog

## Unreleased
- A logged error arrives with its own stack trace. `log.e('Payment failed', error)` recorded the error's type and message, but the stack of the line that logged it, so the place that threw was missing. The log's own file and line are still those of the `log.e` call.

## 2.1.0
- `@shipbook/browser` can be imported on a server, so a Next.js app can use it in an ordinary `'use client'` component. Before, the import stopped `next build` with `ReferenceError: document is not defined`. On the server, logs go only to the server's console and `Shipbook.start` does nothing; the session starts when the page runs in the browser.
- `import Shipbook from '@shipbook/browser'` works in new Vite 8 projects. In a project with `"type": "module"` in its package.json (every new Vite project), the default import was the wrong object under Vite 8 and webpack 5, and the app stopped with `Shipbook.start is not a function`. `import { Shipbook } from '@shipbook/browser'` worked before and still does.
- New `Shipbook.registerAppender(type, appenderClass)`. Register your own appender class before `start()`, name its type in the app's Custom configuration in the Shipbook console, and it receives your logs as well. The `BaseAppender`, `BaseLog`, `Message` and `ConfigResponse` types are exported for writing one in TypeScript.
- Requires `@shipbook/client` 2.1.0.

## 2.0.0
- Upgrade to get an SDK that follows the Shipbook server: it stops sending when the server refuses your app or is busy, and calling `Shipbook.start` again costs nothing.
- The SDK obeys the server. If the server refuses the app (an unknown app ID, or traffic far past fair use), the SDK pauses: it sends nothing and drops new logs until the pause ends, at most 30 days and across restarts. If the server or a proxy answers busy (429 or 503), it waits (the `Retry-After` time, 5 minutes without one, at most an hour) and sends the saved logs afterwards. With inner logging on, the SDK prints `paused until …` or `backing off until …`.
- Every request carries `x-shipbook-app-id` and `x-shipbook-sdk: browser/2.0.0`.
- Calling `Shipbook.start` again with the same app ID and key returns the first call's result without logging in again.
- Depends on `@shipbook/client` 2.0.0 and `@shipbook/core` 2.6.0.

## 1.2.0
- New `Shipbook.getSessionHeaders()`. Add it to requests to your own backend to link browser sessions with your Node.js backend's sessions in the Shipbook console. Your backend must allow the `x-shipbook-session` header in its CORS configuration.

## 1.1.0
- Rebuilt on the new `@shipbook/core` + `@shipbook/client` split.

## 1.0.4
- SDK platform version is now reported automatically.
- Send the browser's user agent with login info.

## 1.0.3
- Store logs in IndexedDB, with related storage fixes.

## 1.0.2
- Packaged as part of the multiplatform monorepo; added README.
