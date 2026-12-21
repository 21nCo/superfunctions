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
const CSS_WHITESPACE = /[ \t\n\r\f]/;
const CSS_NEWLINE = /[\r\n\f]/;
const HEX_DIGIT = /[0-9a-fA-F]/;
const BAD_URL_CHAR = /["'(\x00-\x08\x0b\x0e-\x1f\x7f]/;
const STYLE_END_TAG = /<\/style(?:[\t\n\f\r />]|$)/i;

function isIdentChar(character: string): boolean {
  const code = character.charCodeAt(0);
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) ||
    character === '_' ||
    character === '-' ||
    code >= 0x80
  );
}

// CSS Syntax §4.3.7: decode an escape starting at `text[index] === '\\'`.
function consumeEscape(text: string, index: number, inString: boolean): { decoded: string; nextIndex: number } | null {
  const first = text[index + 1];
  if (first === undefined) return null;
  if (CSS_NEWLINE.test(first)) {
    if (!inString) return null;
    const step = first === '\r' && text[index + 2] === '\n' ? 3 : 2;
    return { decoded: '', nextIndex: index + step };
  }
  if (HEX_DIGIT.test(first)) {
    let end = index + 1;
    while (end < text.length && end < index + 7 && HEX_DIGIT.test(text[end])) end += 1;
    const codePoint = Number.parseInt(text.slice(index + 1, end), 16);
    if (end < text.length && CSS_WHITESPACE.test(text[end])) {
      end += text[end] === '\r' && text[end + 1] === '\n' ? 2 : 1;
    }
    const decoded =
      codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? '\uFFFD'
        : String.fromCodePoint(codePoint);
    return { decoded, nextIndex: end };
  }
  return { decoded: first, nextIndex: index + 2 };
}

// CSS Syntax §4.3.6: consume an unquoted `url(...)` body starting after `url(` and leading whitespace.
function consumeUnquotedUrl(text: string, start: number, delimiters: string): number {
  let pos = start;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === ')') return pos;
    if (CSS_WHITESPACE.test(ch)) {
      while (pos < text.length && CSS_WHITESPACE.test(text[pos])) pos += 1;
      return text[pos] === ')' ? pos : -1;
    }
    if (ch === '\\') {
      const escaped = consumeEscape(text, pos, false);
      if (!escaped || delimiters.includes(text[pos + 1])) return -1;
      pos = escaped.nextIndex;
      continue;
    }
    if (BAD_URL_CHAR.test(ch) || ch === '<' || delimiters.includes(ch) || (ch === '/' && text[pos + 1] === '*')) {
      return -1;
    }
    pos += 1;
  }
  return -1;
}

/**
 * True when the text stays inside one declaration value or one selector list.
 * `</style` end tags (followed by whitespace, `/`, `>` or end of input) are
 * rejected anywhere so the CSS cannot close a `<style>` element.
 * Outside quoted strings `<`, delimiters (`;`, `{`, `}`, and `@` for scopes),
 * comments and bad unquoted `url(` bodies (CSS Syntax §4.3.6) are rejected;
 * quotes and brackets must balance, and no trailing escape may consume the
 * delimiter written after the text.
 */
function staysInsideRule(text: string, delimiters: string): boolean {
  if (STYLE_END_TAG.test(text)) return false;
  const open: string[] = [];
  let quote: string | undefined;
  let ident = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\\') {
      const escaped = consumeEscape(text, index, Boolean(quote));
      if (!escaped) return false;
      if (!quote) {
        if (delimiters.includes(text[index + 1])) return false;
        if (ident.length <= 4) ident += escaped.decoded;
      }
      index = escaped.nextIndex - 1;
    } else if (quote) {
      if (character === quote) {
        quote = undefined;
        ident = '';
      } else if (CSS_NEWLINE.test(character)) {
        return false;
      }
    } else if (character === '<' || delimiters.includes(character) || (character === '/' && text[index + 1] === '*')) {
      return false;
    } else if (character === '"' || character === "'") {
      quote = character;
      ident = '';
    } else if (character === '(') {
      if (ident.toLowerCase() === 'url') {
        let afterParen = index + 1;
        while (afterParen < text.length && CSS_WHITESPACE.test(text[afterParen])) afterParen += 1;
        if (text[afterParen] !== '"' && text[afterParen] !== "'") {
          const closeIndex = consumeUnquotedUrl(text, afterParen, delimiters);
          if (closeIndex < 0) return false;
          index = closeIndex;
          ident = '';
          continue;
        }
      }
      open.push(character);
      ident = '';
    } else if (character === '[') {
      open.push(character);
      ident = '';
    } else if (character in CLOSING_BRACKETS) {
      if (open.pop() !== CLOSING_BRACKETS[character]) return false;
      ident = '';
    } else if (isIdentChar(character)) {
      if (ident.length <= 4) ident += character;
    } else if (character === '#' || character === '@') {
      ident = character;
    } else {
      ident = '';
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
