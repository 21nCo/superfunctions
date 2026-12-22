import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  appearanceBootScript,
  createLocalStorageProfileStorage,
  createProfileStore,
  definePolicy,
  parseAppearance,
  resolveAppearance,
  type SavedAppearance,
} from '@uifn/theme';
import {
  WORKBENCH_APPEARANCE_REGISTRY,
  createWorkbenchAppearanceStore,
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
const openStore = (storage: FakeStorage) => createWorkbenchAppearanceStore(createLocalStorageProfileStorage(storage));
const storedValue = (storage: FakeStorage) => storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY);

describe('workbench appearance store', () => {
  it('saves all five choices as the active profile and loads them in a second store', () => {
    const storage = fakeLocalStorage();
    expect(openStore(storage).load()).toBeUndefined();
    expect(openStore(storage).save(choices)).toBe(true);

    const profiles = createProfileStore(createLocalStorageProfileStorage(storage), WORKBENCH_APPEARANCE_REGISTRY);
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
    const profiles = createProfileStore(createLocalStorageProfileStorage(storage), WORKBENCH_APPEARANCE_REGISTRY);
    expect(profiles.list()).toHaveLength(1);
    expect(profiles.active?.appearance.shape).toBe('square');

    expect(store.save({})).toBe(true);
    const reloaded = openStore(storage).load();
    expect(reloaded).toEqual(defaults);
    expect(seedAppearance(reloaded, { theme: 'dark', shape: 'round' })).toEqual(defaults);
  });

  it('leaves other profiles in the store alone', () => {
    const storage = fakeLocalStorage();
    createProfileStore(createLocalStorageProfileStorage(storage), WORKBENCH_APPEARANCE_REGISTRY).save('Example', defaults);
    const store = openStore(storage);
    store.save(choices);
    store.save(choices);
    const profiles = createProfileStore(createLocalStorageProfileStorage(storage), WORKBENCH_APPEARANCE_REGISTRY);
    expect(profiles.list().map((profile) => profile.name)).toEqual(['Example', 'Workbench']);
    expect(profiles.active?.name).toBe('Workbench');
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
  it.each([
    ['invalid JSON', '{not-json'],
    ['a foreign object', '{"unrelated":true}'],
    ['a foreign array', '["unrelated"]'],
    ['a profile with invalid choices', corruptedProfile],
  ])('loads the defaults for %s, then saves over it', (_label, stored) => {
    const storage = fakeLocalStorage(stored);
    const loaded = openStore(storage).load();
    expect(loaded).toEqual(defaults);
    expect(seedAppearance(loaded, { theme: 'dark', shape: 'round' })).toEqual(defaults);
    expect(openStore(storage).save(choices)).toBe(true);
    expect(openStore(storage).load()).toMatchObject(choices);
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

  it('lets the scheme-only policy apply its fixed axes over the stored choices', () => {
    const policy = definePolicy({ shape: { mode: 'fixed', value: 'soft' } }, WORKBENCH_APPEARANCE_REGISTRY);
    const effective = resolveAppearance(policy, seedAppearance(choices, {}), defaults).value;
    expect(effective.shape).toBe('soft');
    expect(effective.scheme.mode).toBe('dark');
  });
});
