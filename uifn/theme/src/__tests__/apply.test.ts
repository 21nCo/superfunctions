// @vitest-environment jsdom

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  appearanceBootScript,
  appearanceBootScriptHash,
  applyAppearance,
  createAppearance,
  createLocalStorageProfileStorage,
  createProfileStore,
  definePolicy,
  FIRST_PARTY_THEMES,
} from '../index';

const product = {
  themes: { 'test-night': { theme: { ...FIRST_PARTY_THEMES['uifn-dark'], name: 'test-product-night' } } },
  typefaces: [{ id: 'test-font', label: 'Test Font', family: 'Test Sans, sans-serif', mono: 'Test Mono, monospace' }],
};
const root = document.documentElement;

function storeAppearance(appearance: unknown, key = APPEARANCE_PROFILE_STORAGE_KEY): void {
  localStorage.setItem(key, JSON.stringify({
    schemaVersion: 1,
    activeId: 'test-active',
    profiles: [
      { id: 'test-inactive', name: 'Day', updatedAt: '2026-01-01T00:00:00.000Z', appearance: { scheme: { mode: 'light' } } },
      { id: 'test-active', name: 'Night', updatedAt: '2026-01-01T00:00:00.000Z', appearance },
    ],
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  for (const name of root.getAttributeNames()) root.removeAttribute(name);
});

describe('applying an appearance to the document', () => {
  it('uses the rendered theme name and restores previous attributes and inline declarations on undo', () => {
    root.setAttribute('data-uifn-theme', 'test-original');
    root.setAttribute('data-uifn-typeface', '');
    root.dir = 'ltr';
    root.style.setProperty('--uifn-shape-control-radius', '6px', 'important');
    root.style.setProperty('display', 'grid');
    const controller = createAppearance({
      ...product, scheme: { mode: 'dark', dark: 'test-night' }, shape: 'square',
      typeface: 'test-font', size: 1.125, density: 'compact', direction: 'rtl',
    });
    const resolved = controller.getSnapshot();
    const undo = applyAppearance(root, resolved);
    expect(root.getAttribute('data-uifn-theme')).toBe('test-product-night');
    expect(root.getAttribute('data-uifn-shape')).toBe('square');
    expect(root.getAttribute('data-uifn-density')).toBe('compact');
    expect(root.getAttribute('data-uifn-typeface')).toBe('test-font');
    expect(root.getAttribute('data-uifn-size')).toBe('1.125');
    expect(root.dir).toBe('rtl');
    expect(root.style.getPropertyValue('--uifn-color-surface-canvas')).toBe(resolved.vars['--uifn-color-surface-canvas']);
    expect(root.style.getPropertyValue('--uifn-shape-control-radius')).toBe('0');
    expect(root.style.getPropertyValue('--uifn-typography-family-sans')).toBe('Test Sans, sans-serif');
    expect(root.style.getPropertyValue('--uifn-size-scale')).toBe('1.125');
    undo();
    expect(root.getAttribute('data-uifn-theme')).toBe('test-original');
    expect(root.hasAttribute('data-uifn-shape')).toBe(false);
    expect(root.hasAttribute('data-uifn-density')).toBe(false);
    expect(root.getAttribute('data-uifn-typeface')).toBe('');
    expect(root.hasAttribute('data-uifn-size')).toBe(false);
    expect(root.dir).toBe('ltr');
    expect(root.style.getPropertyValue('--uifn-shape-control-radius')).toBe('6px');
    expect(root.style.getPropertyPriority('--uifn-shape-control-radius')).toBe('important');
    expect(root.style.getPropertyValue('--uifn-size-scale')).toBe('');
    expect(root.style.getPropertyValue('display')).toBe('grid');
    root.dir = 'rtl';
    undo();
    expect(root.dir).toBe('rtl');
    controller.destroy();
  });

  it('removes an originally absent style attribute and preserves subsequent unrelated declarations', () => {
    const controller = createAppearance();
    const resolved = controller.getSnapshot();
    expect(root.matches('[style]')).toBe(false);
    applyAppearance(root, resolved)();
    expect(root.matches('[style]')).toBe(false);
    const undo = applyAppearance(root, resolved);
    root.style.setProperty('display', 'grid');
    undo();
    expect(root.style.getPropertyValue('display')).toBe('grid');
    controller.destroy();
  });

  it('applies the coarse control override and restores a prior inline priority', () => {
    const query = new EventTarget() as EventTarget & { matches: boolean };
    query.matches = true;
    vi.stubGlobal('matchMedia', (feature: string) => feature === '(pointer: coarse)' ? query : undefined);
    const key = '--uifn-control-size-md';
    root.style.setProperty(key, '1rem', 'important');
    const theme = structuredClone(FIRST_PARTY_THEMES['uifn-light']);
    theme.name = 'test-coarse';
    theme.tokens.control = { coarseSize: { md: { $type: 'dimension', $value: '2.75rem' } } };
    const controller = createAppearance({
      scheme: { mode: 'light', light: theme.name },
      themes: { [theme.name]: { theme } },
    });

    const undo = applyAppearance(root, controller.getSnapshot());
    expect(root.style.getPropertyValue(key)).toBe('2.75rem');
    query.matches = false;
    query.dispatchEvent(new Event('change'));
    expect(root.style.getPropertyValue(key)).toBe('1rem');
    expect(root.style.getPropertyPriority(key)).toBe('important');
    query.matches = true;
    query.dispatchEvent(new Event('change'));
    expect(root.style.getPropertyValue(key)).toBe('2.75rem');
    undo();
    expect(root.style.getPropertyValue(key)).toBe('1rem');
    expect(root.style.getPropertyPriority(key)).toBe('important');
    controller.destroy();
  });
});

describe('inline appearance boot script', () => {
  it('loads the dark selection written by the public profile store', () => {
    const store = createProfileStore(createLocalStorageProfileStorage(), { createId: () => 'test-night-profile' });
    const controller = createAppearance({ scheme: { mode: 'dark' } });
    store.select(store.save('Night', controller.value).id);
    window.eval(appearanceBootScript());
    expect(root.getAttribute('data-uifn-theme')).toBe('uifn-dark');
    controller.destroy();
  });

  it('applies the active saved appearance and matches policy and system choices in the DOM', () => {
    const storageKey = 'test-appearance';
    const policy = definePolicy({
      'scheme.dark': { mode: 'fixed', value: 'test-night' },
      density: { mode: 'fixed', value: 'compact' },
    }, product);
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('color-scheme') }));
    storeAppearance({ scheme: { mode: 'system', dark: 'uifn-dark' }, shape: 'round', typeface: 'test-font', size: 1.125, density: 'spacious', direction: 'rtl' }, storageKey);
    const script = appearanceBootScript({ policy, ...product, storageKey });
    window.eval(script);
    expect(root.getAttribute('data-uifn-theme')).toBe('test-product-night');
    expect(root.getAttribute('data-uifn-shape')).toBe('round');
    expect(root.getAttribute('data-uifn-density')).toBe('compact');
    expect(root.getAttribute('data-uifn-typeface')).toBe('test-font');
    expect(root.getAttribute('data-uifn-size')).toBe('1.125');
    expect(root.dir).toBe('rtl');
  });

  it('uses allowed fallbacks for invalid settings and keeps valid saved choices', () => {
    const injected = '</script><script>test-untrusted</script>';
    storeAppearance({ scheme: { mode: 'dark', dark: injected }, shape: injected, size: '1.125', density: 'compact', typeface: injected, direction: injected, contrast: 'more' });
    window.eval(appearanceBootScript());
    expect(root.getAttribute('data-uifn-theme')).toBe('uifn-high-contrast-dark');
    expect(root.getAttribute('data-uifn-shape')).toBe('soft');
    expect(root.getAttribute('data-uifn-density')).toBe('compact');
    expect(root.hasAttribute('data-uifn-typeface')).toBe(false);
    expect(root.getAttribute('data-uifn-size')).toBe('1');
    expect(root.dir).toBe('ltr');
    expect(root.outerHTML).not.toContain('test-untrusted');
  });

  it.each([['test-removed-shape', 'soft'], ['square', 'round']])('boots %s with the runtime repair and policy precedence', (shape, expected) => {
    const policy = definePolicy({ shape: { mode: 'editable', options: ['soft', 'round'], default: 'round' } });
    storeAppearance({ scheme: { mode: 'dark' }, shape });
    window.eval(appearanceBootScript({ policy }));
    expect(root.getAttribute('data-uifn-shape')).toBe(expected);
  });

  it('uses the configured default typeface when the policy fixes the choice to undefined', () => {
    const policy = definePolicy({ typeface: { mode: 'fixed', value: undefined } }, { typefaces: product.typefaces });
    storeAppearance({ typeface: 'test-untrusted-font' });
    window.eval(appearanceBootScript({ typefaces: product.typefaces, defaults: { typeface: 'test-font' }, policy }));
    expect(root.getAttribute('data-uifn-typeface')).toBe('test-font');
  });

  it.each([
    '{',
    '{"activeId":"test-missing","profiles":[]}',
    '{"profiles":[null]}',
    '{"activeId":"test-invalid","profiles":[{"id":"test-invalid","name":" ","appearance":{"scheme":{"mode":"dark"}}}]}',
  ])('keeps server attributes with unusable stored data %s', raw => {
    localStorage.setItem(APPEARANCE_PROFILE_STORAGE_KEY, raw);
    root.setAttribute('data-uifn-theme', 'test-server');
    root.dir = 'rtl';
    expect(() => window.eval(appearanceBootScript())).not.toThrow();
    expect(root.getAttribute('data-uifn-theme')).toBe('test-server');
    expect(root.dir).toBe('rtl');
  });

  it('preserves server attributes when storage is denied or the preference query throws', () => {
    storeAppearance({ scheme: { mode: 'system' } });
    root.setAttribute('data-uifn-theme', 'test-server');
    vi.stubGlobal('matchMedia', () => { throw new Error('test-media-error'); });
    expect(() => window.eval(appearanceBootScript())).not.toThrow();
    expect(root.getAttribute('data-uifn-theme')).toBe('test-server');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('test-storage-denied'); });
    expect(() => window.eval(appearanceBootScript())).not.toThrow();
    expect(root.getAttribute('data-uifn-theme')).toBe('test-server');
  });

  it.each([[null], [[]], ['test-invalid-appearance']])('keeps the server theme when the active appearance is %j', appearance => {
    storeAppearance(appearance);
    root.setAttribute('data-uifn-theme', 'uifn-light');
    const matchMedia = vi.fn(() => ({ matches: true }));
    vi.stubGlobal('matchMedia', matchMedia);
    window.eval(appearanceBootScript());
    expect(root.getAttribute('data-uifn-theme')).toBe('uifn-light');
    expect(matchMedia).not.toHaveBeenCalled();
  });

  it.each([1, 2, '1', undefined])('leaves the server theme for unusable version-%j selections', schemaVersion => {
    const first = { id: 'test-first-id', name: 'Night', appearance: { scheme: { mode: 'light' } } };
    const last = schemaVersion === 1
      ? { id: 'test-active-id', name: ' night ', appearance: { scheme: { mode: 'dark' } } }
      : { id: 'test-active-id', name: 'Other', appearance: { scheme: { mode: 'dark' } } };
    localStorage.setItem(APPEARANCE_PROFILE_STORAGE_KEY, JSON.stringify({ schemaVersion, profiles: [first, last], activeId: last.id }));
    root.setAttribute('data-uifn-theme', 'test-server');
    window.eval(appearanceBootScript());
    expect(root.getAttribute('data-uifn-theme')).toBe('test-server');
  });

  it('escapes inline configuration, fits the byte budget and hashes the exact emitted text', () => {
    const script = appearanceBootScript({ storageKey: 'test-</script>-é-\u2028' });
    expect(script).not.toMatch(/<\/script|\u2028/i);
    expect(new TextEncoder().encode(script).length).toBeLessThan(1500);
    expect(appearanceBootScriptHash(script)).toBe(`'sha256-${createHash('sha256').update(script).digest('base64')}'`);
    expect(appearanceBootScriptHash(`${script}\n`)).not.toBe(appearanceBootScriptHash(script));
    expect(() => appearanceBootScript({ storageKey: 'test-'.repeat(400) })).toThrow(RangeError);
  });
});
