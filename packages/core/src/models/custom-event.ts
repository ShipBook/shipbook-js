import BaseEvent from './base-event';
import { LogType } from './base-log';
import { capAttributes, MAX_EVENT_NAME_LENGTH } from './attributes';
import type { Attributes } from './attributes';

export default class CustomEvent extends BaseEvent {
  event: string;
  attributes?: Attributes;
  value?: number;

  constructor(event: string, attributes?: Attributes, value?: number) {
    super(LogType.CustomEvent);
    this.event = event.slice(0, MAX_EVENT_NAME_LENGTH);
    this.attributes = capAttributes(attributes);
    this.value = value;
  }
}
