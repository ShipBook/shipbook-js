import BaseEvent from './base-event';
import { LogType } from './base-log';
import { capAttributes, MAX_EVENT_NAME_LENGTH } from './attributes';
import type { Attributes } from './attributes';

export default class TimeEvent extends BaseEvent {
  name: string;
  duration: number;
  attributes?: Attributes;

  constructor(name: string, duration: number, attributes?: Attributes) {
    super(LogType.TimeEvent);
    this.name = name.slice(0, MAX_EVENT_NAME_LENGTH);
    this.duration = duration;
    this.attributes = capAttributes(attributes);
  }
}
