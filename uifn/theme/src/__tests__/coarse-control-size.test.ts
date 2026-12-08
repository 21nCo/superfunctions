import { describe, expect, it, vi } from 'vitest';
import { mountTheme, themeToCSS, themeToVars, UIFnThemeError, type ThemeMountRoot, type ThemeStyleSheet } from '../mount';
import { getTheme, listFirstPartyThemes } from '../provider';

function touchTheme() {
  const theme = getTheme('uifn-light');
  return {
    ...theme,
    tokens: {
      ...theme.tokens,
      control: {
        ...theme.tokens.control,
        coarseSize: { md: { $type: 'dimension' as const, $value: '2.75rem' } },
      },
    },
  };
}

describe('coarse control sizes', () => {
  it('puts just the configured size override under the same safe selector', () => {
    const theme = touchTheme();
    const scope = '[data-example-theme]';
    const css = themeToCSS(theme, scope);

    expect(css).toContain(`${scope}{`);
    expect(css).toContain('--uifn-control-size-md:2.5rem;');
    expect(css.slice(css.indexOf('@media'))).toBe(`@media (pointer: coarse){${scope}{--uifn-control-size-md:2.75rem;}}`);
    expect(() => themeToCSS(theme, 'html body *')).toThrowError(UIFnThemeError);
  });

  it.each(listFirstPartyThemes())('keeps the same single selector and declarations for %s', name => {
    const declarations = Object.entries(themeToVars(getTheme(name))).map(([key, value]) => `${key}:${value};`).join('');
    expect(themeToCSS(name)).toBe(`:root{${declarations}}`);
  });

  it('applies and removes the media rule in an adopted stylesheet', () => {
    const shadowRoot = { adoptedStyleSheets: [] as ThemeStyleSheet[] };
    const mounted = mountTheme(touchTheme(), { shadowRoot, scope: ':host' });

    expect(mounted.css).toContain('@media (pointer: coarse){:host{--uifn-control-size-md:2.75rem;}}');
    expect(shadowRoot.adoptedStyleSheets[0]?.cssText).toBe(mounted.css);
    mounted.unmount();
    expect(shadowRoot.adoptedStyleSheets).toHaveLength(0);
  });

  it('keeps inline control variables in sync with the primary pointer and restores them', () => {
    const query = new EventTarget() as EventTarget & { matches: boolean };
    query.matches = false;
    const matchMedia = vi.fn(() => query);
    vi.stubGlobal('matchMedia', matchMedia);
    const key = '--uifn-control-size-md';
    const inline = new Map([[key, '1rem']]);
    const root: ThemeMountRoot = {
      style: {
        setProperty: (name, value) => inline.set(name, value),
        getPropertyValue: name => inline.get(name) ?? '',
        removeProperty: name => inline.delete(name),
      },
    };

    try {
      const mounted = mountTheme(touchTheme(), { root });
      expect(matchMedia).toHaveBeenCalledWith('(pointer: coarse)');
      expect(inline.get(key)).toBe('2.5rem');
      query.matches = true;
      query.dispatchEvent(new Event('change'));
      expect(inline.get(key)).toBe('2.75rem');
      query.matches = false;
      query.dispatchEvent(new Event('change'));
      expect(inline.get(key)).toBe('2.5rem');
      mounted.unmount();

      query.matches = true;
      query.dispatchEvent(new Event('change'));
      expect(inline.get(key)).toBe('1rem');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
