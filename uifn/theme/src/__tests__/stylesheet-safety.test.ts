import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DesignTokenTheme } from '@uifn/tokens';
import { mountTheme, themeToCSS, UIFnThemeError, type ThemeMountRoot, type ThemeStyleSheet } from '../mount';

function exampleTheme(tokens: Record<string, unknown>): DesignTokenTheme {
  return { name: 'example-theme', tokens } as DesignTokenTheme;
}

function colorTheme(key: string, value: string): DesignTokenTheme {
  return exampleTheme({ color: { [key]: { $type: 'color', $value: value } } });
}

function expectThemeError(run: () => unknown, code: string) {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(UIFnThemeError);
  expect((caught as UIFnThemeError).code).toBe(code);
}

const UNSAFE_KEYS = [
  'bad;key',
  'bad}key',
  'bad key',
  'bad\u00a0key',
  'bad\u0085key',
  'bad\u2003key',
  'bad\u3000key',
  'bad\ufeffkey',
];
const UNSAFE_VALUES = [
  'red;color:blue',
  'red}',
  'red}html{color:blue',
  'red{',
  'red/*',
  '"red',
  'red</style><script>',
  '"</STYLE>"',
  '"</style foo>"',
  '"</style/>"',
  'url(a"b)" "}x{color:red}y{" )',
  'URL(a\'b)\' \'}x{color:red}y{\' )',
  'url(a"b)" "c)',
  '\\url(a"b)" "c)',
  'u\\72 l(a"b)" "c)',
  '# url(a"b)" "}x{color:red}y{" )',
  'url(a b)',
  'url(a(b)',
  '#url([)',
  '@url([)',
  '1url([)',
  '#\\75 rl([)',
  '"red{"',
  '"red}"',
  '"red/*"',
  '"red\\}"',
  '\u00a0url(a"b)" ";color:red;" )',
  'ab\u00a0url(a"b)" ";color:red;" )',
  '\u00a0\\75 rl(a"b)" ";color:red;" )',
  '\u00d7url([)',
  '\0url([)',
];
const UNSAFE_SCOPES = [
  ':root{',
  ':root}',
  ':root;',
  '@media print',
  ':root/*',
  'url(a"b)" "}x{color:red}y{" )',
  'url(a"b)" "@media screen',
  '#url([)',
  '1url([)',
  '#\\75 rl([)',
  '[data-x="</style>"]',
  '[data-x="</style foo>"]',
  '[data-x="</style/>"]',
  '[data-x="{"]',
  '[data-x="}"]',
  '[data-x=";"]',
  '[data-x="/*"]',
  '[data-x="@media print"]',
  '[data-x="@MEDIA print"]',
  '\u00a0url(a"b)" "c)',
  '\0url([)',
];

// sha256 of themeToCSS(name) for each first-party theme at the base commit.
const BASE_CSS_SHA256 = {
  'uifn-light': '3beacd768391d70d5a0777a84a5a63c201b92e0bc8b7dc082801607e6afd2802',
  'uifn-dark': 'ac2d544ba02a15792ce1b2c11584172281b8788d328f47d40f4ec68a06b8bb50',
  'uifn-high-contrast-light': 'ad8fec91188a36cf260ab12e9f3e364507fcfa2e605ff6905588dbee05b30e2b',
  'uifn-high-contrast-dark': '7065962d824a7aa0f9fdfa4cba05ddcbc9bbf3e284ef6e9ad068945dbf74deae',
} as const;

function exampleTarget() {
  const vars = new Map<string, string>([['--uifn-color-surface-canvas', 'example-value']]);
  const attrs = new Map<string, string>([['data-uifn-theme', 'example-theme']]);
  const root: ThemeMountRoot = {
    style: {
      setProperty: (name, value) => void vars.set(name, value),
      getPropertyValue: name => vars.get(name) ?? '',
      getPropertyPriority: () => '',
      removeProperty: name => void vars.delete(name),
    },
    getAttribute: name => attrs.get(name) ?? null,
    hasAttribute: name => attrs.has(name),
    setAttribute: (name, value) => void attrs.set(name, value),
    removeAttribute: name => void attrs.delete(name),
  };
  const existingSheet: ThemeStyleSheet = { cssText: '.example{}', replaceSync(css) { this.cssText = css; } };
  const shadowRoot = { adoptedStyleSheets: [existingSheet] };
  const snapshot = () => ({
    vars: [...vars],
    attrs: [...attrs],
    sheets: shadowRoot.adoptedStyleSheets.map(sheet => sheet.cssText),
  });
  return { root, shadowRoot, existingSheet, snapshot };
}

describe('theme stylesheet safety', () => {
  it.each(UNSAFE_KEYS)('rejects the token key %j', key => {
    expectThemeError(() => themeToCSS(colorTheme(key, 'red')), 'UIFN_THEME_VAR_NAME_INVALID');
  });

  it.each(UNSAFE_VALUES)('rejects the token value %j', value => {
    expectThemeError(() => themeToCSS(colorTheme('example', value)), 'UIFN_THEME_VAR_VALUE_INVALID');
  });

  it('rejects an unsafe value that a later token with the same property name overwrites', () => {
    const theme = exampleTheme({
      color: {
        'example-name': { $type: 'color', $value: 'red;color:blue' },
        example: { name: { $type: 'color', $value: 'red' } },
      },
    });
    const target = exampleTarget();
    const before = target.snapshot();

    expectThemeError(() => themeToCSS(theme), 'UIFN_THEME_VAR_VALUE_INVALID');
    expectThemeError(() => mountTheme(theme, target), 'UIFN_THEME_VAR_VALUE_INVALID');
    expect(target.snapshot()).toEqual(before);
  });

  it.each(UNSAFE_SCOPES)('rejects the scope %j', scope => {
    expectThemeError(() => themeToCSS('uifn-light', scope), 'UIFN_THEME_SCOPE_INVALID');
  });

  it.each([
    ...UNSAFE_KEYS.map(key => ['key', colorTheme(key, 'red'), ':root'] as const),
    ...UNSAFE_VALUES.map(value => ['value', colorTheme('example', value), ':root'] as const),
    ...UNSAFE_SCOPES.map(scope => ['scope', colorTheme('example', 'red'), scope] as const),
  ])('leaves the mount unchanged for a rejected %s', (_kind, theme, scope) => {
    const target = exampleTarget();
    const before = target.snapshot();

    expect(() => mountTheme(theme, { root: target.root, shadowRoot: target.shadowRoot, scope })).toThrowError(UIFnThemeError);

    expect(target.snapshot()).toEqual(before);
    expect(target.shadowRoot.adoptedStyleSheets).toEqual([target.existingSheet]);
  });

  it.each(Object.entries(BASE_CSS_SHA256))('keeps the %s stylesheet byte for byte', (name, digest) => {
    const css = themeToCSS(name as keyof typeof BASE_CSS_SHA256);
    expect(createHash('sha256').update(css).digest('hex')).toBe(digest);
  });

  it.each([':root', '[data-theme="dark"]', ':host', '.example-a .example-b, [data-theme="dark"]', '[data-op="<"]', '[data-example="a@example.test"]', '[data-example="</stylesheet>"]'])('accepts the scope %j', scope => {
    expect(themeToCSS('uifn-light', scope).startsWith(`${scope}{--uifn-`)).toBe(true);
  });

  it('rejects an escape that would consume the closing delimiter', () => {
    expectThemeError(() => themeToCSS(colorTheme('example', 'red\\')), 'UIFN_THEME_VAR_VALUE_INVALID');
    expectThemeError(() => themeToCSS('uifn-light', ':root\\'), 'UIFN_THEME_SCOPE_INVALID');
  });

  it.each([
    '"Example Sans", var(--example, rgb(0 0 0))',
    '"Font < 2", sans-serif',
    '"Example; Sans", sans-serif',
    '\u00a0url("https://example.test/bg.png")',
    '"Example\u00a0Sans", 例url(a)',
    '"</stylesheet>", sans-serif',
    'url(https://example.test/bg.png)',
    'url("https://example.test/bg.png")',
  ])('keeps valid balanced values like %j', value => {
    expect(themeToCSS(colorTheme('example', value))).toBe(`:root{--uifn-color-example:${value};}`);
  });
});
