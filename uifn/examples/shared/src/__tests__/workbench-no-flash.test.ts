import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  appearanceBootScript,
  createLocalStorageProfileStorage,
  createProfileStore,
  definePolicy,
  getTheme,
  parseAppearance,
  themeToVars,
} from '@uifn/theme';
import { activateCatalogUi, resolveCatalogTheme } from '../catalog-presentation.js';
import { saveCatalogMode } from '../catalog-theme.js';
import { WORKBENCH_APPEARANCE_REGISTRY, createWorkbenchAppearanceStore } from '../workbench-appearance.js';
import { syncRootTheme, workbenchBootScript, workbenchFirstPaintCss } from '../workbench-head.js';

const LEGACY_KEY = 'uifn-catalog-theme';
const workbench = fileURLToPath(new URL('../../../svelte-workbench/', import.meta.url));

let stored: Map<string, string>;
let deviceDark: boolean;
let attributes: Map<string, string>;

beforeEach(() => {
  stored = new Map();
  deviceDark = false;
  attributes = new Map();
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
  const matchMedia = (query: string) => ({
    matches: deviceDark && query.includes('color-scheme'),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('window', { localStorage, matchMedia, location: { search: '' } });
  vi.stubGlobal('document', {
    documentElement: {
      dataset: {},
      hasAttribute: (name: string) => attributes.has(name),
      setAttribute: (name: string, value: unknown) => { attributes.set(name, String(value)); },
      removeAttribute: (name: string) => { attributes.delete(name); },
      set dir(value: string) { attributes.set('dir', value); },
    },
    querySelector: () => ({ content: '' }),
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

const runBootScript = () => { new Function(workbenchBootScript())(); };
const storedAppearance = () => createWorkbenchAppearanceStore().load();

describe('Svelte workbench head', () => {
  async function transformedHead(): Promise<string> {
    // The workbench has its own Vite version, so its config is loaded with that one.
    const viteEntry = createRequire(`${workbench}package.json`).resolve('vite/package.json');
    const { createServer } = await import(pathToFileURL(viteEntry.replace(/package\.json$/, 'dist/node/index.js')).href);
    vi.unstubAllGlobals();
    const server = await createServer({
      root: workbench,
      configFile: `${workbench}vite.config.ts`,
      logLevel: 'error',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    });
    try {
      const html: string = await server.transformIndexHtml('/', readFileSync(`${workbench}index.html`, 'utf8'));
      return html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
    } finally {
      await server.close();
    }
  }

  it('runs the boot script before every stylesheet and module script', async () => {
    const head = await transformedHead();
    const expected = appearanceBootScript({
      ...WORKBENCH_APPEARANCE_REGISTRY,
      policy: definePolicy({}, WORKBENCH_APPEARANCE_REGISTRY),
    });
    const firstScript = head.search(/<script\b/i);
    expect(head.slice(firstScript).startsWith(`<script>${workbenchBootScript()}</script>`)).toBe(true);
    expect(workbenchBootScript()).toContain(expected);

    const firstModule = head.search(/<script[^>]*type="module"/i);
    const firstPaint = head.indexOf(`<style>${workbenchFirstPaintCss()}</style>`);
    expect(firstModule).toBeGreaterThan(firstScript);
    expect(firstPaint).toBeGreaterThan(firstScript);
    expect(firstPaint).toBeLessThan(firstModule);
    expect(head.search(/<style\b|<link[^>]*stylesheet/)).toBe(firstPaint);
    expect(head.match(/<meta charset/gi)).toHaveLength(1);
    expect(head.search(/<meta charset/i)).toBeLessThan(firstScript);
  }, 60_000);

  it('has a first-paint rule for each dark theme, and none that changes a light one', () => {
    const css = workbenchFirstPaintCss();
    for (const name of ['uifn-dark', 'uifn-high-contrast-dark'] as const) {
      const canvas = themeToVars(getTheme(name))['--uifn-color-surface-canvas'];
      expect(css).toContain(`html[data-uifn-theme="${name}"]{color-scheme:dark;background:${canvas};`);
    }
    expect(css).not.toContain('light');
  });
});

describe('boot script on a stored workbench appearance', () => {
  it('applies the dark theme saved by the workbench store', () => {
    createWorkbenchAppearanceStore().save({ scheme: { mode: 'dark' } });
    runBootScript();
    expect(attributes.get('data-uifn-theme')).toBe('uifn-dark');
  });

  it.each(['dark', 'high-contrast-dark'])('applies a legacy %s preference until a readable profile takes over', (legacy) => {
    stored.set(LEGACY_KEY, legacy);
    runBootScript();
    expect(attributes.get('data-uifn-theme')).toBe(`uifn-${legacy}`);

    createWorkbenchAppearanceStore().save({ scheme: { mode: 'light' } });
    attributes.clear();
    runBootScript();
    expect(attributes.get('data-uifn-theme')).toBe('uifn-light');
  });

  it('applies a readable newer profile without changing its stored version or unknown fields', () => {
    const key = APPEARANCE_PROFILE_STORAGE_KEY;
    const newer = JSON.stringify({
      schemaVersion: 2,
      activeId: 'current',
      profiles: [
        null,
        { id: 'opaque', name: 'Current', appearance: { futureChoice: true } },
        { id: 'current', name: 'Current', appearance: { scheme: { mode: 'dark' }, futureChoice: true } },
      ],
    });
    stored.set(key, newer);
    stored.set(LEGACY_KEY, 'light');
    runBootScript();
    expect(attributes.get('data-uifn-theme')).toBe('uifn-dark');
    expect(resolveCatalogTheme('')).toBe('dark');
    expect(stored.get(key)).toBe(newer);
  });

  it.each([undefined, '{not json', '[]', '{"schemaVersion":1}'])('leaves the page alone when the store holds %s', (value) => {
    if (value !== undefined) stored.set(APPEARANCE_PROFILE_STORAGE_KEY, value);
    expect(runBootScript).not.toThrow();
    expect(attributes.size).toBe(0);
    expect(resolveCatalogTheme('')).toBe('light');
  });

  it('leaves the page alone when storage is unavailable', () => {
    const blocked = { get localStorage(): Storage { throw new Error('blocked'); } };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => blocked.localStorage });
    Object.defineProperty(window, 'localStorage', { get: () => blocked.localStorage });
    expect(runBootScript).not.toThrow();
    expect(attributes.size).toBe(0);
    expect(resolveCatalogTheme('')).toBe('light');
    expect(saveCatalogMode('dark')).toBe('dark');
  });

  it('hands <html> over to the page theme once the app runs', () => {
    createWorkbenchAppearanceStore().save({ scheme: { mode: 'dark' }, shape: 'round' });
    runBootScript();
    syncRootTheme('dark');
    expect(Object.fromEntries(attributes)).toEqual({ 'data-uifn-theme': 'dark' });
  });

  it('adds no theme to an <html> the boot script left alone', () => {
    syncRootTheme('dark');
    expect(attributes.size).toBe(0);
  });
});

describe('catalog theme', () => {
  it('takes the query, then the saved appearance, then the older catalog value, then the device', () => {
    expect(resolveCatalogTheme('')).toBe('light');
    deviceDark = true;
    expect(resolveCatalogTheme('')).toBe('dark');
    stored.set(LEGACY_KEY, 'light');
    expect(resolveCatalogTheme('')).toBe('light');
    createWorkbenchAppearanceStore().save({ scheme: { mode: 'dark', dark: 'uifn-high-contrast-dark' } });
    expect(resolveCatalogTheme('')).toBe('high-contrast-dark');
    expect(resolveCatalogTheme('?theme=light')).toBe('light');
  });

  it.each(['{not json', '[]', '{"schemaVersion":1}'])('keeps the older catalog value when the store holds %s', (value) => {
    deviceDark = true;
    stored.set(APPEARANCE_PROFILE_STORAGE_KEY, value);
    stored.set(LEGACY_KEY, 'light');
    expect(resolveCatalogTheme('')).toBe('light');
  });

  it.each(['null', '[]', '"dark"'])('keeps the older catalog value when the active appearance is %s', (appearance) => {
    deviceDark = true;
    stored.set(LEGACY_KEY, 'light');
    const readable = '{"id":"other","name":"Other","appearance":{"scheme":{"mode":"dark"}},"updatedAt":"2026-01-01T00:00:00.000Z"}';
    const corrupt = `{"id":"example","name":"Example","appearance":${appearance},"updatedAt":"2026-01-01T00:00:00.000Z"}`;
    const storeWith = (activeId: string) => `{"schemaVersion":1,"activeId":"${activeId}","profiles":[${readable},${corrupt}]}`;
    stored.set(APPEARANCE_PROFILE_STORAGE_KEY, storeWith('example'));
    runBootScript();
    expect(attributes.size).toBe(0);
    expect(resolveCatalogTheme('')).toBe('light');
    expect(storedAppearance()).toEqual(parseAppearance('{}', WORKBENCH_APPEARANCE_REGISTRY).appearance);

    // The corrupted row does not stop another active profile from being used.
    stored.set(APPEARANCE_PROFILE_STORAGE_KEY, storeWith('other'));
    expect(resolveCatalogTheme('')).toBe('dark');
  });

  it('follows the device while the saved scheme is the system one', () => {
    stored.set(LEGACY_KEY, 'light');
    createWorkbenchAppearanceStore().save({ scheme: { mode: 'system' } });
    expect(resolveCatalogTheme('')).toBe('light');
    deviceDark = true;
    expect(resolveCatalogTheme('')).toBe('dark');
  });

  it('keeps the saved palettes and shape when an unknown field looks like an appearance repair', () => {
    const palettes = { light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' } as const;
    createWorkbenchAppearanceStore().save({ scheme: { ...palettes, mode: 'dark' }, shape: 'round' });
    const key = APPEARANCE_PROFILE_STORAGE_KEY;
    stored.set(key, JSON.stringify({ ...JSON.parse(stored.get(key)!), 'profiles[0].appearance': 'extra field' }));

    runBootScript();
    expect(attributes.get('data-uifn-theme')).toBe('uifn-high-contrast-dark');
    const loadedTheme = resolveCatalogTheme('');
    const toggledTheme = saveCatalogMode('light');
    expect(storedAppearance()).toMatchObject({ scheme: { ...palettes, mode: 'light' }, shape: 'round' });
    expect(loadedTheme).toBe('high-contrast-dark');
    expect(toggledTheme).toBe('high-contrast-light');
  });

  it('falls back when a repair-like field appears without a profiles array', () => {
    stored.set(APPEARANCE_PROFILE_STORAGE_KEY, '{"schemaVersion":1,"profiles[0].appearance":"extra field"}');
    stored.set(LEGACY_KEY, 'dark');

    expect(storedAppearance()).toEqual(parseAppearance('{}', WORKBENCH_APPEARANCE_REGISTRY).appearance);
    expect(resolveCatalogTheme('')).toBe('dark');
  });

  it('saves only the mode from the toggle and shows the palette saved for it', () => {
    createWorkbenchAppearanceStore().save({
      scheme: { mode: 'light', light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' },
      shape: 'round',
    });
    let toggle = () => {};
    let label = '';
    const button = {
      dataset: {} as Record<string, string>,
      setAttribute: (_name: string, value: string) => { label = value; },
      querySelector: () => null,
      addEventListener: (_type: string, listener: () => void) => { toggle = listener; },
    };
    const shell = {
      dataset: {} as Record<string, string>,
      style: { setProperty: () => undefined },
      querySelector: () => button,
    };
    const scope = {
      querySelector: (selector: string) => ({ '.workbench-shell': shell, '[data-catalog-theme-toggle]': button })[selector] ?? null,
      querySelectorAll: () => [],
    };
    activateCatalogUi(scope as unknown as HTMLElement);
    expect(shell.dataset.uifnTheme).toBe('high-contrast-light');

    expect(label).toBe('Switch to dark theme');

    const family = { light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' };
    toggle();
    expect(shell.dataset.uifnTheme).toBe('high-contrast-dark');
    expect(label).toBe('Switch to light theme');
    expect(storedAppearance()).toMatchObject({ scheme: { mode: 'dark', ...family }, shape: 'round' });
    expect(resolveCatalogTheme('')).toBe('high-contrast-dark');
    toggle();
    expect(shell.dataset.uifnTheme).toBe('high-contrast-light');
    expect(storedAppearance()).toMatchObject({ scheme: { mode: 'light', ...family }, shape: 'round' });
    expect(stored.has(LEGACY_KEY)).toBe(false);
  });

  it('saves a first toggle over the defaults', () => {
    expect(saveCatalogMode('dark')).toBe('dark');
    const { appearance } = parseAppearance('{}', WORKBENCH_APPEARANCE_REGISTRY);
    expect(storedAppearance()).toEqual({ ...appearance, scheme: { ...appearance.scheme, mode: 'dark' } });
  });

  it('changes only the mode and selection of a renamed Workbench with unknown fields', () => {
    const key = APPEARANCE_PROFILE_STORAGE_KEY;
    createWorkbenchAppearanceStore().save({ scheme: { mode: 'light' }, shape: 'round' });
    const profiles = createProfileStore(createLocalStorageProfileStorage(), WORKBENCH_APPEARANCE_REGISTRY);
    profiles.rename('uifn-workbench', 'My Workbench');
    profiles.select(null);
    const envelope = JSON.parse(stored.get(key)!);
    const [workbench] = envelope.profiles;
    workbench.extraRowField = ['keep this'];
    workbench.appearance.extraAppearanceField = { keep: true };
    workbench.appearance.scheme.extraSchemeField = 'keep this too';
    envelope.extraEnvelopeField = { keep: 'yes' };
    stored.set(key, JSON.stringify(envelope));

    expect(saveCatalogMode('dark')).toBe('dark');

    workbench.appearance.scheme.mode = 'dark';
    expect(JSON.parse(stored.get(key)!)).toEqual({ ...envelope, activeId: workbench.id });
  });

  it.each(['one save', 'continual saves', 'newer schema'])(
    'preserves a profile updated by another page during the toggle: %s', (scenario) => {
      const key = APPEARANCE_PROFILE_STORAGE_KEY;
      createWorkbenchAppearanceStore().save({ scheme: { mode: 'light' }, shape: 'round' });
      const storage = createLocalStorageProfileStorage();
      const set = vi.fn(storage.set);
      let reads = 0;
      let latest = JSON.parse(stored.get(key)!);
      const toggle = createWorkbenchAppearanceStore({
        ...storage,
        set,
        get(readKey) {
          const snapshot = storage.get(readKey);
          reads += 1;
          if (reads === 1 || scenario === 'continual saves') {
            if (scenario === 'newer schema') latest.schemaVersion = 2;
            latest.profiles[0].appearance.shape = 'square';
            latest.extraEnvelopeField = reads;
            stored.set(readKey, JSON.stringify(latest));
          }
          return snapshot;
        },
      });

      expect(toggle.saveMode('dark').scheme?.mode).toBe('dark');

      const shouldWrite = scenario === 'one save';
      expect(set).toHaveBeenCalledTimes(shouldWrite ? 1 : 0);
      expect(reads).toBeLessThanOrEqual(5);
      if (shouldWrite) latest.profiles[0].appearance.scheme.mode = 'dark';
      expect(JSON.parse(stored.get(key)!)).toEqual(latest);
    },
  );

  it.each([null, 'other'])('preserves the inactive Workbench choices when the selected profile is %s', (activeId) => {
    const settings = createWorkbenchAppearanceStore();
    settings.save({
      scheme: { mode: 'light', light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' },
      shape: 'round', typeface: 'mono', density: 'compact', size: 1.125,
    });
    const saved = settings.active()!;
    const storage = createLocalStorageProfileStorage();
    const profiles = createProfileStore(storage, { ...WORKBENCH_APPEARANCE_REGISTRY, createId: () => 'other' });
    const other = profiles.save('Other', parseAppearance('{}', WORKBENCH_APPEARANCE_REGISTRY).appearance);
    profiles.select(activeId);

    expect(saveCatalogMode('dark')).toBe('high-contrast-dark');

    const updated = createProfileStore(storage, WORKBENCH_APPEARANCE_REGISTRY);
    expect(updated.active?.id).toBe('uifn-workbench');
    expect(updated.active?.appearance).toEqual({ ...saved, scheme: { ...saved.scheme, mode: 'dark' } });
    expect(updated.list().find(({ id }) => id === other.id)).toEqual(other);
  });
});
