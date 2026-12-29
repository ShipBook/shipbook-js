/**
 * Keeps one object for the pages a tab opens one after the other, so a page load can go on with the session of the page before it.
 * Synchronous, because a page that is closing waits for nothing.
 *
 * Implementations:
 * - Browser: sessionStorage
 * - React Native and Node.js: none, since a run there is one session
 */
export interface ITabStorage {
  /**
   * Get what the tab keeps; undefined when it keeps nothing or may not be asked
   */
  get<T = object>(): T | undefined;

  /**
   * Keep an object in place of the one before it
   */
  set(value: object): void;

  /**
   * Keep nothing
   */
  remove(): void;
}
