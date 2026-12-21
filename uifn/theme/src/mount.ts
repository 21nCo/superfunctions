import { cssVariableName, flattenTokens, resolveTokenReferences, type DesignTokenTheme } from '@uifn/tokens';
import { COARSE_POINTER_QUERY, controlSizeOverrides, mountInlineThemeVars } from './control-sizes';
import { getTheme, type FirstPartyThemeName } from './provider';

export type ThemeErrorCode = 'UIFN_THEME_SCOPE_INVALID' | 'UIFN_THEME_VAR_NAME_INVALID' | 'UIFN_THEME_VAR_VALUE_INVALID';

export class UIFnThemeError extends Error {
  readonly name = 'UIFnThemeError';
  readonly code: ThemeErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ThemeErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = code;
    this.details = details;
  }
}

export interface StyleTarget {
  setProperty: (name: string, value: string, priority?: string) => void;
  getPropertyValue?: (name: string) => string;
  getPropertyPriority?: (name: string) => string;
  removeProperty?: (name: string) => void;
}

export interface ThemeMountRoot {
  style: StyleTarget;
  ownerDocument?: { defaultView: Pick<Window, 'matchMedia'> | null };
  setAttribute?: (name: string, value: string) => void;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  removeAttribute?: (name: string) => void;
}

export interface ThemeStyleSheet {
  replaceSync: (css: string) => void;
  cssText?: string;
}

export interface AdoptedStyleRoot {
  adoptedStyleSheets: ThemeStyleSheet[];
}

export interface MountThemeOptions {
  root?: ThemeMountRoot;
  shadowRoot?: AdoptedStyleRoot;
  scope?: string;
}

export interface MountedTheme {
  theme: DesignTokenTheme;
  vars: Record<`--uifn-${string}`, string>;
  css: string;
  unmount: () => void;
}

const UNSAFE_SCOPE_PATTERN = /(^|\s)(html|body)\s+body|html\s+body|\*/i;
// `--uifn-` followed by CSS name code points only: no whitespace, delimiters or escapes.
const THEME_VAR_NAME = /^--uifn-[A-Za-z0-9_\-\u0080-\u{10FFFF}]+$/u;
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ')': '(', ']': '[' };

/**
 * True when the text stays inside one declaration value or one selector list.
 * `<` is rejected anywhere so the CSS cannot close a `<style>` element. Outside
 * quoted strings the delimiters, even escaped, and comments are rejected; inside
 * a string they are plain text. Quotes and brackets must balance, and no escape
 * may consume the delimiter written after the text.
 */
function staysInsideRule(text: string, delimiters: string): boolean {
  if (text.includes('<')) return false;
  const open: string[] = [];
  let quote: string | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\\') {
      const escaped = text[index + 1];
      if (escaped === undefined) return false;
      if (!quote && (/[\r\n\f]/.test(escaped) || delimiters.includes(escaped))) return false;
      index += escaped === '\r' && text[index + 2] === '\n' ? 2 : 1;
    } else if (quote) {
      if (character === quote) quote = undefined;
      else if (/[\r\n\f]/.test(character)) return false;
    } else if (delimiters.includes(character) || (character === '/' && text[index + 1] === '*')) {
      return false;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '(' || character === '[') {
      open.push(character);
    } else if (character in CLOSING_BRACKETS) {
      if (open.pop() !== CLOSING_BRACKETS[character]) return false;
    }
  }
  return !quote && open.length === 0;
}

export function assertSafeThemeScope(scope: string): void {
  if (typeof scope !== 'string' || !scope.trim() || UNSAFE_SCOPE_PATTERN.test(scope) || !staysInsideRule(scope, ';{}@')) {
    throw new UIFnThemeError('UIFN_THEME_SCOPE_INVALID', 'Theme scope selector is unsafe.', {
      scope,
    });
  }
}

function assertSafeThemeVars(vars: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(vars)) {
    if (!THEME_VAR_NAME.test(name)) {
      throw new UIFnThemeError('UIFN_THEME_VAR_NAME_INVALID', 'Theme token name is not a valid CSS custom property.', {
        name,
      });
    }
    if (!staysInsideRule(value, ';{}')) {
      throw new UIFnThemeError('UIFN_THEME_VAR_VALUE_INVALID', 'Theme token value could end its CSS declaration.', {
        name,
      });
    }
  }
}

export function themeToVars(theme: DesignTokenTheme): Record<`--uifn-${string}`, string> {
  const tokens = flattenTokens(theme.tokens);
  const resolved = tokens.some(({ token }) => typeof token.$value === 'string' && /^\{[^}]+\}$/.test(token.$value))
    ? flattenTokens(resolveTokenReferences(theme).theme.tokens)
    : tokens;
  const vars = Object.fromEntries(
    resolved.map(({ path, token }) => [
      cssVariableName(path),
      String(token.$value),
    ])
  ) as Record<`--uifn-${string}`, string>;
  assertSafeThemeVars(vars);
  return vars;
}

function scopedCss(vars: ReturnType<typeof themeToVars>, scope: string): string {
  const declarations = Object.entries(vars)
    .map(([name, value]) => `${name}:${value};`)
    .join('');

  return `${scope}{${declarations}}`;
}

function themeCss(vars: ReturnType<typeof themeToVars>, scope: string): string {
  const css = scopedCss(vars, scope);
  const overrides = controlSizeOverrides(vars);
  return Object.keys(overrides).length
    ? `${css}@media ${COARSE_POINTER_QUERY}{${scopedCss(overrides, scope)}}`
    : css;
}

export function themeToCSS(theme: FirstPartyThemeName | DesignTokenTheme, scope = ':root'): string {
  assertSafeThemeScope(scope);
  return themeCss(themeToVars(getTheme(theme)), scope);
}

export function createThemeStyleSheet(css: string): ThemeStyleSheet {
  const SheetConstructor = (globalThis as unknown as {
    CSSStyleSheet?: new () => ThemeStyleSheet;
  }).CSSStyleSheet;

  if (SheetConstructor) {
    const sheet = new SheetConstructor();
    sheet.replaceSync(css);
    return sheet;
  }

  return {
    cssText: css,
    replaceSync(nextCss: string) {
      this.cssText = nextCss;
    },
  };
}

export function mountTheme(
  theme: FirstPartyThemeName | DesignTokenTheme,
  options: MountThemeOptions = {}
): MountedTheme {
  const resolvedTheme = getTheme(theme);
  const scope = options.scope ?? ':root';
  assertSafeThemeScope(scope);
  const vars = themeToVars(resolvedTheme);
  const css = themeCss(vars, scope);
  const shadowRoot = options.shadowRoot;
  const previousSheets = shadowRoot?.adoptedStyleSheets;
  const mountedSheet = previousSheets ? createThemeStyleSheet(css) : undefined;
  const root = options.root;
  const previousThemeName = root?.getAttribute?.('data-uifn-theme') ?? null;
  const hadThemeName = root?.hasAttribute?.('data-uifn-theme') ?? previousThemeName !== null;
  const restoreVars = root && mountInlineThemeVars(
    root.style,
    vars,
    root.ownerDocument?.defaultView ?? globalThis,
    () => root.setAttribute?.('data-uifn-theme', resolvedTheme.name),
  );
  function unmount() {
    try {
      restoreVars?.();
    } finally {
      if (hadThemeName) root?.setAttribute?.('data-uifn-theme', previousThemeName ?? '');
      else root?.removeAttribute?.('data-uifn-theme');
      const currentSheets = shadowRoot?.adoptedStyleSheets;
      if (shadowRoot && mountedSheet && currentSheets?.includes(mountedSheet)) {
        shadowRoot.adoptedStyleSheets = currentSheets.filter(sheet => sheet !== mountedSheet);
      }
    }
  }

  try {
    if (shadowRoot && mountedSheet && previousSheets) {
      shadowRoot.adoptedStyleSheets = [...previousSheets, mountedSheet];
    }
  } catch (error) {
    try {
      unmount();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'UIfn theme mount failed');
    }
    throw error;
  }

  return {
    theme: resolvedTheme,
    vars,
    css,
    unmount,
  };
}
