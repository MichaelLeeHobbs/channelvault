/** Mirth's JSON sends a lone list element as an object, and an empty list as an empty string or null. */
export function elementsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null || value === '' ? [] : [value];
}

/** The value under a wrapper key (`list`, `map`); a missing or non-object body is not the expected response. */
export function wrapped(json: unknown, key: string, what: string): Record<string, unknown> | null {
  if (json === null || typeof json !== 'object' || !(key in json)) throw new Error(`invalid ${what} response: no "${key}"`);
  const inner = (json as Record<string, unknown>)[key];
  if (inner === null || inner === '') return null;
  if (typeof inner !== 'object' || Array.isArray(inner)) throw new Error(`invalid ${what} response: "${key}" is not an object`);
  return inner as Record<string, unknown>;
}

/** A number, or a string of digits; null for anything else. */
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null);
