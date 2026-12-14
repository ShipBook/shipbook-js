import { LogType } from './base-log';

// The kinds of event a JS SDK captures; the server's switches have three more, all native.
export enum EventKind {
  Screen = 'screen',
  Action = 'action',
  AppState = 'appState',
  Custom = 'custom',
  Request = 'request'
}

export enum EventState {
  On = 'on',
  Closed = 'closed'
}

// The switch each type of row sits behind; logs, exceptions and vitals are behind none.
export const EVENT_KIND: Partial<Record<LogType, EventKind>> = {
  [LogType.ScreenEvent]: EventKind.Screen,
  [LogType.ActionEvent]: EventKind.Action,
  [LogType.AppEvent]: EventKind.AppState,
  [LogType.CustomEvent]: EventKind.Custom,
  [LogType.TimeEvent]: EventKind.Custom,
  [LogType.RequestEvent]: EventKind.Request
};

export interface MonitoringResponse {
  chosen: boolean;
  rate?: number;
}

export interface ConfigResponse {
  [key: string]: unknown;
  eventLoggingDisabled?: boolean;
  exceptionReportDisabled?: boolean;
  configRefreshInterval?: number;
  // A state the SDK does not know, or a kind that is missing, counts as closed.
  events?: Partial<Record<EventKind, string>>;
  monitoring?: MonitoringResponse;

  appenders: AppenderResponse[];
  loggers: LoggerResponse[];
  root?: RootResponse;
}

export interface AppenderResponse {
  type: string;
  name: string;
  config?: Record<string, unknown>;
}

export interface LoggerResponse {
  name?: string;
  severity: string;
  callStackSeverity?: string;
  appenderRef: string;
}

export interface RootResponse {
  severity: string;
  appenderRef: string;
}
