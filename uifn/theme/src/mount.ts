import { cssVariableName, flattenTokens, resolveTokenReferences, type DesignTokenTheme } from '@uifn/tokens';
import { COARSE_POINTER_QUERY, controlSizeOverrides, mountInlineThemeVars } from './control-sizes';
import { getTheme, type FirstPartyThemeName } from './provider';

export type ThemeErrorCode = 'UIFN_THEME_SCOPE_INVALID';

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

export function assertSafeThemeScope(scope: string): void {
  if (!scope.trim() || UNSAFE_SCOPE_PATTERN.test(scope)) {
    throw new UIFnThemeError('UIFN_THEME_SCOPE_INVALID', 'Theme scope selector is unsafe.', {
      scope,
    });
  }
}

export function themeToVars(theme: DesignTokenTheme): Record<`--uifn-${string}`, string> {
  const tokens = flattenTokens(theme.tokens);
  const resolved = tokens.some(({ token }) => typeof token.$value === 'string' && /^\{[^}]+\}$/.test(token.$value))
    ? flattenTokens(resolveTokenReferences(theme).theme.tokens)
    : tokens;
  return Object.fromEntries(
    resolved.map(({ path, token }) => [
      cssVariableName(path),
      String(token.$value),
    ])
  ) as Record<`--uifn-${string}`, string>;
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
  const previousSheets = options.shadowRoot?.adoptedStyleSheets;
  const mountedSheet = options.shadowRoot ? createThemeStyleSheet(css) : undefined;
  const root = options.root;
  const previousThemeName = root?.getAttribute?.('data-uifn-theme') ?? null;
  const hadThemeName = root?.hasAttribute?.('data-uifn-theme') ?? previousThemeName !== null;
  const restoreVars = root && mountInlineThemeVars(
    root.style,
    vars,
    root.ownerDocument?.defaultView ?? globalThis,
    () => root.setAttribute?.('data-uifn-theme', resolvedTheme.name),
  );
  if (mountedSheet && previousSheets) {
    options.shadowRoot!.adoptedStyleSheets = [...previousSheets, mountedSheet];
  }

  return {
    theme: resolvedTheme,
    vars,
    css,
    unmount() {
      restoreVars?.();
      if (hadThemeName) root?.setAttribute?.('data-uifn-theme', previousThemeName ?? '');
      else root?.removeAttribute?.('data-uifn-theme');
      if (mountedSheet && previousSheets) {
        options.shadowRoot!.adoptedStyleSheets = options.shadowRoot!.adoptedStyleSheets.filter(
          (sheet) => sheet !== mountedSheet
        );
      }
    },
  };
}
