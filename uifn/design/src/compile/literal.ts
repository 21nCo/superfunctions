import type { JsonValue } from '../types';

/** Print JSON data as a JavaScript expression that evaluates to the same data. */
export function literal(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(literal).join(', ')}]`;
  if (value !== null && typeof value === 'object') {
    // A plain "__proto__" key in an object literal would set the prototype instead of a property.
    const entries = Object.entries(value)
      .map(([key, entry]) => `${key === '__proto__' ? '["__proto__"]' : literal(key)}: ${literal(entry)}`);
    return entries.length ? `{ ${entries.join(', ')} }` : '{}';
  }
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}
