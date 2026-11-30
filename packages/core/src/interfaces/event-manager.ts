import type BaseEvent from '../models/base-event';

/**
 * Event manager interface for app lifecycle events.
 * 
 * Implementations:
 * - React Native: AppState events
 * - Browser: visibilitychange, beforeunload
 * - Node.js: process.on('exit'), SIGINT, SIGTERM
 */
export interface IEventManager {
  /**
   * Subscribe to app entering background state
   * @param callback Function to call when app enters background
   * @returns Unsubscribe function
   */
  onBackground(callback: () => void | Promise<void>): () => void;

  /**
   * Subscribe to app entering foreground state
   * @param callback Function to call when app enters foreground
   * @returns Unsubscribe function
   */
  onForeground(callback: () => void): () => void;

  /**
   * Subscribe to app state changes
   * @param callback Function to call with new state
   * @returns Unsubscribe function
   */
  onStateChange?(callback: (state: AppState) => void): () => void;

  /**
   * Get current app state
   */
  getCurrentState?(): AppState;

  /**
   * Get current orientation
   */
  getOrientation?(): string;

  /**
   * Subscribe to the events the platform captures by itself (screens, actions, requests).
   * Capture starts with the first subscription, so nothing is captured before a subscriber can keep it.
   * @param callback Function to call with each event
   * @returns Unsubscribe function
   */
  onEvent?(callback: (event: BaseEvent) => void): () => void;

  /**
   * Clean up all subscriptions
   */
  destroy(): void;
}

/**
 * Application state enum
 */
export type AppState = 'active' | 'background' | 'inactive' | 'unknown';
