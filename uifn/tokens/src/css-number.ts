// A CSS <number> amount: digits with an optional fraction and exponent.
export const CSS_NUMBER = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;

const DURATION_PATTERN = new RegExp(String.raw`^\s*(\+?${CSS_NUMBER})(ms|s)\s*$`, 'i');

export function parseDurationSeconds(value: string | number): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = DURATION_PATTERN.exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]);
  return match[2].toLowerCase() === 'ms' ? amount / 1000 : amount;
}
