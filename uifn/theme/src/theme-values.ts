import { UIFnTokenError, type DesignToken } from '@uifn/tokens';
type ColorToken = DesignToken & { $type: 'color'; $value: string };

export const DEFAULT_SCRIM = 'color-mix(in srgb, #0f172a 56%, transparent)';

export function colorToken(value: string, contrastAgainst?: string): ColorToken {
  return {
    $type: 'color',
    $value: value,
    ...(contrastAgainst
      ? {
          $extensions: {
            uifn: {
              contrastAgainst,
            },
          },
        }
      : {}),
  };
}

export function assertSingleCssValue(path: string, value: unknown, allowQuotes = false): asserts value is string {
  const kind = path.startsWith('color.') ? 'CSS color value' : 'CSS value';
  const invalidValue = () => new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', `Expected a complete ${kind}.`, { path });
  if (typeof value !== 'string' || !value.trim() || /[<>]/.test(value)) {
    throw invalidValue();
  }
  const unquoted = allowQuotes ? value.replace(/"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'/g, '') : value;
  if (/['"[\]{};\\!]|\/\*/.test(unquoted)) throw invalidValue();

  let depth = 0;
  for (const [parenthesis] of unquoted.matchAll(/[()]/g)) {
    depth += parenthesis === '(' ? 1 : -1;
    if (depth < 0) throw invalidValue();
  }
  if (depth !== 0) throw invalidValue();
}

export function cssColorToken(path: string, value: string): ColorToken {
  assertSingleCssValue(path, value);
  return colorToken(value);
}

function dimensionToken(value: string): DesignToken {
  return { $type: 'dimension', $value: value };
}

function durationToken(value: string): DesignToken {
  return { $type: 'duration', $value: value, $extensions: { uifn: { reducedMotionValue: '0ms' } } };
}

function numberToken(value: number): DesignToken {
  return { $type: 'number', $value: value };
}

export function createBrandFoundationDefaults() {
  return {
    radius: {
      sm: dimensionToken('4px'),
      md: dimensionToken('6px'),
      lg: dimensionToken('8px'),
      xl: dimensionToken('12px'),
      full: dimensionToken('9999px'),
    },
    density: {
      compact: numberToken(0.875),
      comfortable: numberToken(1),
      spacious: numberToken(1.125),
    },
    motion: {
      duration: {
        fast: durationToken('120ms'),
        normal: durationToken('180ms'),
        slow: durationToken('260ms'),
      },
      easing: {
        standard: { $type: 'cubicBezier', $value: 'cubic-bezier(0.2, 0, 0, 1)' } as DesignToken,
        entrance: { $type: 'cubicBezier', $value: 'cubic-bezier(0, 0, 0.2, 1)' } as DesignToken,
        exit: { $type: 'cubicBezier', $value: 'cubic-bezier(0.4, 0, 1, 1)' } as DesignToken,
      },
    },
  };
}
