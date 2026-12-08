import { cssVariableName, flattenTokens, PUBLIC_TOKEN_GROUPS, resolveTokenReferences, type DesignTokenTheme } from '@uifn/tokens';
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
  setProperty: (name: string, value: string) => void;
  getPropertyValue?: (name: string) => string;
  removeProperty?: (name: string) => void;
}

export interface ThemeMountRoot {
  style: StyleTarget;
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
const COARSE_POINTER_QUERY = '(pointer: coarse)';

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

function controlSizeOverrides(vars: ReturnType<typeof themeToVars>): ReturnType<typeof themeToVars> {
  const overrides: ReturnType<typeof themeToVars> = {};
  for (const size of PUBLIC_TOKEN_GROUPS.control.coarseSize) {
    const coarseSize = vars[cssVariableName(['control', 'coarseSize', size])];
    if (coarseSize !== undefined) overrides[cssVariableName(['control', 'size', size])] = coarseSize;
  }
  return overrides;
}

function themeCss(
  vars: ReturnType<typeof themeToVars>,
  scope: string,
  overrides: ReturnType<typeof themeToVars>,
): string {
  const css = scopedCss(vars, scope);
  return Object.keys(overrides).length
    ? `${css}@media ${COARSE_POINTER_QUERY}{${scopedCss(overrides, scope)}}`
    : css;
}

export function themeToCSS(theme: FirstPartyThemeName | DesignTokenTheme, scope = ':root'): string {
  assertSafeThemeScope(scope);
  const vars = themeToVars(getTheme(theme));
  return themeCss(vars, scope, controlSizeOverrides(vars));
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
  const overrides = controlSizeOverrides(vars);
  const css = themeCss(vars, scope, overrides);
  const previousSheets = options.shadowRoot?.adoptedStyleSheets;
  const mountedSheet = options.shadowRoot ? createThemeStyleSheet(css) : undefined;
  const root = options.root;
  const pointer = root && Object.keys(overrides).length ? globalThis.matchMedia?.(COARSE_POINTER_QUERY) : undefined;
  const previousThemeName = root?.getAttribute?.('data-uifn-theme') ?? null;
  const hadThemeName = root?.hasAttribute?.('data-uifn-theme') ?? previousThemeName !== null;
  const previousVars = new Map(Object.keys(pointer ? { ...vars, ...overrides } : vars).map((name) => [
    name,
    root?.style.getPropertyValue?.(name) ?? null,
  ]));

  function applyPointerSizes() {
    if (!pointer || !root) return;
    for (const [name, coarseSize] of Object.entries(overrides)) {
      const value = pointer.matches ? coarseSize : vars[name as keyof typeof vars] ?? previousVars.get(name);
      if (value == null || value === '') root.style.removeProperty?.(name);
      else root.style.setProperty(name, value);
    }
  }

  root?.setAttribute?.('data-uifn-theme', resolvedTheme.name);
  Object.entries(vars).forEach(([name, value]) => root?.style.setProperty(name, value));
  if (pointer) {
    applyPointerSizes();
    pointer.addEventListener('change', applyPointerSizes);
  }
  if (mountedSheet && previousSheets) {
    options.shadowRoot!.adoptedStyleSheets = [...previousSheets, mountedSheet];
  }

  return {
    theme: resolvedTheme,
    vars,
    css,
    unmount() {
      pointer?.removeEventListener('change', applyPointerSizes);
      for (const [name, previousValue] of previousVars) {
        if (previousValue) root?.style.setProperty(name, previousValue);
        else root?.style.removeProperty?.(name);
      }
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
