import ActionEvent from '../src/models/action-event';
import CustomEvent from '../src/models/custom-event';
import TimeEvent from '../src/models/time-event';
import VitalEvent, { VitalName } from '../src/models/vital-event';
import BaseLog, { LogType } from '../src/models/base-log';
import type { Attributes } from '../src/models/attributes';
import { EVENT_KIND, EventKind } from '../src/models/config-response';

describe('own events', () => {
  test('a custom event carries its name, attributes and value', () => {
    const before = BaseLog.count;
    const event = new CustomEvent('purchase', { plan: 'pro', seats: 3, trial: false }, 49.5);

    expect(JSON.parse(JSON.stringify(event))).toEqual({
      type: 'customEvent',
      time: event.time.toISOString(),
      orderId: before + 1,
      event: 'purchase',
      attributes: { plan: 'pro', seats: 3, trial: false },
      value: 49.5
    });
  });

  test('a custom event without attributes or a value sends neither', () => {
    const event = JSON.parse(JSON.stringify(new CustomEvent('opened')));

    expect(event.event).toBe('opened');
    expect(event).not.toHaveProperty('attributes');
    expect(event).not.toHaveProperty('value');
  });

  test('a time event carries its name, duration and attributes', () => {
    const event = new TimeEvent('search.latency', 812, { results: 20 });

    expect(event.type).toBe(LogType.TimeEvent);
    expect(event.name).toBe('search.latency');
    expect(event.duration).toBe(812);
    expect(event.attributes).toEqual({ results: 20 });
  });

  test('an action event carries its action, sender, title and target in that order', () => {
    const event = new ActionEvent('click', 'button#save', 'Save', 'form');

    expect(event.type).toBe(LogType.ActionEvent);
    expect(event).toMatchObject({ action: 'click', sender: 'button#save', senderTitle: 'Save', target: 'form' });
  });

  describe('caps', () => {
    const many = (count: number): Attributes => Object.fromEntries([...Array(count).keys()].map(i => [`key${i}`, i]));

    test('a name is cut at 64 characters', () => {
      expect(new CustomEvent('e'.repeat(64)).event).toHaveLength(64);
      expect(new CustomEvent('e'.repeat(65)).event).toBe('e'.repeat(64));
      expect(new TimeEvent('t'.repeat(200), 1).name).toBe('t'.repeat(64));
    });

    test('the first 20 attributes are kept', () => {
      expect(new CustomEvent('event', many(20)).attributes).toEqual(many(20));
      expect(new CustomEvent('event', many(21)).attributes).toEqual(many(20));
      expect(Object.keys(new TimeEvent('time', 1, many(50)).attributes!)).toHaveLength(20);
    });

    test('a string value is cut at 128 characters; numbers and booleans are kept as they are', () => {
      const attributes = new CustomEvent('event', { exact: 'v'.repeat(128), long: 'v'.repeat(129), big: 1e21, flag: true }).attributes;

      expect(attributes).toEqual({ exact: 'v'.repeat(128), long: 'v'.repeat(128), big: 1e21, flag: true });
    });

    test('a value that is not a string, a number or a boolean is dropped and takes no place among the 20', () => {
      const mixed = { nested: { a: 1 }, list: [1], nothing: null, missing: undefined, ...many(20) } as unknown as Attributes;

      expect(new CustomEvent('event', mixed).attributes).toEqual(many(20));
    });

    test('an attribute under a key of more than 64 characters is dropped and takes no place among the 20', () => {
      const attributes = { ['k'.repeat(64)]: 'kept', ['k'.repeat(65)]: 'dropped', ...many(19) };

      expect(new CustomEvent('event', attributes).attributes).toEqual({ ['k'.repeat(64)]: 'kept', ...many(19) });
    });

    test('the attributes passed in are not changed', () => {
      const attributes = { long: 'v'.repeat(200) };

      new CustomEvent('event', attributes);

      expect(attributes.long).toHaveLength(200);
    });
  });

  test('a vital is a row with its name and value, and nothing else when it has no frames', () => {
    const before = BaseLog.count;
    const event = new VitalEvent(VitalName.ColdStart, 812.5);

    expect(JSON.parse(JSON.stringify(event))).toEqual({
      type: 'vitalEvent',
      time: event.time.toISOString(),
      orderId: before + 1,
      name: 'coldStart',
      value: 812.5
    });
  });

  test('a frames vital carries how many frames were slow and frozen', () => {
    const event = JSON.parse(JSON.stringify(new VitalEvent(VitalName.Frames, 1800, 30, 2)));

    expect(event).toMatchObject({ type: 'vitalEvent', name: 'frames', value: 1800, slow: 30, frozen: 2 });
  });

  test('a score of zero is sent as a value, not left out', () => {
    expect(JSON.parse(JSON.stringify(new VitalEvent(VitalName.Cls, 0)))).toMatchObject({ name: 'cls', value: 0 });
  });

  test('the vital names are the ones the server knows', () => {
    expect(Object.values(VitalName)).toEqual(['coldStart', 'warmStart', 'screenLoad', 'frames', 'ttfb', 'fcp', 'lcp', 'inp', 'cls']);
  });

  test('every event type sits behind a switch, and logs, exceptions and vitals behind none', () => {
    expect(EVENT_KIND).toEqual({
      screenEvent: EventKind.Screen,
      actionEvent: EventKind.Action,
      appEvent: EventKind.AppState,
      customEvent: EventKind.Custom,
      timeEvent: EventKind.Custom,
      requestEvent: EventKind.Request
    });
  });
});
