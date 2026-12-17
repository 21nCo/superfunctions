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

  it('allows cleanup on a shadow root without adopted stylesheet support', () => {
    const shadowRoot = {} as { adoptedStyleSheets: ThemeStyleSheet[] };
    const mounted = mountTheme(touchTheme(), { shadowRoot, scope: ':host' });
    expect(mounted.css).toContain('@media (pointer: coarse)');
    expect(() => mounted.unmount()).not.toThrow();
  });

  it.each(['current', 'legacy'])('keeps inline mounts in order with %s pointer listeners', (listenerAPI) => {
    let change: (() => void) | undefined;
    const register = (listener: () => void) => { change = listener; };
    const remove = () => { change = undefined; };
    const query = {
      matches: false,
      ...(listenerAPI === 'current'
        ? { addEventListener: (_type: string, listener: () => void) => register(listener), removeEventListener: remove }
        : { addListener: register, removeListener: remove }),
    };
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

      const newer = mountTheme('uifn-light', { root });
      query.matches = true;
      change?.();
      expect(inline.get(key)).toBe('2.5rem');
      newer.unmount();
      expect(inline.get(key)).toBe('2.75rem');

      query.matches = false;
      change?.();
      expect(inline.get(key)).toBe('2.5rem');
      mounted.unmount();

      expect(change).toBeUndefined();
      expect(inline.get(key)).toBe('1rem');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['current', 'legacy'])('cleans up a partially registered %s pointer listener', listenerAPI => {
    const failure = new Error('test-cannot-subscribe');
    const listeners = new Set<() => void>();
    const register = (listener: () => void) => {
      listeners.add(listener);
      throw failure;
    };
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      ...(listenerAPI === 'current'
        ? {
            addEventListener: (_type: string, listener: () => void) => register(listener),
            removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
          }
        : { addListener: register, removeListener: (listener: () => void) => listeners.delete(listener) }),
    }));
    const setProperty = vi.fn();
    const setAttribute = vi.fn();
    try {
      expect(() => mountTheme(touchTheme(), { root: { style: { setProperty }, setAttribute } })).toThrow(failure);
      expect(setProperty).not.toHaveBeenCalled();
      expect(setAttribute).not.toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])('restores a coarse-only size when its prior value is readable: %s', hasGetter => {
    const pointer = new EventTarget() as EventTarget & { matches: boolean };
    pointer.matches = true;
    vi.stubGlobal('matchMedia', () => pointer);
    const original = touchTheme();
    const theme = { ...original, tokens: { ...original.tokens, control: { coarseSize: original.tokens.control.coarseSize } } };
    const key = '--uifn-control-size-md';
    const inline = new Map([[key, hasGetter ? '' : '1rem']]);
    const setProperty = (name: string, value: string) => inline.set(name, value);
    const style = hasGetter ? { setProperty, getPropertyValue: (name: string) => inline.get(name) ?? '' } : { setProperty };
    try {
      const mounted = mountTheme(theme, { root: { style } });
      expect(inline.get(key)).toBe(hasGetter ? '2.75rem' : '1rem');
      pointer.matches = false;
      pointer.dispatchEvent(new Event('change'));
      expect(inline.get(key)).toBe(hasGetter ? '' : '1rem');
      pointer.matches = true;
      pointer.dispatchEvent(new Event('change'));
      mounted.unmount();
      expect(inline.get(key)).toBe(hasGetter ? '' : '1rem');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves a live coarse-only mount when its earlier ordinary mount is removed', () => {
    const pointer = new EventTarget() as EventTarget & { matches: boolean };
    pointer.matches = true;
    vi.stubGlobal('matchMedia', () => pointer);
    const original = touchTheme();
    const theme = { ...original, tokens: { ...original.tokens, control: { coarseSize: original.tokens.control.coarseSize } } };
    const key = '--uifn-control-size-md';
    const inline = new Map([[key, '1rem']]);
    const root = {
      style: {
        setProperty: (name: string, value: string) => inline.set(name, value),
        getPropertyValue: (name: string) => inline.get(name) ?? '',
      },
    };
    try {
      const ordinary = mountTheme('uifn-light', { root });
      const coarse = mountTheme(theme, { root });
      ordinary.unmount();
      expect(inline.get(key)).toBe('2.75rem');
      coarse.unmount();
      expect(inline.get(key)).toBe('1rem');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores a direct inline edit when removing a later ordinary mount', () => {
    const key = '--uifn-control-size-md';
    const inline = new Map([[key, { value: '1rem', priority: '' }]]);
    const root = {
      style: {
        setProperty: (name: string, value: string, priority = '') => inline.set(name, { value, priority }),
        getPropertyValue: (name: string) => inline.get(name)?.value ?? '',
        getPropertyPriority: (name: string) => inline.get(name)?.priority ?? '',
      },
    };

    const earlier = mountTheme('uifn-light', { root });
    root.style.setProperty(key, '4rem', 'important');
    const later = mountTheme('uifn-dark', { root });
    expect(inline.get(key)).toEqual({ value: '2.5rem', priority: '' });
    later.unmount();
    expect(inline.get(key)).toEqual({ value: '4rem', priority: 'important' });
    earlier.unmount();
    expect(inline.get(key)).toEqual({ value: '1rem', priority: '' });
  });

  it.each(['pointer change', 'unmount'])('preserves an inline edit after a hidden mount %s', action => {
    const pointer = new EventTarget() as EventTarget & { matches: boolean };
    pointer.matches = true;
    vi.stubGlobal('matchMedia', () => pointer);
    const original = touchTheme();
    const theme = { ...original, tokens: { ...original.tokens, control: { coarseSize: original.tokens.control.coarseSize } } };
    const key = '--uifn-control-size-md';
    const inline = new Map<string, { value: string; priority: string }>();
    const root = {
      style: {
        setProperty: (name: string, value: string, priority = '') => inline.set(name, { value, priority }),
        getPropertyValue: (name: string) => inline.get(name)?.value ?? '',
        getPropertyPriority: (name: string) => inline.get(name)?.priority ?? '',
      },
    };
    const hidden = mountTheme(theme, { root });
    const visible = mountTheme('uifn-dark', { root });
    try {
      root.style.setProperty(key, '4rem', 'important');
      if (action === 'pointer change') {
        pointer.matches = false;
        pointer.dispatchEvent(new Event('change'));
      } else {
        hidden.unmount();
      }
      expect(inline.get(key)).toEqual({ value: '4rem', priority: 'important' });
    } finally {
      visible.unmount();
      hidden.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('restores the root and removes the pointer listener when stylesheet adoption fails', () => {
    const pointer = new EventTarget() as EventTarget & { matches: boolean };
    pointer.matches = true;
    const removeListener = vi.spyOn(pointer, 'removeEventListener');
    vi.stubGlobal('matchMedia', () => pointer);
    const key = '--uifn-control-size-md';
    const inline = new Map([[key, '1rem']]);
    const root = {
      style: {
        setProperty: (name: string, value: string) => inline.set(name, value),
        getPropertyValue: (name: string) => inline.get(name) ?? '',
        removeProperty: (name: string) => inline.delete(name),
      },
      getAttribute: () => 'test-original-theme',
      setAttribute: vi.fn(),
    };
    const failure = new Error('test-adoption-failure');
    let sheets: ThemeStyleSheet[] = [];
    const shadowRoot = {
      get adoptedStyleSheets() { return sheets; },
      set adoptedStyleSheets(next) {
        sheets = next;
        if (next.length) throw failure;
      },
    };
    try {
      expect(() => mountTheme(touchTheme(), { root, shadowRoot })).toThrow(failure);
      expect(root.setAttribute).toHaveBeenLastCalledWith('data-uifn-theme', 'test-original-theme');
      expect(inline.get(key)).toBe('1rem');
      expect(removeListener).toHaveBeenCalledWith('change', expect.any(Function));
      expect(sheets).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
