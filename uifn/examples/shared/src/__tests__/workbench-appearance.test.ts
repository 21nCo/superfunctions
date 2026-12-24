import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  appearanceBootScript,
  createLocalStorageProfileStorage,
  createProfileStore,
  definePolicy,
  parseAppearance,
  resolveAppearance,
  type AppearancePolicy,
  type SavedAppearance,
} from '@uifn/theme';
import {
  WORKBENCH_APPEARANCE_REGISTRY,
  createWorkbenchAppearanceStore,
  schemeOnlyPolicy,
  seedAppearance,
} from '../workbench-appearance.js';

const defaults = parseAppearance('{}', WORKBENCH_APPEARANCE_REGISTRY).appearance;
const choices: SavedAppearance = {
  scheme: { mode: 'dark', light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' },
  shape: 'round',
  typeface: 'serif',
  size: 1.125,
  density: 'compact',
};

function fakeLocalStorage(initial?: string) {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(APPEARANCE_PROFILE_STORAGE_KEY, initial);
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

type FakeStorage = ReturnType<typeof fakeLocalStorage>;
const openStore = (storage: FakeStorage, query?: { theme?: string; shape?: string }, policy?: AppearancePolicy) =>
  createWorkbenchAppearanceStore(createLocalStorageProfileStorage(storage), query, policy);
const openProfiles = (storage: FakeStorage) =>
  createProfileStore(createLocalStorageProfileStorage(storage), WORKBENCH_APPEARANCE_REGISTRY);
const storedValue = (storage: FakeStorage) => storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY);

describe('workbench appearance store', () => {
  it('saves all five choices as the active profile and loads them in a second store', () => {
    const storage = fakeLocalStorage();
    expect(openStore(storage).load()).toBeUndefined();
    expect(openStore(storage).save(choices)).toBe(true);

    const profiles = openProfiles(storage);
    expect(profiles.repairs).toEqual([]);
    expect(profiles.active?.appearance).toMatchObject(choices);
    expect(openStore(storage).load()).toEqual({ ...defaults, ...choices });
  });

  it('writes the value the boot script applies', () => {
    const storage = fakeLocalStorage();
    openStore(storage).save(choices);

    const attributes: Record<string, string> = {};
    const documentElement = {
      dir: '',
      setAttribute: (name: string, value: unknown) => { attributes[name] = String(value); },
      removeAttribute: (name: string) => { delete attributes[name]; },
    };
    new Function('localStorage', 'document', 'window', appearanceBootScript(WORKBENCH_APPEARANCE_REGISTRY))(
      storage,
      { documentElement },
      { matchMedia: () => ({ matches: false }) },
    );
    expect(attributes).toMatchObject({
      'data-uifn-theme': 'uifn-high-contrast-dark',
      'data-uifn-shape': 'round',
      'data-uifn-typeface': 'serif',
      'data-uifn-size': '1.125',
      'data-uifn-density': 'compact',
    });
  });

  it('keeps one workbench profile across saves, and a reset counts as saved', () => {
    const storage = fakeLocalStorage();
    const store = openStore(storage);
    store.save(choices);
    store.save({ ...choices, shape: 'square' });
    const profiles = openProfiles(storage);
    expect(profiles.list()).toHaveLength(1);
    expect(profiles.active?.appearance.shape).toBe('square');

    expect(store.save({})).toBe(true);
    const reloaded = openStore(storage).load();
    expect(reloaded).toEqual(defaults);
    expect(seedAppearance(reloaded, { theme: 'dark', shape: 'round' })).toEqual(defaults);
  });

  it('leaves other profiles in the store alone', () => {
    const storage = fakeLocalStorage();
    openProfiles(storage).save('Example', defaults);
    const store = openStore(storage);
    store.save(choices);
    store.save(choices);
    const profiles = openProfiles(storage);
    expect(profiles.list().map((profile) => profile.name)).toEqual(['Example', 'Workbench']);
    expect(profiles.active?.name).toBe('Workbench');
  });

  it.each(['Workbench', 'workbench'])('keeps an independently saved profile named %s', (name) => {
    const storage = fakeLocalStorage();
    const independent = openProfiles(storage).save(name, defaults);
    const store = openStore(storage);
    expect(store.save(choices)).toBe(true);
    expect(store.save({ ...choices, shape: 'square' })).toBe(true);
    const profiles = openProfiles(storage);
    expect(profiles.list()).toHaveLength(2);
    expect(profiles.list()).toContainEqual(independent);
    expect(profiles.active).toMatchObject({ name: 'Workbench 2', appearance: { ...choices, shape: 'square' } });
  });

  describe('with a page opened before a newer save', () => {
    it('keeps newer choices on the axes it did not change', () => {
      const storage = fakeLocalStorage();
      openStore(storage).save(defaults);
      const stale = openStore(storage);
      const loaded = stale.load();
      openStore(storage).save({ ...defaults, shape: 'round', scheme: { ...defaults.scheme, mode: 'dark' } });

      expect(stale.save({ ...loaded, density: 'compact' })).toBe(true);
      expect(stale.save({ ...loaded, density: 'compact', size: 1.25 })).toBe(true);
      expect(openStore(storage).load()).toEqual({
        ...defaults, scheme: { ...defaults.scheme, mode: 'dark' }, shape: 'round', density: 'compact', size: 1.25,
      });
    });

    it('does not count the choices seeded from the query as changes', () => {
      const storage = fakeLocalStorage();
      const query = { theme: 'light', shape: 'soft' };
      const stale = openStore(storage, query);
      const seeded = seedAppearance(stale.load(), query);
      openStore(storage).save(choices);

      expect(stale.save({ ...seeded, density: 'spacious' })).toBe(true);
      expect(openStore(storage).load()).toMatchObject({ ...choices, density: 'spacious' });
    });

    it('resets every choice, including those it never loaded', () => {
      const storage = fakeLocalStorage();
      const query = { theme: 'light', shape: 'soft' };
      const stale = openStore(storage, query);
      stale.load();
      openStore(storage).save(choices);

      expect(stale.save({})).toBe(true);
      expect(openStore(storage).load()).toEqual(defaults);
    });

    it('resets only the colour scheme from the scheme-only page', () => {
      const storage = fakeLocalStorage();
      const query = { theme: 'light' };
      const stale = openStore(storage, query, schemeOnlyPolicy(undefined, query));
      stale.load();
      openStore(storage).save(choices);

      expect(stale.save({})).toBe(true);
      expect(openStore(storage).load()).toEqual({ ...defaults, ...choices, scheme: defaults.scheme });
    });

    // A page opened on a light query before another page saved `choices`, whose own writes fail until `recover()`.
    function openStaleWithFullStorage() {
      const storage = fakeLocalStorage();
      const query = { theme: 'light' };
      let full = true;
      const stale = openStore({
        ...storage,
        setItem: (key, value) => {
          if (full) throw new DOMException('Quota exceeded', 'QuotaExceededError');
          storage.setItem(key, value);
        },
      }, query);
      stale.load();
      openStore(storage).save(choices);
      return { storage, stale, recover: () => { full = false; } };
    }

    it('saves a choice switched back after a failed save, and does not take it for a reset', () => {
      const { storage, stale, recover } = openStaleWithFullStorage();
      expect(stale.save({ scheme: { mode: 'dark' } })).toBe(false);
      recover();
      expect(stale.save({ scheme: { mode: 'light' } })).toBe(true);
      expect(openStore(storage).load()).toEqual({ ...defaults, ...choices, scheme: { ...choices.scheme, mode: 'light' } });
    });

    it('saves a failed reset together with the next choice', () => {
      const { storage, stale, recover } = openStaleWithFullStorage();
      expect(stale.save({})).toBe(false);
      recover();
      expect(stale.save({ density: 'spacious' })).toBe(true);
      expect(openStore(storage).load()).toEqual({ ...defaults, density: 'spacious' });
    });

    it('stops carrying a failed change once it is saved', () => {
      const { storage, stale, recover } = openStaleWithFullStorage();
      expect(stale.save({ scheme: { mode: 'dark' } })).toBe(false);
      recover();
      expect(stale.save({ scheme: { mode: 'light' } })).toBe(true);
      openStore(storage).save(choices);
      expect(stale.save({ scheme: { mode: 'light' }, density: 'spacious' })).toBe(true);
      expect(openStore(storage).load()).toEqual({ ...defaults, ...choices, density: 'spacious' });
    });
  });

  describe('with nothing saved', () => {
    const query = { theme: 'light', shape: 'square' };

    it('does not store the query shape from the scheme-only page, also on a retry', () => {
      const storage = fakeLocalStorage();
      let full = true;
      const store = openStore({
        ...storage,
        setItem: (key, value) => {
          if (full) throw new DOMException('Quota exceeded', 'QuotaExceededError');
          storage.setItem(key, value);
        },
      }, query, schemeOnlyPolicy(undefined, query));
      const seeded = seedAppearance(store.load(), query);
      const expected = { ...defaults, scheme: { ...defaults.scheme, mode: 'dark' } };

      expect(store.save({ ...seeded, scheme: { mode: 'dark' } })).toBe(false);
      full = false;
      expect(store.save({ ...seeded, scheme: { mode: 'dark' } })).toBe(true);
      expect(openStore(storage).load()).toEqual(expected);
      expect(store.save({ ...seeded, scheme: { mode: 'light' } })).toBe(true);
      expect(openStore(storage).load()).toEqual({ ...expected, scheme: { ...defaults.scheme, mode: 'light' } });
    });

    it('stores the query choices with the first save from the page that offers every axis', () => {
      const storage = fakeLocalStorage();
      const store = openStore(storage, query);
      const seeded = seedAppearance(store.load(), query);
      expect(store.save({ ...seeded, density: 'compact' })).toBe(true);
      expect(openStore(storage).load()).toEqual({
        ...defaults, scheme: { ...defaults.scheme, mode: 'light' }, shape: 'square', density: 'compact',
      });
    });
  });

  it('keeps a stored direction and contrast on a reset', () => {
    const storage = fakeLocalStorage();
    openStore(storage).save({ ...choices, direction: 'rtl', contrast: 'more' });
    const store = openStore(storage);
    const { direction, contrast } = store.load()!;
    expect(store.save({ direction, contrast })).toBe(true);
    expect(openStore(storage).load()).toEqual({ ...defaults, direction: 'rtl', contrast: 'more' });
  });

  it('includes a change that failed to save in the next save', () => {
    const storage = fakeLocalStorage();
    openStore(storage).save(defaults);
    let full = true;
    const store = openStore({
      ...storage,
      setItem: (key, value) => {
        if (full) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        storage.setItem(key, value);
      },
    });
    const loaded = store.load();
    expect(store.save({ ...loaded, shape: 'round' })).toBe(false);
    full = false;
    expect(store.save({ ...loaded, shape: 'round', density: 'compact' })).toBe(true);
    expect(openStore(storage).load()).toMatchObject({ shape: 'round', density: 'compact' });
  });

  it.each([
    ['a full storage', new DOMException('Quota exceeded', 'QuotaExceededError')],
    ['a storage that refuses writes', new Error('Storage is blocked')],
  ])('reports a failed write to %s, keeps the previous choices and saves on a retry', (_label, error) => {
    const storage = fakeLocalStorage();
    openStore(storage).save(choices);
    const before = storedValue(storage);
    const failing = openStore({ ...storage, setItem: () => { throw error; } });

    expect(failing.save({ shape: 'square' })).toBe(false);
    expect(storedValue(storage)).toBe(before);
    expect(openStore(storage).load()).toMatchObject(choices);

    expect(openStore(storage).save({ shape: 'square' })).toBe(true);
    expect(openStore(storage).load()?.shape).toBe('square');
  });

  it('neither loads nor saves, and does not throw, when storage cannot be read', () => {
    const store = openStore({ ...fakeLocalStorage(), getItem: () => { throw new Error('Storage is blocked'); } });
    expect(store.load()).toBeUndefined();
    expect(store.save(choices)).toBe(false);
  });

  const corruptedProfile = JSON.stringify({
    schemaVersion: 1,
    activeId: 'test-profile',
    profiles: [{
      id: 'test-profile',
      name: 'Workbench',
      appearance: { scheme: { mode: 'unknown' }, shape: 'triangle', typeface: 'unknown', size: 99, density: 'unknown' },
      updatedAt: '2026-01-01T00:00:00.000Z',
    }],
  });
  const withVersion = (schemaVersion: unknown) => JSON.stringify({
    schemaVersion,
    activeId: 'test-profile',
    profiles: [{ id: 'test-profile', name: 'Example', appearance: choices, updatedAt: '2026-01-01T00:00:00.000Z' }],
  });
  it.each([
    ['a version that is not a number', withVersion('1')],
    ['a missing version', withVersion(undefined)],
    ['invalid JSON', '{not-json'],
    ['a foreign object', '{"unrelated":true}'],
    ['a foreign array', '["unrelated"]'],
    ['a value without an activeId', '{"schemaVersion":1,"profiles":[]}'],
    ['a profile with invalid choices', corruptedProfile],
  ])('loads the defaults for %s, then saves over it', (_label, stored) => {
    const storage = fakeLocalStorage(stored);
    const loaded = openStore(storage).load();
    expect(loaded).toEqual(defaults);
    expect(seedAppearance(loaded, { theme: 'dark', shape: 'round' })).toEqual(defaults);
    expect(openStore(storage).save(choices)).toBe(true);
    expect(openStore(storage).load()).toMatchObject(choices);
  });

  it('counts profiles with none selected as nothing saved', () => {
    const storage = fakeLocalStorage();
    openProfiles(storage).save('Example', defaults);
    expect(openStore(storage).load()).toBeUndefined();
  });

  it('loads the active profile of a newer schema version', () => {
    expect(openStore(fakeLocalStorage(withVersion(2))).load()).toMatchObject(choices);
  });

  it('does not overwrite a value from a newer schema version', () => {
    const newer = '{"schemaVersion":2,"activeId":null,"profiles":[]}';
    const storage = fakeLocalStorage(newer);
    expect(openStore(storage).save(choices)).toBe(false);
    expect(storedValue(storage)).toBe(newer);
  });
});

describe('seedAppearance', () => {
  const highContrast = { light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' };
  it.each<[{ theme?: string; shape?: string }, SavedAppearance]>([
    [{ theme: 'light', shape: 'soft' }, { scheme: { mode: 'light' }, shape: 'soft' }],
    [{ theme: 'dark' }, { scheme: { mode: 'dark' } }],
    [{ theme: 'high-contrast-dark', shape: 'round' }, { scheme: { mode: 'dark', ...highContrast }, shape: 'round' }],
    [{ theme: 'high-contrast-light' }, { scheme: { mode: 'light', ...highContrast } }],
    [{}, {}],
  ])('uses the query %o only while nothing has been saved', (query, expected) => {
    expect(seedAppearance(undefined, query)).toEqual(expected);
    expect(seedAppearance(choices, query)).toEqual(choices);
  });

  it.each<[string, SavedAppearance | undefined, string | undefined, string]>([
    ['follows the query while nothing has been saved', undefined, 'square', 'square'],
    ['is soft without a query', undefined, undefined, 'soft'],
    ['ignores the query and the stored shape once saved', choices, 'square', 'soft'],
  ])('fixes a shape on the scheme-only page that %s', (_label, saved, shape, expected) => {
    const effective = resolveAppearance(schemeOnlyPolicy(saved, { shape }), seedAppearance(saved, { shape }), defaults).value;
    expect(effective.shape).toBe(expected);
  });

  it('lets the scheme-only policy apply its fixed axes over the stored choices', () => {
    const policy = definePolicy({ shape: { mode: 'fixed', value: 'soft' } }, WORKBENCH_APPEARANCE_REGISTRY);
    const effective = resolveAppearance(policy, seedAppearance(choices, {}), defaults).value;
    expect(effective.shape).toBe('soft');
    expect(effective.scheme.mode).toBe('dark');
  });
});
