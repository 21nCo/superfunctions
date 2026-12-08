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

  it.each(['test-legacy-metadata', { source: 'test-legacy-metadata' }])('accepts an older unwrapped appearance with %j', appearance => {
    const parsed = parseAppearance(JSON.stringify({ scheme: { mode: 'dark' }, density: 'compact', appearance }));
    expect(parsed).toEqual({ appearance: night, repairs: [{ path: 'appearance.appearance', reason: 'unknown-field' }] });
  });

  it('repairs an invalid legacy scheme without applying nested metadata', () => {
    const parsed = parseAppearance('{"scheme":null,"appearance":{"density":"compact"}}');
    expect(parsed).toEqual({ appearance: defaultAppearance, repairs: [
      { path: 'appearance.appearance', reason: 'unknown-field' },
      { path: 'appearance.scheme', reason: 'invalid-field' },
    ] });
  });

  it('ignores top-level settings when a versioned appearance is malformed', () => {
    const parsed = parseAppearance('{"schemaVersion":1,"appearance":null,"density":"compact"}');
    expect(parsed).toEqual({ appearance: defaultAppearance, repairs: [
      { path: 'density', reason: 'unknown-field' },
      { path: 'appearance', reason: 'invalid-field' },
    ] });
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
    expect(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)).toBeNull();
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
    expect(storage.get(options.storageKey)).toBeNull();
  });

  it('compares Unicode case equivalents while keeping accents significant', () => {
    let next = 0;
    const store = createProfileStore(undefined, { createId: () => `test-profile-${++next}` });
    const greek = store.save('Σ', night);
    expect(() => store.save('ς', night)).toThrow('A profile already uses that name.');
    store.save('Cafe', night);
    const accented = store.save('Café', night);
    expect(() => store.rename(accented.id, 'σ')).toThrow('A profile already uses that name.');
    expect(store.rename(greek.id, 'ς').name).toBe('ς');
  });

  it('generates a UUID when the Node runtime does not expose global Web Crypto', () => {
    vi.stubGlobal('crypto', undefined);
    try {
      const profile = createProfileStore().save('Night', night);
      expect(profile.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a name saved by the ID callback before inserting the outer profile', () => {
    const createId = vi.fn();
    const store = createProfileStore(undefined, { createId });
    createId.mockImplementationOnce(() => {
      store.save('night', night);
      return 'test-outer-id';
    }).mockReturnValue('test-inner-id');
    expect(() => store.save('Night', night)).toThrow('A profile already uses that name.');
    expect(store.list().map(profile => profile.id)).toEqual(['test-inner-id']);
  });

  it('rejects an ID taken while reading the submitted appearance', () => {
    const store = createProfileStore(undefined, { createId: () => 'test-shared-id' });
    const appearance = {
      ...night,
      get shape() {
        store.save('Inner', defaultAppearance);
        return night.shape;
      },
    };
    expect(() => store.save('Outer', appearance)).toThrow('A unique profile ID is required.');
    expect(store.list().map(profile => profile.name)).toEqual(['Inner']);
  });

  it('rejects an invalid ID before reading the submitted appearance', () => {
    const createId = vi.fn().mockReturnValueOnce('').mockReturnValue('test-inner-id');
    const store = createProfileStore(undefined, { createId });
    const appearance = {
      ...night,
      get shape() {
        store.save('Inner', defaultAppearance);
        return night.shape;
      },
    };
    expect(() => store.save('Outer', appearance)).toThrow('A unique profile ID is required.');
    expect(store.list()).toEqual([]);
    expect(createId).toHaveBeenCalledTimes(1);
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
    const stored = JSON.stringify({ schemaVersion: 2, activeId: 'test-night-id', future: 'test-root-metadata', profiles: [
      { id: 'test-night-id', name: 'Night', updatedAt: '2026-01-01T00:00:00.000Z', appearance: { scheme: { mode: 'dark' }, typeface: 'test-removed-font', future: true }, future: true },
      { futureProfile: 'test-opaque-row' },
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
    store.select('test-night-id');
    store.rename('test-night-id', ' Night ');
    expect(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)).toBe(stored);
    store.rename('test-night-id', 'Evening');
    expect(JSON.parse(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)!)).toMatchObject({
      schemaVersion: 2, future: 'test-root-metadata', profiles: [
        { name: 'Evening', appearance: { typeface: 'test-removed-font', future: true }, future: true },
        { futureProfile: 'test-opaque-row' },
      ],
    });
    expect(createProfileStore(storage).list()).toHaveLength(1);
  });

  it('preserves an unread selection, row order and IDs when editing a readable profile', () => {
    const storage = createMemoryProfileStorage();
    const opaque = { id: 'test-future-id', name: 'Future Profile', settings: {} };
    const readable = { id: 'test-visible-id', name: 'Visible', appearance: {} };
    storage.set(APPEARANCE_PROFILE_STORAGE_KEY, JSON.stringify({ schemaVersion: 2, activeId: opaque.id, profiles: [opaque, readable] }));
    const createId = vi.fn().mockReturnValueOnce(opaque.id).mockReturnValueOnce('test-new-id');
    const store = createProfileStore(storage, { createId });
    expect(store.active).toBeUndefined();
    expect(() => store.save('future profile', night)).toThrow('A profile already uses that name.');
    expect(() => store.save('Colliding', night)).toThrow('A unique profile ID is required.');
    store.rename(readable.id, 'Renamed');
    const last = store.save('New', night);
    const readStorage = () => JSON.parse(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)!);
    expect(readStorage()).toMatchObject({
      activeId: opaque.id, profiles: [opaque, { id: readable.id, name: 'Renamed' }, { id: last.id }],
    });
    expect(store.select(readable.id)?.name).toBe('Renamed');
    expect(readStorage().activeId).toBe(readable.id);
  });

  it('writes only metadata the user edited in a newer profile collection', () => {
    const storage = createMemoryProfileStorage();
    const selected = { id: 'test-selected-id', name: 'Selected', appearance: {}, updatedAt: '2026-01-01T00:00:00.123456Z' };
    const other = { id: 'test-other-id', name: ' Other ', appearance: {}, updatedAt: 1767225600000 };
    const profiles = [selected, other];
    storage.set(APPEARANCE_PROFILE_STORAGE_KEY, JSON.stringify({ schemaVersion: 2, activeId: null, profiles }));
    const store = createProfileStore(storage);
    const readStorage = () => JSON.parse(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)!);
    store.select(selected.id);
    expect(readStorage()).toEqual({ schemaVersion: 2, activeId: selected.id, profiles });
    const updated = store.rename(selected.id, 'Renamed');
    expect(readStorage().profiles).toEqual([{ ...selected, name: 'Renamed', updatedAt: updated.updatedAt }, other]);
  });

  it.each([
    { id: 'test-future-id', label: 'Future Profile', settings: {} },
    { id: 'test-future-id', name: 'Future Profile', settings: {} },
    { id: 'test-future-id', name: 'Future Profile', appearance: { future: true } },
    { id: 'test-future-id', name: 'Future Profile', appearance: { scheme: { palette: 'test-future-palette' } } },
  ])('keeps changes in memory for an incompatible newer row with %j', row => {
    const storage = createMemoryProfileStorage();
    const stored = JSON.stringify({ schemaVersion: 2, activeId: row.id, profiles: [row] });
    storage.set(APPEARANCE_PROFILE_STORAGE_KEY, stored);
    const store = createProfileStore(storage, { createId: () => 'test-memory-id' });
    const profile = store.save('Temporary', night);
    expect(store.select(profile.id)).toBe(profile);
    expect(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)).toBe(stored);
  });

  it('reserves an unresolved active ID until the user clears it', () => {
    const storage = createMemoryProfileStorage();
    const activeId = 'test-unresolved-active-id';
    const stored = JSON.stringify({ schemaVersion: 2, activeId, profiles: [{ id: 'test-readable-id', name: 'Readable', appearance: {} }] });
    storage.set(APPEARANCE_PROFILE_STORAGE_KEY, stored);
    const store = createProfileStore(storage, { createId: () => activeId });
    expect(store.active).toBeUndefined();
    expect(() => store.save('Night', night)).toThrow('A unique profile ID is required.');
    expect(storage.get(APPEARANCE_PROFILE_STORAGE_KEY)).toBe(stored);
    store.select(null);
    expect(store.save('Night', night).id).toBe(activeId);
    expect(store.active).toBeUndefined();
  });

  it.each([true, false])('preserves both rows when a readable ID collides with an opaque ID (opaque first: %s)', opaqueFirst => {
    const storage = createMemoryProfileStorage();
    const opaque = { id: 'test-shared-id', label: 'Future Profile' };
    const readable = { id: 'test-shared-id', name: 'Readable', appearance: {} };
    const pair = opaqueFirst ? [opaque, readable] : [readable, opaque];
    const stored = JSON.stringify({ schemaVersion: 2, profiles: [...pair, { id: 'test-other-id', name: 'Other', appearance: {} }] });
    storage.set(APPEARANCE_PROFILE_STORAGE_KEY, stored);
    const store = createProfileStore(storage);
    expect(store.list().map(profile => profile.name)).toEqual(['Readable', 'Other']);
    expect(store.rename('test-other-id', 'Renamed').name).toBe('Renamed');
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

  it('preserves the persisted collection if its first read fails but writes would work', () => {
    const backing = createMemoryProfileStorage();
    const persisted = createProfileStore(backing, { createId: () => 'test-persisted-id' });
    persisted.save('Existing', defaultAppearance);
    const original = backing.get(APPEARANCE_PROFILE_STORAGE_KEY);
    const storage = createLocalStorageProfileStorage({
      getItem: vi.fn(() => { throw new Error('test-storage-read-denied'); }),
      setItem: backing.set,
      removeItem: backing.remove,
    });
    const store = createProfileStore(storage, { createId: () => 'test-memory-id' });
    const profile = store.save('Temporary', night);
    expect(store.select(profile.id)).toBe(profile);
    expect(backing.get(APPEARANCE_PROFILE_STORAGE_KEY)).toBe(original);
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
