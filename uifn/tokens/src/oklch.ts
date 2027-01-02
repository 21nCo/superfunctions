import { UIFnTokenError, type DesignToken, type DesignTokenThemeInput, flattenTokens, PUBLIC_TOKEN_GROUPS } from './schema';
import { oklchToClippedRgb, oklchToGamutMappedRgb, rgbRelativeLuminance, roundSwiftNumber, type RgbTriple } from './gamut';

export interface OklchColor {
  l: number;
  c: number;
  h: number;
}

export interface OklchRampOptions {
  hue: number;
  chroma?: number;
  lightness?: number[];
}

const UNSIGNED_NUMBER = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
const SIGNED_NUMBER = String.raw`[+-]?${UNSIGNED_NUMBER}`;
const HUE_TO_DEGREES = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };
const OKLCH_PATTERN = new RegExp(
  String.raw`^oklch\(\s*(?:(?<lightness>${SIGNED_NUMBER})(?<lightnessPercent>%)?|none)\s+`
    + String.raw`(?:(?<chroma>${SIGNED_NUMBER})(?<chromaPercent>%)?|none)\s+`
    + String.raw`(?:(?<hue>${SIGNED_NUMBER})(?<unit>deg|grad|rad|turn)?|none)`
    + String.raw`(?:\s*/\s*(?<alpha>${SIGNED_NUMBER})(?<alphaPercent>%)?)?\s*\)$`,
  'i',
);
const HEX_COLOR_PATTERN = /^(?:#?([0-9a-f]{3}|[0-9a-f]{6})|#([0-9a-f]{3})f|#([0-9a-f]{6})ff)$/i;
const SRGB_COMPONENT = String.raw`(${SIGNED_NUMBER}|none)`;
const SRGB_COLOR_PATTERN = new RegExp(
  String.raw`^color\(\s*(srgb|srgb-linear)\s+${SRGB_COMPONENT}\s+${SRGB_COMPONENT}\s+${SRGB_COMPONENT}\s*\)$`,
  'i',
);

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeHue(hue: number): number {
  return ((hue % 360) + 360) % 360;
}

export function parseOklch(input: string): OklchColor {
  const components = input.trim().match(OKLCH_PATTERN)?.groups;

  if (!components) {
    throw new UIFnTokenError('UIFN_TOKEN_CONTRAST_FAILED', 'Expected an OKLCH color string.', {
      input,
    });
  }

  // Missing components contribute zero outside of color interpolation.
  const l = Number(components.lightness ?? 0) / (components.lightnessPercent ? 100 : 1);
  const c = Number(components.chroma ?? 0) * (components.chromaPercent ? 0.004 : 1);
  const unit = (components.unit?.toLowerCase() ?? 'deg') as keyof typeof HUE_TO_DEGREES;
  const h = Number(components.hue ?? 0) * HUE_TO_DEGREES[unit];
  const alpha = Number(components.alpha ?? 1) / (components.alphaPercent ? 100 : 1);
  if (![l, c, h, alpha].every(Number.isFinite)) {
    throw new UIFnTokenError('UIFN_TOKEN_CONTRAST_FAILED', 'Expected finite OKLCH components.', {
      input,
    });
  }
  if (alpha < 1) {
    throw new UIFnTokenError('UIFN_TOKEN_CONTRAST_FAILED', 'Expected an opaque OKLCH color.', { input });
  }

  return { l: clamp(l, 0, 1), c: Math.max(0, c), h: normalizeHue(h) };
}

function parseHexColor(input: string): [number, number, number] {
  const match = input.trim().match(HEX_COLOR_PATTERN);
  if (!match) {
    throw new UIFnTokenError('UIFN_TOKEN_CONTRAST_FAILED', 'Expected an opaque OKLCH or hex color string.', {
      input,
    });
  }

  const raw = match[1] ?? match[2] ?? match[3];
  const hex = raw.length === 3
    ? raw.split('').map((char) => `${char}${char}`).join('')
    : raw;

  return [
    Number.parseInt(hex.slice(0, 2), 16) / 255,
    Number.parseInt(hex.slice(2, 4), 16) / 255,
    Number.parseInt(hex.slice(4, 6), 16) / 255,
  ];
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4;
}

function linearSrgbToOklch(r: number, g: number, b: number): OklchColor {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const lRoot = Math.cbrt(l);
  const mRoot = Math.cbrt(m);
  const sRoot = Math.cbrt(s);
  const lightness = 0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot;
  const a = 1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot;
  const bAxis = 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot;
  const hue = normalizeHue((Math.atan2(bAxis, a) * 180) / Math.PI);

  return {
    l: lightness,
    c: Math.sqrt(a ** 2 + bAxis ** 2),
    h: hue,
  };
}

export function parseColorToOklch(input: string): OklchColor {
  if (input.trim().toLowerCase().startsWith('oklch(')) {
    return parseOklch(input);
  }

  const srgb = SRGB_COLOR_PATTERN.exec(input.trim().toLowerCase());
  if (srgb) {
    const channels = srgb.slice(2).map((channel) => channel === 'none' ? 0 : Number(channel));
    if (!channels.every((channel) => channel >= 0 && channel <= 1)) {
      throw new UIFnTokenError('UIFN_TOKEN_CONTRAST_FAILED', 'Expected sRGB components between zero and one.', { input });
    }
    const [r, g, b] = srgb[1] === 'srgb-linear' ? channels : channels.map(srgbToLinear);
    return linearSrgbToOklch(r, g, b);
  }

  const [r, g, b] = parseHexColor(input);
  return linearSrgbToOklch(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
}

export function formatOklch(color: OklchColor): string {
  return `oklch(${Math.round(clamp(color.l, 0, 1) * 10000) / 100}% ${Math.round(clamp(color.c, 0, 0.4) * 1000) / 1000} ${Math.round(normalizeHue(color.h) * 100) / 100})`;
}

export function createOklchRamp(options: OklchRampOptions): string[] {
  const lightness = options.lightness ?? [0.98, 0.94, 0.88, 0.76, 0.64, 0.52, 0.4, 0.28, 0.2];
  const chroma = options.chroma ?? 0.04;

  return lightness.map((l) =>
    formatOklch({
      l,
      c: chroma,
      h: options.hue,
    })
  );
}

function oklchToLinearSrgb(color: OklchColor): [number, number, number] {
  const a = color.c * Math.cos((color.h * Math.PI) / 180);
  const b = color.c * Math.sin((color.h * Math.PI) / 180);
  const lPrime = color.l + 0.3963377774 * a + 0.2158037573 * b;
  const mPrime = color.l - 0.1055613458 * a - 0.0638541728 * b;
  const sPrime = color.l - 0.0894841775 * a - 1.291485548 * b;
  const l = lPrime ** 3;
  const m = mPrime ** 3;
  const s = sPrime ** 3;

  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((channel) => clamp(channel, 0, 1)) as [number, number, number];
}

function relativeLuminance(color: OklchColor): number {
  if (color.l >= 1) return 1;
  if (color.l <= 0) return 0;
  const [r, g, b] = oklchToLinearSrgb(color);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * The unrounded WCAG contrast ratio of two relative luminances. Compare this
 * with a minimum: WCAG does not round a ratio up to its threshold.
 */
export function luminanceContrastRatio(first: number, second: number): number {
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  const ratio = (lighter + 0.05) / (darker + 0.05);

  if (!Number.isFinite(ratio)) {
    throw new UIFnTokenError('UIFN_TOKEN_CONTRAST_FAILED', 'Expected a finite contrast ratio.', { first, second });
  }
  return ratio;
}

/** The unrounded contrast ratio of two theme colors. */
export function measureContrastRatio(foreground: string, background: string): number {
  return luminanceContrastRatio(
    relativeLuminance(parseColorToOklch(foreground)),
    relativeLuminance(parseColorToOklch(background))
  );
}

/** The lowest unrounded ratio across CSS and serialized Swift output gamuts. */
export function measureDisplayContrastRatio(foreground: string, background: string): number {
  const text = parseColorToOklch(foreground);
  const surface = parseColorToOklch(background);
  // A theme also needs to pass the contrast check used by existing consumers.
  let ratio = luminanceContrastRatio(relativeLuminance(text), relativeLuminance(surface));
  for (const gamut of ['srgb', 'display-p3'] as const) {
    const contrast = (first: RgbTriple, second: RgbTriple) =>
      luminanceContrastRatio(rgbRelativeLuminance(first, gamut), rgbRelativeLuminance(second, gamut));
    const mappedText = oklchToGamutMappedRgb(text, gamut);
    const mappedSurface = oklchToGamutMappedRgb(surface, gamut);
    ratio = Math.min(
      ratio,
      contrast(oklchToClippedRgb(text, gamut), oklchToClippedRgb(surface, gamut)),
      contrast(mappedText, mappedSurface),
      contrast(mappedText.map(roundSwiftNumber) as RgbTriple, mappedSurface.map(roundSwiftNumber) as RgbTriple),
    );
  }
  return ratio;
}

/** The contrast ratio of two theme colors, rounded to two decimals. */
export function contrastRatio(foreground: string, background: string): number {
  return Math.round(measureContrastRatio(foreground, background) * 100) / 100;
}

/** The minimum contrast ratio for readable theme text (WCAG AA body text). */
export const CONTRAST_MINIMUM = 4.5;

const OPTIONAL_TEXT_CONTRAST_PAIRS: Array<[string, string]> = [
  ['color.text.subtle', 'color.surface.canvas'],
  ['color.accent.text', 'color.accent.subtle'],
  ['color.accent.contrast', 'color.accent.hover'],
  ['color.accent.hover-contrast', 'color.accent.hover'],
];

function isOptionalTextContrastPair(foreground: string, background: string): boolean {
  return OPTIONAL_TEXT_CONTRAST_PAIRS.some(([text, surface]) => text === foreground && surface === background);
}

function toneStep(path: string): 'emphasis' | 'border' | undefined {
  const [group, tone, step, extra] = path.split('.');
  if (group !== 'color' || extra !== undefined || (step !== 'emphasis' && step !== 'border') ||
      !Object.hasOwn(PUBLIC_TOKEN_GROUPS.color, tone)) return undefined;
  const roles: readonly string[] = PUBLIC_TOKEN_GROUPS.color[tone as keyof typeof PUBLIC_TOKEN_GROUPS.color];
  return roles.includes('emphasis') ? step : undefined;
}

function isControlBorderPair(path: string, background: string, token: DesignToken): boolean {
  return background === 'color.surface.raised' &&
    token.$extensions?.uifn?.contrastAgainst === background && toneStep(path) === 'border';
}

function isDecorativeContrastToken(path: string, token: DesignToken): boolean {
  return token.$extensions?.uifn?.decorativeOnly ?? (toneStep(path) !== undefined);
}

export function validateContrastPair(
  foreground: string,
  background: string,
  minimum = CONTRAST_MINIMUM
): { ok: true; contrastRatio: number; minimum: number } {
  const ratio = measureContrastRatio(foreground, background);

  if (ratio < minimum) {
    throw new UIFnTokenError('UIFN_CONTRAST_BUDGET', 'Token contrast is below the required minimum.', {
      contrastRatio: ratio,
      minimum,
    });
  }

  return {
    ok: true,
    contrastRatio: Math.round(ratio * 100) / 100,
    minimum,
  };
}

export function createCustomSurface(options: {
  hue: number;
  contrast?: 'auto' | number;
  mode?: 'light' | 'dark';
}) {
  const mode = options.mode ?? 'light';
  const solid = formatOklch({
    l: mode === 'light' ? 0.52 : 0.7,
    c: 0.16,
    h: options.hue,
  });
  const contrast = mode === 'light' ? 'oklch(100% 0 0)' : 'oklch(12% 0.01 260)';
  const minimum = options.contrast === 'auto' || options.contrast === undefined ? 4.5 : options.contrast;
  const validation = validateContrastPair(contrast, solid, minimum);

  return {
    tokens: {
      solid,
      subtle: formatOklch({ l: mode === 'light' ? 0.94 : 0.24, c: 0.05, h: options.hue }),
      contrast,
    },
    validation,
  };
}

/**
 * The foreground and background token paths a theme's contrast budget covers:
 * the built-in text and tone pairs plus each token's declared targets.
 * Decorative steps are skipped unless a tone border declares the raised
 * surface as its control-edge contrast target.
 */
export function themeContrastPairs(tokens: ReadonlyMap<string, DesignToken>): Array<[string, string]> {
  const pairs: Array<[string, string]> = [
    ['color.text.primary', 'color.surface.canvas'],
    ['color.text.secondary', 'color.surface.canvas'],
    ['color.accent.contrast', 'color.accent.solid'],
    ['color.danger.contrast', 'color.danger.solid'],
    ['color.warning.contrast', 'color.warning.solid'],
    ['color.success.contrast', 'color.success.solid'],
    ['color.info.contrast', 'color.info.solid'],
    ...OPTIONAL_TEXT_CONTRAST_PAIRS.filter(([foreground]) =>
      foreground !== 'color.accent.contrast' || !tokens.has('color.accent.hover-contrast')
    ),
  ];

  tokens.forEach((token, path) => {
    const { contrastAgainst, additionalContrastAgainst } = token.$extensions?.uifn ?? {};
    if (contrastAgainst !== undefined && token.$type !== 'color') {
      throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Only color tokens can declare a contrast target.', { path });
    }
    if (contrastAgainst) {
      pairs.push([path, contrastAgainst]);
    }
    if (additionalContrastAgainst === undefined) return;
    if (token.$type !== 'color' || !Array.isArray(additionalContrastAgainst) ||
      !Array.from(additionalContrastAgainst).every((target) => typeof target === 'string' && /^color\.[\w-]+\.[\w-]+$/.test(target))) {
      throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', 'Additional contrast targets must be color token paths.', { path });
    }
    additionalContrastAgainst.forEach((target) => pairs.push([path, target]));
  });

  const uniquePairs = Array.from(new Set(pairs.map((pair) => pair.join('|')))).map((pair) =>
    pair.split('|') as [string, string]
  );

  return uniquePairs.filter(([foregroundPath, backgroundPath]) => {
    const foreground = tokens.get(foregroundPath);
    const background = tokens.get(backgroundPath);
    return foreground && background && (
      isOptionalTextContrastPair(foregroundPath, backgroundPath) ||
      isControlBorderPair(foregroundPath, backgroundPath, foreground) ||
      (!isDecorativeContrastToken(foregroundPath, foreground) &&
        !isDecorativeContrastToken(backgroundPath, background))
    );
  });
}

export function validateThemeContrast(theme: DesignTokenThemeInput): { ok: true; checkedPairs: number };
export function validateThemeContrast(
  theme: DesignTokenThemeInput,
  options: { exactContrast?: boolean }
): { ok: true; checkedPairs: number };
export function validateThemeContrast(
  theme: DesignTokenThemeInput,
  { exactContrast = false }: { exactContrast?: boolean } = {}
): { ok: true; checkedPairs: number } {
  const byPath = new Map(flattenTokens(theme.tokens).map(({ path, token }) => [path.join('.'), token]));
  const pairs = themeContrastPairs(byPath);

  pairs.forEach(([foregroundPath, backgroundPath]) => {
    const foregroundToken = byPath.get(foregroundPath)!;
    const foreground = String(foregroundToken.$value);
    const background = String(byPath.get(backgroundPath)!.$value);
    const additionalTarget = foregroundToken.$extensions?.uifn?.additionalContrastAgainst?.includes(backgroundPath);
    const controlBorder = isControlBorderPair(foregroundPath, backgroundPath, foregroundToken);
    const hasToneStep = toneStep(foregroundPath) !== undefined || toneStep(backgroundPath) !== undefined;
    if (!exactContrast && !additionalTarget && !hasToneStep && !isOptionalTextContrastPair(foregroundPath, backgroundPath)) {
      validateContrastPair(foreground, background);
      return;
    }
    const paths = { foreground: foregroundPath, background: backgroundPath };
    let ratio: number;
    try {
      ratio = measureDisplayContrastRatio(foreground, background);
    } catch (error) {
      if (!(error instanceof UIFnTokenError)) throw error;
      throw new UIFnTokenError(error.code, error.message, { ...error.details, ...paths });
    }
    const minimum = controlBorder ? 3 : CONTRAST_MINIMUM;
    if (ratio < minimum) {
      throw new UIFnTokenError('UIFN_CONTRAST_BUDGET', 'Token contrast is below the required minimum.', {
        ...paths,
        contrastRatio: ratio,
        minimum,
      });
    }
  });

  return {
    ok: true,
    checkedPairs: pairs.length,
  };
}
