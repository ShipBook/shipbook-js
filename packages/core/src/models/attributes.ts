// The app's own key/values on a job's session, a request's start event or an own event: primitives only, so they list and index flat.
export type Attributes = Record<string, string | number | boolean>;

export const MAX_EVENT_NAME_LENGTH = 64;
const MAX_ATTRIBUTES = 20;
const MAX_ATTRIBUTE_LENGTH = 128;

// The server enforces the same caps on an own event; what is over them never leaves the device.
export function capAttributes(attributes?: Attributes): Attributes | undefined {
  if (!attributes) return undefined;
  const kept = Object.entries(attributes)
    .filter(([key, value]) => key.length <= MAX_EVENT_NAME_LENGTH && ['string', 'number', 'boolean'].includes(typeof value));
  return Object.fromEntries(kept.slice(0, MAX_ATTRIBUTES)
    .map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, MAX_ATTRIBUTE_LENGTH) : value]));
}
