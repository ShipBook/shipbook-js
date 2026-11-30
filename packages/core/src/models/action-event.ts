import BaseEvent from './base-event';
import { LogType } from './base-log';

export default class ActionEvent extends BaseEvent {
  action: string;
  sender?: string;
  senderTitle?: string;
  target?: string;

  constructor(action: string, sender?: string, senderTitle?: string, target?: string) {
    super(LogType.ActionEvent);
    this.action = action;
    this.sender = sender;
    this.senderTitle = senderTitle;
    this.target = target;
  }
}
