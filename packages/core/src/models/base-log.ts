export enum LogType {
  Message = 'message',
  Exception = 'exception',
  AppEvent = 'appEvent',
  ScreenEvent = 'screenEvent',
  PathEvent = 'pathEvent',
  RequestEvent = 'requestEvent'
}

/**
 * Thread information (relevant for mobile SDKs, optional in JS).
 */
export interface ThreadInfo {
  queueLabel?: string;
  threadName: string;
  threadId: number;
}

export default class BaseLog {
  static count = 0;

  time: Date;
  orderId: number;
  type: LogType;
  traceId?: string;
  requestId?: string;
  requestTime?: Date;
  threadInfo?: ThreadInfo;

  constructor(type: LogType) {
    this.type = type;
    this.time = new Date();
    this.orderId = ++BaseLog.count;
  }

  /**
   * Number the next rows after `orderId`, which an earlier run of the same session reached
   */
  static continueFrom(orderId: number): void {
    BaseLog.count = Math.max(BaseLog.count, orderId);
  }
}
