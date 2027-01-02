import { describe, expect, it } from 'vitest';
import { isDesignToken, type DesignToken, type TokenTree } from '../schema';
import { generateSwiftTokens } from '../swift';
import { validateTokenTheme } from '../validate';
import { completeTheme } from './helpers';

function themeWithReducedMotion(value: string | number) {
  const theme = completeTheme();
  const motion = theme.tokens.motion as TokenTree;
  const fast = (motion.duration as TokenTree).fast as DesignToken;
  // Exercise unchecked input such as parsed JSON as well as typed strings.
  fast.$extensions = { uifn: { reducedMotionValue: value } } as DesignToken['$extensions'];
  return theme;
}

describe('theme validation', () => {
  it.each([
    [undefined, true],
    ['0ms', true],
    [5, false],
    [null, false],
  ])('checks the reduced-motion type before narrowing %j', (value, expected) => {
    const token: unknown = {
      $type: 'duration',
      $value: '120ms',
      ...(value === undefined ? {} : { $extensions: { uifn: { reducedMotionValue: value } } }),
    };
    expect(isDesignToken(token)).toBe(expected);
  });

  it.each([5, '5', '', '120px', '-1ms', '1e400s', '1.ms', '1.e2s'])('refuses reduced-motion value %j', (value) => {
    expect(() => validateTokenTheme(themeWithReducedMotion(value))).toThrow(expect.objectContaining({
      code: 'UIFN_REDUCED_MOTION_VIOLATION',
      details: expect.objectContaining({ path: 'motion.duration.fast', value }),
    }));
  });

  it.each(['0ms', '120ms', '0.2s', '.2s', '+4E-2S'])('accepts reduced-motion value %j', (value) => {
    expect(validateTokenTheme(themeWithReducedMotion(value)).motionAlternatives).toBe(3);
  });

  it.each([
    ['120.ms', '0.12'],
    ['1.s', '1'],
    ['1.e2ms', '0.1'],
  ])('preserves primary Swift duration %s', (value, seconds) => {
    const theme = completeTheme();
    const motion = theme.tokens.motion as TokenTree;
    const fast = (motion.duration as TokenTree).fast as DesignToken;
    fast.$value = value;

    expect(generateSwiftTokens({ light: theme }, { name: 'testTheme' }))
      .toContain(`fast: UIFnDuration(seconds: ${seconds}, reducedMotionSeconds: 0)`);
  });

  it.each([
    ['contrastAgainst', 'color.surface.canvas'],
    ['additionalContrastAgainst', ['color.surface.canvas']],
  ] as const)('refuses %s on a density token even when marked decorative', (field, target) => {
    const theme = completeTheme();
    const density = theme.tokens.density as TokenTree;
    const comfortable = density.comfortable as DesignToken;
    comfortable.$extensions = { uifn: { decorativeOnly: true, [field]: target } };

    expect(() => validateTokenTheme(theme)).toThrow(expect.objectContaining({
      code: 'UIFN_TOKEN_TYPE_INVALID',
      details: expect.objectContaining({ path: 'density.comfortable' }),
    }));
  });
});
