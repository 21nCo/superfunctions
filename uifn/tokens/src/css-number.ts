// A CSS <number> amount: digits with an optional fraction and exponent.
export const CSS_NUMBER = String.raw`(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?`;

// Existing Swift numeric tokens also allow a decimal point with no following digits.
export const SWIFT_NUMBER = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;

function durationPattern(number: string): RegExp {
  return new RegExp(String.raw`^\s*(\+?${number})(ms|s)\s*$`, 'i');
}

const DURATION_PATTERNS = {
  css: durationPattern(CSS_NUMBER),
  swift: durationPattern(SWIFT_NUMBER),
};

export function parseDurationSeconds(
  value: string | number,
  syntax: keyof typeof DURATION_PATTERNS = 'css'
): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = DURATION_PATTERNS[syntax].exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]);
  return match[2].toLowerCase() === 'ms' ? amount / 1000 : amount;
}
