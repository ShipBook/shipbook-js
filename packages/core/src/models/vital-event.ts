import BaseEvent from './base-event';
import { LogType } from './base-log';

export enum VitalName {
  ColdStart = 'coldStart',
  WarmStart = 'warmStart',
  ScreenLoad = 'screenLoad',
  Frames = 'frames',
  Ttfb = 'ttfb',
  Fcp = 'fcp',
  Lcp = 'lcp',
  Inp = 'inp',
  Cls = 'cls'
}

// How the app performed: milliseconds, a score for cls, and for frames how many were drawn, with the slow and the frozen ones.
export default class VitalEvent extends BaseEvent {
  name: VitalName;
  value: number;
  slow?: number;
  frozen?: number;

  constructor(name: VitalName, value: number, slow?: number, frozen?: number) {
    super(LogType.VitalEvent);
    this.name = name;
    this.value = value;
    this.slow = slow;
    this.frozen = frozen;
  }
}
