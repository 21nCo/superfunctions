import { describe, expect, it } from 'vitest';
import { parseDtcgTokens, validateTokenTheme } from '@uifn/tokens';
import { createBrandTheme } from '../brand';
import { createThemeProvider, FIRST_PARTY_THEMES, listFirstPartyThemes } from '../provider';
import { UIFnThemeError, mountTheme, themeToCSS, themeToVars, type ThemeStyleSheet } from '../mount';

describe('runtime theme mounting', () => {
  it('exposes required first-party themes', () => {
    expect(listFirstPartyThemes()).toEqual([
      'uifn-light',
      'uifn-dark',
      'uifn-high-contrast-light',
      'uifn-high-contrast-dark',
    ]);
    Object.values(FIRST_PARTY_THEMES).forEach((theme) => {
      expect(validateTokenTheme(theme).ok).toBe(true);
      expect((theme.tokens as Record<string, unknown>).color).toMatchObject({
        danger: expect.any(Object),
        warning: expect.any(Object),
        success: expect.any(Object),
        info: { solid: { $type: 'color' }, subtle: { $type: 'color' }, contrast: { $type: 'color' } },
        overlay: { scrim: { $type: 'color' } },
        focus: { ring: { $type: 'color', $value: 'initial' } },
      });
      expect(theme.tokens).toMatchObject({
        typography: expect.any(Object),
        space: expect.any(Object),
        control: expect.any(Object),
        border: expect.any(Object),
        elevation: expect.any(Object),
        icon: expect.any(Object),
      });
    });
  });

  it('keeps the component focus accent and defaults brand info to the accent', () => {
    const options = { name: 'example', mode: 'dark', accent: '#2563eb' } as const;
    const defaults = mountTheme(createBrandTheme(options)).vars;
    expect(defaults['--uifn-color-focus-ring']).toBe('initial');
    expect(defaults['--uifn-color-info-solid']).toBe(defaults['--uifn-color-accent-solid']);
    expect(defaults['--uifn-color-overlay-scrim']).toBe('color-mix(in srgb, #0f172a 56%, transparent)');

    const scrim = 'color-mix(in srgb, rgb(0 0 0) 40%, transparent)';
    const custom = mountTheme(createBrandTheme({
      ...options, info: '#0284c7', focusRing: '#fde047', scrim,
    })).vars;
    expect(custom['--uifn-color-info-solid']).not.toBe(defaults['--uifn-color-info-solid']);
    expect(custom['--uifn-color-focus-ring']).toBe('#fde047');
    expect(custom['--uifn-color-overlay-scrim']).toBe(scrim);
  });

  it.each([
    ['focusRing', 'red;', 'color.focus.ring'],
    ['focusRing', 'oklch(50% 0.2 250', 'color.focus.ring'],
    ['focusRing', 'rgb(0 0 0))(', 'color.focus.ring'],
    ['scrim', 'rgb(0 0 0 / 40%', 'color.overlay.scrim'],
    ['scrim', '"red', 'color.overlay.scrim'],
    ['scrim', 'red !important', 'color.overlay.scrim'],
  ])('rejects malformed declarations for %s (%s)', (key, value, path) => {
    const options = { name: 'example', mode: 'light', accent: '#2563eb' } as const;

    expect(() => createBrandTheme({ ...options, [key]: value })).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_TYPE_INVALID',
      details: { path },
    }));
  });

  it('TV-STYLE-003 creates contrast-checked brand themes from OKLCH and hex inputs', () => {
    const theme = createBrandTheme({
      name: 'acme',
      mode: 'light',
      accent: '#2563eb',
      neutral: 'oklch(70% 0.02 245)',
    });

    expect(validateTokenTheme(theme).ok).toBe(true);
    expect((theme.tokens as Record<string, unknown>).color).toMatchObject({
      accent: {
        solid: { $type: 'color' },
        contrast: {
          $extensions: {
            uifn: {
              contrastAgainst: 'color.accent.solid',
            },
          },
        },
      },
      danger: expect.any(Object),
      warning: expect.any(Object),
      success: expect.any(Object),
    });
  });

  it('TV-STYLE-002 mounts scoped CSS variables', () => {
    const css = themeToCSS('uifn-dark', '[data-uifn-theme="uifn-dark"]');

    expect(css).toContain('[data-uifn-theme="uifn-dark"]{');
    expect(css).toContain('--uifn-color-surface-canvas:oklch(');
    expect(css).toContain('--uifn-color-text-primary:oklch(');
    expect(css).toContain('--uifn-radius-md:6px;');
    expect(css).toContain('--uifn-motion-easing-standard:cubic-bezier');
    expect(css).toContain('--uifn-typography-family-sans:Inter');
    expect(css).toContain('--uifn-space-4:1rem;');
    expect(css).toContain('--uifn-control-size-md:2.5rem;');
    expect(css).toContain('--uifn-border-width-default:1px;');
    expect(css).toContain('--uifn-elevation-shadow-overlay:');
    expect(css).toContain('--uifn-icon-size-md:1rem;');
  });

  it('mounts imported numeric aliases as their resolved CSS values', () => {
    const theme = structuredClone(FIRST_PARTY_THEMES['uifn-light']);
    const { density } = parseDtcgTokens({
      density: {
        $type: 'number',
        compact: { $value: '{density.comfortable}', $extensions: { uifn: { fallbackValue: 0.875 } } },
        comfortable: { $value: 1 },
        spacious: { $value: 1.125 },
      },
    });
    theme.tokens.density = density;

    const mounted = mountTheme(theme);
    expect(mounted.vars['--uifn-density-compact']).toBe('1');
    expect(mounted.css).toContain('--uifn-density-compact:1;');
    expect(themeToCSS(theme)).toBe(mounted.css);
    expect(density).toMatchObject({ compact: { $value: '{density.comfortable}' } });
  });

  it('writes a switched-off elevation shadow as a value that fits a box-shadow list', () => {
    const theme = structuredClone(FIRST_PARTY_THEMES['uifn-light']);
    const unchanged = themeToVars(theme);
    const raised = '0 1px 2px rgb(0 0 0 / 10%)';
    const $extensions = { uifn: { fallbackValue: raised } };
    theme.tokens.elevation = {
      shadow: {
        sm: { $type: 'shadow', $value: 'none' },
        md: { $type: 'shadow', $value: '{elevation.shadow.sm}', $extensions },
        lg: { $type: 'shadow', $value: '{effect.off}', $extensions },
        overlay: { $type: 'shadow', $value: raised },
      },
    };
    theme.tokens.effect = { off: { $type: 'shadow', $value: 'none' } };

    const vars = themeToVars(theme);
    expect(vars).toEqual({
      ...unchanged,
      '--uifn-elevation-shadow-sm': '0 0 transparent',
      '--uifn-elevation-shadow-md': '0 0 transparent',
      '--uifn-elevation-shadow-lg': '0 0 transparent',
      '--uifn-elevation-shadow-overlay': raised,
      '--uifn-effect-off': 'none',
    });

    const css = themeToCSS(theme);
    for (const size of ['sm', 'md', 'lg']) {
      expect(css).toContain(`--uifn-elevation-shadow-${size}:0 0 transparent;`);
    }
    expect(css).toContain(`--uifn-elevation-shadow-overlay:${raised};`);
    expect(css).toContain('--uifn-effect-off:none;');
    expect(mountTheme(theme)).toMatchObject({ vars, css });
  });

  it('TV-STYLE-002 supports runtime root mounting and cleanup', () => {
    const vars = new Map<string, string>();
    const attrs = new Map<string, string>();
    const mounted = mountTheme('uifn-light', {
      scope: '[data-uifn-theme="uifn-light"]',
      root: {
        style: {
          setProperty: (name, value) => vars.set(name, value),
          removeProperty: (name) => vars.delete(name),
        },
        setAttribute: (name, value) => attrs.set(name, value),
        removeAttribute: (name) => attrs.delete(name),
      },
    });

    expect(vars.get('--uifn-color-surface-canvas')).toMatch(/^oklch/);
    expect(attrs.get('data-uifn-theme')).toBe('uifn-light');
    mounted.unmount();
    expect(vars.size).toBe(0);
    expect(attrs.has('data-uifn-theme')).toBe(false);
  });

  it('keeps the current theme when a candidate fails validation', () => {
    const provider = createThemeProvider('uifn-light');
    const invalid = structuredClone(FIRST_PARTY_THEMES['uifn-dark']);
    delete (invalid.tokens.color as Record<string, Record<string, unknown>>).danger;

    expect(() => provider.setTheme(invalid)).toThrow();
    expect(provider.theme).toBe(FIRST_PARTY_THEMES['uifn-light']);
    expect(provider.getTheme()).toBe(FIRST_PARTY_THEMES['uifn-light']);
  });

  it('restores pre-existing root variables and theme attributes on cleanup', () => {
    const vars = new Map<string, string>([['--uifn-color-surface-canvas', 'consumer-value']]);
    const attrs = new Map<string, string>([['data-uifn-theme', 'consumer-theme']]);
    const mounted = mountTheme('uifn-light', {
      root: {
        style: {
          setProperty: (name, value) => vars.set(name, value),
          getPropertyValue: (name) => vars.get(name) ?? '',
          removeProperty: (name) => vars.delete(name),
        },
        setAttribute: (name, value) => attrs.set(name, value),
        getAttribute: (name) => attrs.get(name) ?? null,
        hasAttribute: (name) => attrs.has(name),
        removeAttribute: (name) => attrs.delete(name),
      },
    });

    expect(attrs.get('data-uifn-theme')).toBe('uifn-light');
    expect(vars.get('--uifn-color-surface-canvas')).not.toBe('consumer-value');
    mounted.unmount();
    expect(attrs.get('data-uifn-theme')).toBe('consumer-theme');
    expect(vars.get('--uifn-color-surface-canvas')).toBe('consumer-value');
  });

  it('TV-STYLE-002 supports shadow-root adopted stylesheet mounting and cleanup', () => {
    const existingSheet: ThemeStyleSheet = {
      cssText: '.consumer{}',
      replaceSync(css) {
        this.cssText = css;
      },
    };
    const shadowRoot = {
      adoptedStyleSheets: [existingSheet],
    };

    const mounted = mountTheme('uifn-high-contrast-dark', {
      scope: ':host',
      shadowRoot,
    });

    expect(shadowRoot.adoptedStyleSheets).toHaveLength(2);
    expect(shadowRoot.adoptedStyleSheets[0]).toBe(existingSheet);
    expect(shadowRoot.adoptedStyleSheets[1]?.cssText).toContain(':host{');
    expect(shadowRoot.adoptedStyleSheets[1]?.cssText).toContain('--uifn-color-accent-contrast:oklch(');

    mounted.unmount();

    expect(shadowRoot.adoptedStyleSheets).toEqual([existingSheet]);
  });

  it('TV-STYLE-002 negative rejects unsafe global selectors', () => {
    expect(() => themeToCSS('uifn-dark', 'html body *')).toThrowError(UIFnThemeError);
  });
});
