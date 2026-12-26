import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  appearanceBootScript,
  definePolicy,
  getTheme,
  parseAppearance,
  themeToVars,
} from '@uifn/theme';
import { activateCatalogUi, resolveCatalogTheme } from '../catalog-presentation.js';
import { saveCatalogTheme } from '../catalog-theme.js';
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
    const firstScript = head.search(/<script\b/);
    expect(head.slice(firstScript)).toMatch(/^<script>/);
    expect(head.slice(firstScript + '<script>'.length).startsWith(`${expected}</script>`)).toBe(true);

    const firstModule = head.search(/<script[^>]*type="module"/);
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
    expect(saveCatalogTheme('dark')).toBe(false);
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

  it('follows the device while the saved scheme is the system one', () => {
    stored.set(LEGACY_KEY, 'light');
    createWorkbenchAppearanceStore().save({ scheme: { mode: 'system' } });
    expect(resolveCatalogTheme('')).toBe('light');
    deviceDark = true;
    expect(resolveCatalogTheme('')).toBe('dark');
  });

  it('saves the toggle through the store and keeps the other choices', () => {
    createWorkbenchAppearanceStore().save({
      scheme: { mode: 'light', light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' },
      shape: 'round',
    });
    let toggle = () => {};
    const button = {
      dataset: {} as Record<string, string>,
      setAttribute: () => undefined,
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

    toggle();
    expect(shell.dataset.uifnTheme).toBe('dark');
    expect(storedAppearance()).toMatchObject({
      scheme: { mode: 'dark', light: 'uifn-high-contrast-light', dark: 'uifn-dark' },
      shape: 'round',
    });
    expect(resolveCatalogTheme('')).toBe('dark');
    toggle();
    expect(resolveCatalogTheme('')).toBe('light');
    expect(stored.has(LEGACY_KEY)).toBe(false);
  });

  it('saves a first toggle over the defaults', () => {
    expect(saveCatalogTheme('dark')).toBe(true);
    const { appearance } = parseAppearance('{}', WORKBENCH_APPEARANCE_REGISTRY);
    expect(storedAppearance()).toEqual({ ...appearance, scheme: { ...appearance.scheme, mode: 'dark' } });
  });
});
