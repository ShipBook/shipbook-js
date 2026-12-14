// How long the process waits for last uploads before it ends, as Sentry's default shutdownTimeout.
export const BEFORE_EXIT_TIMEOUT = 2000;

// For work the process need not stay alive for: what is still queued when it ends is sent on beforeExit.
export function setUnrefTimeout(callback: () => void, ms: number) {
  const timer = setTimeout(callback, ms);
  // React Native's global typings, installed in the same workspace, call the timer a number here.
  (timer as unknown as NodeJS.Timeout).unref();
  return timer;
}

export function untilDoneOrTimeout(work: void | Promise<unknown>): Promise<unknown> {
  const timeout = new Promise(resolve => setTimeout(resolve, BEFORE_EXIT_TIMEOUT));
  return Promise.race([Promise.resolve(work).catch(() => undefined), timeout]);
}
