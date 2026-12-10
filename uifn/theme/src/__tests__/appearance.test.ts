import { describe, expect, it, vi } from 'vitest';
import { APPEARANCE_SIZES, createAppearance, createThemePreferenceController, type AppearanceShape, type CreateAppearanceOptions, type CreateThemePreferenceOptions } from '../index';
import { FIRST_PARTY_THEMES } from '../provider';

function media() {
  const query = Object.assign(new EventTarget(), { matches: false });
  return Object.assign(query, {
    set(matches: boolean) {
      query.matches = matches;
      query.dispatchEvent(new Event('change'));
    },
  });
}

describe('appearance', () => {
  it('uses the configured scheme pair and follows system mode changes', () => {
    const dark = media();
    const lightTheme = { ...FIRST_PARTY_THEMES['uifn-light'], name: 'custom-light' };
    const darkTheme = { ...FIRST_PARTY_THEMES['uifn-dark'], name: 'custom-dark' };
    const appearance = createAppearance({
      scheme: { mode: 'system', light: 'light-option', dark: 'dark-option' },
      themes: { 'light-option': { theme: lightTheme }, 'dark-option': { theme: darkTheme } },
      environment: { matchMedia: (query) => query.includes('color-scheme') ? dark : media() },
    });
    const listener = vi.fn();
    const unsubscribe = appearance.subscribe(listener);

    const initial = appearance.getSnapshot();
    expect(initial).toMatchObject({ themeId: 'light-option', theme: lightTheme, resolvedMode: 'light' });
    dark.set(false);
    expect(appearance.getSnapshot()).toBe(initial);
    expect(listener).not.toHaveBeenCalled();
    dark.set(true);
    const next = appearance.getSnapshot();
    expect(next).toMatchObject({ themeId: 'dark-option', theme: darkTheme, resolvedMode: 'dark' });
    expect(listener.mock.lastCall?.[0]).toBe(next);
    unsubscribe();
    dark.set(false);
    expect(listener).toHaveBeenCalledTimes(1);

    const second = vi.fn();
    appearance.subscribe(second);
    appearance.destroy();
    appearance.destroy();
    dark.set(true);
    expect(second).not.toHaveBeenCalled();
  });

  it('selects a requested mode on the server with stable defaults', () => {
    const appearance = createAppearance({ scheme: { mode: 'dark' }, density: 'compact', direction: 'rtl' });
    expect(appearance.getSnapshot()).toMatchObject({
      resolvedMode: 'dark', themeId: 'uifn-dark', density: 'compact', direction: 'rtl', size: 1,
      shape: 'soft', contrast: 'standard', forcedColors: false, reducedMotion: false, fallbacks: [],
    });
    expect(createAppearance().getSnapshot().themeId).toBe('uifn-light');
  });

  it('refreshes the snapshot when a read-only media query changes', () => {
    let matches = false;
    const query = { get matches() { return matches; } };
    const appearance = createAppearance({
      environment: { matchMedia: (input) => input.includes('color-scheme') ? query : { matches: false } },
    });
    const light = appearance.getSnapshot();
    matches = true;
    const dark = appearance.getSnapshot();
    expect(dark.resolvedMode).toBe('dark');
    expect(dark).not.toBe(light);
    expect(appearance.getSnapshot()).toBe(dark);
  });

  it('disposes each subscription independently when they share a callback', () => {
    const dark = media();
    const appearance = createAppearance({
      environment: { matchMedia: (query) => query.includes('color-scheme') ? dark : media() },
    });
    const listener = vi.fn();
    const first = appearance.subscribe(listener);
    const second = appearance.subscribe(listener);
    dark.set(true);
    expect(listener).toHaveBeenCalledTimes(2);
    first();
    dark.set(false);
    expect(listener).toHaveBeenCalledTimes(3);
    second();
    appearance.subscribe(listener);
    first();
    second();
    dark.set(true);
    expect(listener).toHaveBeenCalledTimes(4);
    appearance.destroy();
  });

  it('uses a complete legacy media-listener pair when the modern pair is incomplete', () => {
    const query = {
      matches: false,
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    };
    const appearance = createAppearance({ environment: { matchMedia: () => query } });
    appearance.destroy();
    expect(query.addEventListener).not.toHaveBeenCalled();
    expect(query.addListener).toHaveBeenCalledTimes(1);
    expect(query.removeListener).toHaveBeenCalledWith(query.addListener.mock.lastCall?.[0]);
  });

  it('preserves modern-first change delivery for the existing preference controller', () => {
    const query = {
      matches: false,
      addEventListener: vi.fn<['change', () => void], void>(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    };
    const controller = createThemePreferenceController({ environment: { matchMedia: () => query } });
    const listener = vi.fn();
    controller.subscribe(listener);
    const emit = query.addEventListener.mock.calls[0]![1];
    query.matches = true;
    emit();
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ resolvedMode: 'dark' }));
    expect(query.addListener).not.toHaveBeenCalled();
    controller.destroy();
    expect(query.removeListener).toHaveBeenCalledWith(emit);
  });

  it('detaches registered queries if a subsequent media registration fails', () => {
    const dark = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const failure = new Error('test-media-registration-failed');
    const broken = { matches: false, addEventListener: () => { throw failure; } };
    expect(() => createAppearance({
      environment: { matchMedia: (query) => query.includes('color-scheme') ? dark : broken },
    })).toThrow(failure);
    expect(dark.removeEventListener).toHaveBeenCalledWith('change', dark.addEventListener.mock.calls[0]![1]);
  });

  it('preserves updates for preference queries that only provide registration', () => {
    const query = { matches: false, addEventListener: vi.fn<['change', () => void], void>() };
    const controller = createThemePreferenceController({ environment: { matchMedia: () => query } });
    const listener = vi.fn();
    controller.subscribe(listener);
    const emit = query.addEventListener.mock.calls[0]![1];
    query.matches = true;
    emit();
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ resolvedMode: 'dark' }));
    controller.destroy();
    emit();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['addEventListener', 'removeListener'],
    ['addListener', 'removeEventListener'],
  ])('cleans up a query that pairs %s with %s', (addMethod, removeMethod) => {
    const add = vi.fn();
    const remove = vi.fn();
    const query = { matches: false, [addMethod]: add, [removeMethod]: remove };
    const controller = createThemePreferenceController({ environment: { matchMedia: () => query } });
    expect(add).toHaveBeenCalledTimes(1);
    controller.destroy();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0]?.at(-1)).toBe(add.mock.calls[0]?.at(-1));
  });

  it('handles a null preference environment from an untyped caller', () => {
    const options = { environment: null } as unknown as CreateThemePreferenceOptions;
    expect(createThemePreferenceController(options).getSnapshot().resolvedMode).toBe('light');
  });

  it('selects a high-contrast variant when requested or forced colours are active', () => {
    const forced = media();
    const reduced = media();
    const appearance = createAppearance({
      scheme: { mode: 'dark' },
      environment: { matchMedia: (query) => query.includes('forced-colors') ? forced : query.includes('reduced') ? reduced : media() },
    });
    expect(appearance.getSnapshot().theme.name).toBe('uifn-dark');
    forced.set(true);
    reduced.set(true);
    expect(appearance.getSnapshot()).toMatchObject({
      forcedColors: true, reducedMotion: true, contrast: 'more', theme: { name: 'uifn-high-contrast-dark' },
    });
    expect(appearance.value.contrast).toBe('standard');
    expect(createAppearance({ contrast: 'more' }).getSnapshot().theme.name).toBe('uifn-high-contrast-light');
  });

  it.each([false, true])('publishes nested media changes in order when a subscriber throws: %s', (throws) => {
    const dark = { matches: false, addEventListener: vi.fn<['change', () => void], void>() };
    const forced = media();
    const error = new Error('test-subscriber-error');
    const appearance = createAppearance({
      environment: { matchMedia: (query) => query.includes('color-scheme') ? dark : query.includes('forced-colors') ? forced : media() },
    });
    const lateListener = vi.fn();
    let toggled = false;
    appearance.subscribe(() => {
      if (toggled) return;
      toggled = true;
      forced.set(true);
      forced.set(false);
      appearance.subscribe(lateListener);
      if (throws) throw error;
    });
    const themes: string[] = [];
    appearance.subscribe(({ theme }) => themes.push(theme.name));
    dark.matches = true;
    const emit = dark.addEventListener.mock.calls[0]![1];
    if (throws) expect(emit).toThrow(error);
    else emit();
    expect(themes).toEqual(['uifn-dark', 'uifn-high-contrast-dark', 'uifn-dark']);
    expect(lateListener).not.toHaveBeenCalled();
    forced.set(true);
    expect(lateListener).toHaveBeenCalledWith(expect.objectContaining({ forcedColors: true }));
  });

  it('reports the effective contrast when a system mode lacks a paired variant', () => {
    const dark = media();
    const theme = { ...FIRST_PARTY_THEMES['uifn-light'], name: 'custom' };
    const appearance = createAppearance({
      scheme: { light: 'custom' }, contrast: 'more', themes: { custom: { theme } },
      environment: { matchMedia: (query) => query.includes('color-scheme') ? dark : media() },
    });
    expect(appearance.value.contrast).toBe('more');
    expect(appearance.getSnapshot()).toMatchObject({
      theme, contrast: 'standard', fallbacks: [{ axis: 'contrast', requested: 'more', resolved: 'standard' }],
    });
    dark.set(true);
    expect(appearance.getSnapshot()).toMatchObject({
      theme: { name: 'uifn-high-contrast-dark' }, contrast: 'more', fallbacks: [],
    });
  });

  it('keeps system forced colors separate from a requested contrast fallback', () => {
    const forced = media();
    forced.set(true);
    const appearance = createAppearance({
      scheme: { light: 'custom' },
      themes: { custom: { theme: FIRST_PARTY_THEMES['uifn-light'] } },
      environment: { matchMedia: (query) => query.includes('forced-colors') ? forced : media() },
    });
    expect(appearance.value.contrast).toBe('standard');
    expect(appearance.getSnapshot()).toMatchObject({
      contrast: 'standard', forcedColors: true, fallbacks: [],
    });
  });

  it('owns the published theme and keeps its variables consistent with its tokens', () => {
    const theme = structuredClone(FIRST_PARTY_THEMES['uifn-light']);
    const { theme: published, vars } = createAppearance({
      scheme: { light: 'custom' }, themes: { custom: { theme } },
    }).getSnapshot();
    Object.assign(theme.tokens.radius, { sm: { $type: 'dimension', $value: '999px' } });
    expect(published.tokens.radius).not.toBe(theme.tokens.radius);
    expect(Object.isFrozen(published.tokens.radius)).toBe(true);
    expect(published.tokens.radius).toMatchObject({ sm: { $value: vars['--uifn-radius-sm'] } });
  });

  it.each(['standard', 'high-contrast'])('rejects an invalid reachable %s theme before a media change', (variant) => {
    const theme = structuredClone(FIRST_PARTY_THEMES['uifn-dark']);
    Object.assign(theme.tokens.radius, { md: { $type: 'dimension', $value: '{radius.sm}' } });
    const dark = variant === 'standard'
      ? { theme }
      : { theme: FIRST_PARTY_THEMES['uifn-dark'], highContrast: theme };
    expect(() => createAppearance({
      scheme: { dark: 'custom' },
      themes: { custom: dark },
    })).toThrowError(expect.objectContaining({ code: 'UIFN_TOKEN_REFERENCE_FALLBACK_MISSING' }));
  });

  it('resolves referenced tokens for CSS and provides a shell gap for a theme without spacing', () => {
    const theme = structuredClone(FIRST_PARTY_THEMES['uifn-light']);
    delete theme.tokens.space;
    Object.assign(theme.tokens.radius, {
      md: { $type: 'dimension', $value: '{radius.sm}', $extensions: { uifn: { fallbackValue: '4px' } } },
    });
    const { vars } = createAppearance({ scheme: { light: 'custom' }, themes: { custom: { theme } } }).getSnapshot();
    expect(vars['--uifn-radius-md']).toBe(vars['--uifn-radius-sm']);
    expect(vars['--uifn-space-3']).toBeUndefined();
    expect(vars['--uifn-shape-shell-gap']).toBe('var(--uifn-space-3, .75rem)');
  });

  it.each([
    ['square', '0', '0', '0', 'var(--uifn-space-2, .5rem)'],
    ['soft', 'var(--uifn-radius-md)', 'var(--uifn-radius-lg)', 'var(--uifn-radius-sm)', 'var(--uifn-space-3, .75rem)'],
    ['round', 'var(--uifn-radius-full)', 'var(--uifn-radius-xl)', 'var(--uifn-radius-full)', 'var(--uifn-space-4, 1rem)'],
  ])('resolves all four properties for the %s preset', (shape, control, panel, tab, gap) => {
    expect(createAppearance({ shape }).getSnapshot().vars).toMatchObject({
      '--uifn-shape-control-radius': control,
      '--uifn-shape-panel-radius': panel,
      '--uifn-shape-tab-radius': tab,
      '--uifn-shape-shell-gap': gap,
    });
  });

  it('accepts app shape and typeface presets and leaves the underlying theme intact', () => {
    const shape: AppearanceShape = {
      '--uifn-shape-control-radius': '1px',
      '--uifn-shape-panel-radius': '2px',
      '--uifn-shape-tab-radius': '3px',
      '--uifn-shape-shell-gap': '4px',
    };
    const appearance = createAppearance({
      shape: 'custom', shapes: { custom: shape },
      typeface: 'example', typefaces: [{ id: 'example', label: 'Example', family: 'Example Sans', mono: 'Example Mono' }],
    });
    expect(appearance.getSnapshot().vars).toMatchObject({
      ...shape,
      '--uifn-typography-family-sans': 'Example Sans',
      '--uifn-typography-family-mono': 'Example Mono',
    });
    expect(createAppearance().getSnapshot().vars['--uifn-typography-family-sans']).not.toBe('Example Sans');
  });

  it.each(APPEARANCE_SIZES)('uses size %s as a CSS scale factor', (size) => {
    const snapshot = createAppearance({ size }).getSnapshot();
    expect(snapshot.size).toBe(size);
    expect(snapshot.vars['--uifn-size-scale']).toBe(String(size));
  });

  it('reports invalid enum and size values supplied by an untyped caller', () => {
    const options = { scheme: { mode: 'auto' }, size: 1.5, shape: 42 } as unknown as CreateAppearanceOptions;
    const appearance = createAppearance(options);
    const snapshot = appearance.getSnapshot();
    expect(appearance.value.shape).toBe('42');
    expect(snapshot).toMatchObject({ scheme: { mode: 'system' }, resolvedMode: 'light', size: 1 });
    expect(snapshot.fallbacks).toEqual([
      { axis: 'scheme.mode', requested: 'auto', resolved: 'system' },
      { axis: 'size', requested: '1.5', resolved: '1' },
      { axis: 'shape', requested: '42', resolved: 'soft' },
    ]);
  });

  it('reports malformed IDs even when their coerced form names a registered theme', () => {
    const options = {
      scheme: { light: ['custom'] },
      themes: { custom: { theme: FIRST_PARTY_THEMES['uifn-dark'] } },
    } as unknown as CreateAppearanceOptions;
    expect(createAppearance(options).getSnapshot()).toMatchObject({
      themeId: 'uifn-light',
      fallbacks: [{ axis: 'scheme.light', requested: '[object Array]', resolved: 'uifn-light' }],
    });
  });
  it('reports removed IDs and uses registered defaults before built-ins', () => {
    const theme = { ...FIRST_PARTY_THEMES['uifn-light'], name: 'app-light' };
    const appearance = createAppearance({
      scheme: { light: 'removed-light', dark: 'removed-dark' },
      themes: { fallback: { theme } },
      typeface: 'removed-face',
      shape: 'removed-shape',
      typefaces: [{ id: 'app-face', label: 'App', family: 'App Sans' }],
      defaults: { scheme: { light: 'fallback' }, shape: 'round', typeface: 'app-face' },
    });
    const resolved = appearance.getSnapshot();
    expect(resolved).toMatchObject({ theme, shape: 'round', typeface: 'app-face' });
    expect(resolved.vars['--uifn-typography-family-sans']).toBe('App Sans');
    expect(resolved.vars['--uifn-typography-family-mono'])
      .toBe(createAppearance().getSnapshot().vars['--uifn-typography-family-mono']);
    expect(resolved.fallbacks).toEqual([
      { axis: 'scheme.light', requested: 'removed-light', resolved: 'fallback' },
      { axis: 'scheme.dark', requested: 'removed-dark', resolved: 'uifn-dark' },
      { axis: 'shape', requested: 'removed-shape', resolved: 'round' },
      { axis: 'typeface', requested: 'removed-face', resolved: 'app-face' },
    ]);
    expect(appearance.value.typeface).toBe('removed-face');
    expect(createAppearance({ typeface: 'unknown' }).getSnapshot().fallbacks).toEqual([
      { axis: 'typeface', requested: 'unknown', resolved: null },
    ]);
  });

  it('reports explicit null IDs from persisted appearance values', () => {
    const options = { scheme: { light: null }, shape: null, typeface: null } as unknown as CreateAppearanceOptions;
    const snapshot = createAppearance(options).getSnapshot();
    expect(snapshot.fallbacks).toEqual([
      { axis: 'scheme.light', requested: 'null', resolved: 'uifn-light' },
      { axis: 'shape', requested: 'null', resolved: 'soft' },
      { axis: 'typeface', requested: 'null', resolved: null },
    ]);
  });

  it('uses built-ins when an app default is unregistered and no user choice was supplied', () => {
    const { value, getSnapshot } = createAppearance({
      defaults: { scheme: { light: 'missing' }, shape: 'missing', typeface: 'missing' },
    });
    expect(value).toMatchObject({ scheme: { light: 'uifn-light' }, shape: 'soft' });
    expect(value.typeface).toBeUndefined();
    expect(getSnapshot().fallbacks).toEqual([]);
  });
});

describe('appearance registry', () => {
  it('keeps the built-in registries internal', async () => {
    const entry = await import('../index');
    expect('createAppearanceRegistry' in entry).toBe(false);
  });
});
