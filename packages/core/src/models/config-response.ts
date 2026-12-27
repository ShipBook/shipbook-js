export interface ConfigResponse {
  [key: string]: unknown;
  eventLoggingDisabled?: boolean;
  exceptionReportDisabled?: boolean;
  configRefreshInterval?: number;
  // By the row's LogType; a type that is not named is closed. The server may name types this SDK does not know.
  events?: Record<string, boolean>;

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
