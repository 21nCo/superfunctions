import { formatOklch, parseColorToOklch, UIFnTokenError, type DesignToken, type OklchColor } from '@uifn/tokens';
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

export function tint(
  background: OklchColor,
  ink: OklchColor,
  strength: number,
  hue = ink.c > 0.001 ? ink.h : background.h,
): string {
  return formatOklch({
    l: background.l + (ink.l - background.l) * strength,
    c: background.c * (1 - strength) + ink.c * strength,
    h: hue,
  });
}

export function decorativeToneSteps(solid: string, subtle: string) {
  const ink = parseColorToOklch(solid);
  const background = parseColorToOklch(subtle);
  const startHue = background.c > 0.001 ? background.h : ink.h;
  const endHue = ink.c > 0.001 ? ink.h : startHue;
  const hueDifference = (endHue - startHue + 540) % 360 - 180;
  const decorate = (strength: number): ColorToken => ({
    ...colorToken(tint(background, ink, strength, startHue + hueDifference * strength)),
    $extensions: { uifn: { decorativeOnly: true } },
  });
  return { emphasis: decorate(0.6), border: decorate(0.25) };
}

export function assertSingleCssValue(path: string, value: unknown, allowQuotes = false): asserts value is string {
  const kind = path.startsWith('color.') ? 'CSS color value' : 'CSS value';
  const invalidValue = () => new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', `Expected a complete ${kind}.`, { path });
  if (typeof value !== 'string' || !value.trim() || /[<>]/.test(value)) {
    throw invalidValue();
  }
  let quote: string | undefined;
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === '\\') {
        const escaped = value[++index];
        if (escaped === undefined) throw invalidValue();
        if (escaped === '\r' && value[index + 1] === '\n') index += 1;
      } else if (character === quote) {
        quote = undefined;
      } else if (/[\r\n\f]/.test(character)) {
        throw invalidValue();
      }
      continue;
    }

    if (character === '"' || character === "'") {
      if (!allowQuotes) throw invalidValue();
      quote = character;
    } else if ('[]{};\\!'.includes(character) || (character === '/' && value[index + 1] === '*')) {
      throw invalidValue();
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
      if (depth < 0) throw invalidValue();
    }
  }
  if (depth !== 0 || quote) throw invalidValue();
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
