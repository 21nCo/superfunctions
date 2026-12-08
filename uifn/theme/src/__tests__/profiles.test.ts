import { describe, expect, it, vi } from 'vitest';
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  createAppearance,
  createLocalStorageProfileStorage,
  createMemoryProfileStorage,
  createProfileStore,
  parseAppearance,
  serializeAppearance,
} from '../index';
import { FIRST_PARTY_THEMES } from '../provider';

const productRegistry = {
  themes: { 'test-brand': { theme: FIRST_PARTY_THEMES['uifn-light'] } },
  typefaces: [{ id: 'test-font', label: 'Test Font', family: 'Test Sans' }],
};
const defaultAppearance = createAppearance().value;
const night = createAppearance({ scheme: { mode: 'dark' }, density: 'compact' }).value;

describe('versioned appearance values', () => {
  it('round-trips the configured choices without storing rendered theme data', () => {
    const controller = createAppearance({
      ...productRegistry, scheme: { mode: 'light', light: 'test-brand' }, shape: 'round',
      typeface: 'test-font', size: 1.125, density: 'spacious', direction: 'rtl', contrast: 'more',
    });
    const requestedWithRenderData = { ...controller.getSnapshot(), ...controller.value };
    const serialized = serializeAppearance(requestedWithRenderData);
    expect(JSON.parse(serialized)).toEqual({ schemaVersion: 1, appearance: controller.value });
    expect(parseAppearance(serialized, productRegistry)).toEqual({ appearance: controller.value, repairs: [] });
    controller.destroy();
  });

  it('keeps usable fields from newer versions and reports removed, invalid and unknown choices', () => {
    const result = parseAppearance(JSON.stringify({
      schemaVersion: 2,
      future: true,
      appearance: {
        scheme: { mode: 'dark', light: 'test-removed-brand', future: true },
        shape: 'test-removed-shape', typeface: 'test-removed-font', size: 4, density: 'compact', future: [],
      },
    }), { ...productRegistry, defaults: { scheme: { light: 'test-brand' }, typeface: 'test-font' } });
    expect(result.appearance).toEqual({
      ...defaultAppearance, scheme: { mode: 'dark', light: 'test-brand', dark: 'uifn-dark' }, typeface: 'test-font', density: 'compact',
    });
    expect(result.repairs).toHaveLength(8);
    expect(result.repairs).toEqual(expect.arrayContaining([
      { path: 'schemaVersion', reason: 'unsupported-version' },
      { path: 'future', reason: 'unknown-field' },
      { path: 'appearance.future', reason: 'unknown-field' },
      { path: 'appearance.scheme.future', reason: 'unknown-field' },
      { path: 'appearance.scheme.light', reason: 'invalid-field' },
      { path: 'appearance.shape', reason: 'invalid-field' },
      { path: 'appearance.typeface', reason: 'invalid-field' },
      { path: 'appearance.size', reason: 'invalid-field' },
    ]));
  });

  it.each([
    ['{', 'appearance', 'invalid-json'],
    ['[]', 'appearance', 'invalid-field'],
    ['{"schemaVersion":1,"appearance":{"scheme":null}}', 'appearance.scheme', 'invalid-field'],
  ] as const)('falls back to defaults for %s', (input, path, reason) => {
    expect(parseAppearance(input)).toEqual({ appearance: defaultAppearance, repairs: [{ path, reason }] });
  });

  it('accepts an older unwrapped appearance', () => {
    expect(parseAppearance('{"scheme":{"mode":"dark"},"density":"compact"}')).toEqual({ appearance: night, repairs: [] });
  });
});

describe('appearance profile store', () => {
  it('saves, switches, renames and removes profiles across reloads', () => {
    const storage = createMemoryProfileStorage();
    const createId = vi.fn().mockReturnValueOnce('test-night-id').mockReturnValueOnce('test-day-id');
    const options = { createId, storageKey: 'test-product-appearance' };
    const store = createProfileStore(storage, options);
    const first = store.save('  Night ', night);
    const second = store.save('Day', defaultAppearance);
    expect(first).toMatchObject({ id: 'test-night-id', name: 'Night', appearance: night });
    expect(new Date(first.updatedAt).toISOString()).toBe(first.updatedAt);
    expect(store.active).toBeUndefined();
    expect(store.select(first.id)).toBe(first);
    expect(store.select(second.id)).toBe(second);
    expect(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)).toBeUndefined();
    const persisted = storage.get(options.storageKey)!;
    expect(persisted).toBe(JSON.stringify({ schemaVersion: 1, activeId: second.id, profiles: [first, second] }));

    const reloaded = createProfileStore(storage, options);
    expect(reloaded.list()).toEqual(store.list());
    expect(reloaded.active).toEqual(second);
    expect(reloaded.rename(second.id, '  For work ')).toMatchObject({ name: 'For work', appearance: defaultAppearance });
    expect(reloaded.active?.name).toBe('For work');
    expect(reloaded.select(null)).toBeUndefined();
    expect(createProfileStore(storage, options).active).toBeUndefined();
    reloaded.select(second.id);
    expect(reloaded.remove(second.id)).toBe(true);
    expect(reloaded.active).toBeUndefined();
    reloaded.remove(first.id);
    expect(storage.get(options.storageKey)).toBeUndefined();
  });

  it('validates trimmed names and rejects duplicate names and IDs without losing profiles', () => {
    const createId = vi.fn(() => 'test-profile-id');
    const store = createProfileStore(undefined, { createId });
    const profile = store.save('Night', night);
    expect(() => store.save(' night ', night)).toThrow('A profile already uses that name.');
    expect(() => store.save('   ', night)).toThrow('Enter a profile name.');
    expect(() => store.save('x'.repeat(61), night)).toThrow('Use 60 or fewer characters');
    expect(createId).toHaveBeenCalledTimes(1);
    expect(() => store.save('Day', defaultAppearance)).toThrow('A unique profile ID is required.');
    expect(store.rename(profile.id, 'NIGHT').name).toBe('NIGHT');
    expect(store.list()).toHaveLength(1);
  });

  it('reports repairs when loading a newer profile store without writing on read', () => {
    const storage = createMemoryProfileStorage();
    const stored = JSON.stringify({ schemaVersion: 2, activeId: 'test-night-id', profiles: [
      { id: 'test-night-id', name: 'Night', updatedAt: '2026-01-01T00:00:00.000Z', appearance: { scheme: { mode: 'dark' }, typeface: 'test-removed-font' }, future: true },
      { id: 'test-duplicate-id', name: 'night', appearance: {} },
    ] });
    storage.set(APPEARANCE_PROFILE_STORAGE_KEY, stored);
    const store = createProfileStore(storage);
    expect(store.active?.appearance).toMatchObject({ scheme: { mode: 'dark' }, typeface: undefined });
    expect(store.list()).toHaveLength(1);
    expect(store.repairs).toEqual(expect.arrayContaining([
      { path: 'schemaVersion', reason: 'unsupported-version' },
      { path: 'profiles[0].future', reason: 'unknown-field' },
      { path: 'profiles[0].appearance.typeface', reason: 'invalid-field' },
      { path: 'profiles[1]', reason: 'invalid-field' },
    ]));
    expect(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)).toBe(stored);
  });

  it('keeps the session usable when browser storage throws', () => {
    const blocked = () => { throw new Error('test-storage-blocked'); };
    const storage = createLocalStorageProfileStorage({ getItem: blocked, setItem: blocked, removeItem: blocked });
    const store = createProfileStore(storage, { createId: () => 'test-profile-id' });
    const profile = store.save('Night', night);
    expect(store.select(profile.id)).toBe(profile);
    expect(store.active?.appearance).toEqual(night);
    expect(store.remove(profile.id)).toBe(true);
    expect(store.active).toBeUndefined();
  });

  it('restores the selected profile through a working browser storage adapter', () => {
    const backing = createMemoryProfileStorage();
    const storage = createLocalStorageProfileStorage({
      getItem: key => backing.get(key) ?? null,
      setItem: backing.set,
      removeItem: backing.remove,
    });
    const store = createProfileStore(storage, { createId: () => 'test-profile-id' });
    const profile = store.save('Night', night);
    store.select(profile.id);
    expect(createProfileStore(storage).active).toEqual(profile);
  });

  it('opens an in-memory session when localStorage is missing', () => {
    vi.stubGlobal('localStorage', undefined);
    try {
      const store = createProfileStore(createLocalStorageProfileStorage(), { createId: () => 'test-profile-id' });
      expect(store.save('Night', night).appearance).toEqual(night);
      expect(store.list()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
