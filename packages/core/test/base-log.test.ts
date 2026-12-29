import { BaseLog, LogType } from '../src';

describe('BaseLog.continueFrom', () => {
  it('numbers the next rows after the order id it is given, and never goes back', () => {
    BaseLog.continueFrom(100);
    expect(new BaseLog(LogType.Message).orderId).toBe(101);
    BaseLog.continueFrom(50);
    expect(new BaseLog(LogType.Message).orderId).toBe(102);
  });
});
