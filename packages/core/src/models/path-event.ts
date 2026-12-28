import BaseEvent from './base-event';
import { LogType } from './base-log';

export enum PathChange {
  Load = 'load',
  Push = 'push',
  Replace = 'replace',
  Pop = 'pop'
}

export default class PathEvent extends BaseEvent {
  event: PathChange;
  path: string;
  from?: string;

  constructor(event: PathChange, path: string, from?: string) {
    super(LogType.PathEvent);
    this.event = event;
    this.path = path;
    this.from = from;
  }
}
