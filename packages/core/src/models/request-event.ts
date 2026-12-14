import BaseEvent from './base-event';
import { LogType } from './base-log';
import type { Attributes } from './attributes';

export enum RequestEventPhase {
  Start = 'start',
  End = 'end'
}

// The protocol a request came in on; each kind fills its own detail fields (http: method/route/status).
export enum RequestKind {
  Http = 'http',
  Rpc = 'rpc',
  Job = 'job'  // a background job's run
}

// Whether a request failed, the same for every kind; each kind maps its own result onto it.
export enum RequestOutcome {
  Ok = 'ok',
  Error = 'error',
  Cancelled = 'cancelled'  // the client cancelled it, or its connection closed, before the response was complete
}

// Two write-once events per backend request; the server turns them into one request record, so the end repeats everything.
export default class RequestEvent extends BaseEvent {
  event: RequestEventPhase;
  kind: RequestKind;
  method?: string;
  route?: string;
  operation?: string; // what a multiplexed endpoint was asked to do, e.g. an MCP 'tools/call get-logs'
  path?: string; // the concrete path (route is the template)
  ip?: string;
  userAgent?: string;
  attributes?: Attributes; // the app's own facts about the request (the middleware's extractor)
  startTime?: Date;
  startOrderId?: number;
  status?: number;
  outcome?: RequestOutcome;
  duration?: number;
  errorCode?: number; // rpc: the JSON-RPC error code

  constructor(event: RequestEventPhase, kind: RequestKind, method?: string, route?: string, operation?: string,
    path?: string, ip?: string, userAgent?: string, attributes?: Attributes,
    startTime?: Date, startOrderId?: number, status?: number, outcome?: RequestOutcome, duration?: number, errorCode?: number) {
    super(LogType.RequestEvent);
    this.event = event;
    this.kind = kind;
    this.method = method;
    this.route = route;
    this.operation = operation;
    this.path = path;
    this.ip = ip;
    this.userAgent = userAgent;
    this.attributes = attributes;
    this.startTime = startTime;
    this.startOrderId = startOrderId;
    this.status = status;
    this.outcome = outcome;
    this.duration = duration;
    this.errorCode = errorCode;
  }
}
