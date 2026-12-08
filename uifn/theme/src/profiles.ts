import type { AppearanceValue, CreateAppearanceOptions } from './appearance';
import { appearanceDefaults, createAppearanceRegistry } from './appearance-registry';
import { APPEARANCE_AXES, definePolicy, resolveAppearance, type SavedAppearance } from './policy';

const SCHEMA_VERSION = 1;
const SCHEME_FIELDS = ['mode', 'light', 'dark'];
const APPEARANCE_FIELDS = ['scheme', ...APPEARANCE_AXES.filter(axis => !axis.startsWith('scheme.'))];
export const APPEARANCE_PROFILE_STORAGE_KEY = 'uifn.appearance.profiles';

export type AppearanceProfileRegistry = Pick<CreateAppearanceOptions, 'themes' | 'shapes' | 'typefaces' | 'defaults'>;

export interface AppearanceRepair {
  readonly path: string;
  readonly reason: 'invalid-json' | 'unknown-field' | 'invalid-field' | 'unsupported-version';
}

export interface ParsedAppearance {
  readonly appearance: AppearanceValue;
  readonly repairs: readonly AppearanceRepair[];
}

export interface AppearanceProfile {
  readonly id: string;
  readonly name: string;
  readonly appearance: AppearanceValue;
  readonly updatedAt: string;
}

export interface AppearanceProfileStorage {
  get(key: string): string | null | undefined;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface AppearanceProfileStoreOptions extends AppearanceProfileRegistry {
  storageKey?: string;
  createId?: () => string;
}

export interface AppearanceProfileStore {
  readonly active: AppearanceProfile | undefined;
  readonly repairs: readonly AppearanceRepair[];
  list(): readonly AppearanceProfile[];
  save(name: string, appearance: AppearanceValue): AppearanceProfile;
  rename(id: string, name: string): AppearanceProfile;
  select(id: string | null): AppearanceProfile | undefined;
  remove(id: string): boolean;
}

export class AppearanceProfileError extends Error {
  constructor(readonly code: 'empty-name' | 'name-too-long' | 'duplicate-name' | 'invalid-id' | 'profile-not-found', message: string) {
    super(message);
    this.name = 'AppearanceProfileError';
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function readJson(serialized: string, repairs: AppearanceRepair[], path: string): unknown {
  try {
    return JSON.parse(serialized) as unknown;
  } catch {
    repairs.push({ path, reason: 'invalid-json' });
    return undefined;
  }
}

function reportExtraFields(value: Record<string, unknown>, fields: readonly string[], prefix: string, repairs: AppearanceRepair[]) {
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) repairs.push({ path: `${prefix}${key}`, reason: 'unknown-field' });
  }
}

function freezeRepairs(repairs: AppearanceRepair[]): readonly AppearanceRepair[] {
  return Object.freeze(repairs.map(repair => Object.freeze(repair)));
}

function parserOptions(options: AppearanceProfileRegistry) {
  return { policy: definePolicy({}, options), defaults: appearanceDefaults(createAppearanceRegistry(options), options.defaults) };
}

function repairAppearance(value: unknown, options: ReturnType<typeof parserOptions>, repairs: AppearanceRepair[], path: string): AppearanceValue {
  const appearance = record(value);
  if (!appearance) repairs.push({ path, reason: 'invalid-field' });
  else {
    reportExtraFields(appearance, APPEARANCE_FIELDS, `${path}.`, repairs);
    if (Object.hasOwn(appearance, 'scheme')) {
      const scheme = record(appearance.scheme);
      if (scheme) reportExtraFields(scheme, SCHEME_FIELDS, `${path}.scheme.`, repairs);
      else repairs.push({ path: `${path}.scheme`, reason: 'invalid-field' });
    }
  }
  const { value: resolved, fallbacks } = resolveAppearance(options.policy, appearance, options.defaults);
  for (const { axis } of fallbacks) repairs.push({ path: `${path}.${axis}`, reason: 'invalid-field' });
  return resolved;
}

function appearanceRecord({ scheme, shape, typeface, size, density, direction, contrast }: SavedAppearance): SavedAppearance {
  return { scheme: scheme && { mode: scheme.mode, light: scheme.light, dark: scheme.dark }, shape, typeface, size, density, direction, contrast };
}

export function serializeAppearance(appearance: SavedAppearance): string {
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, appearance: appearanceRecord(appearance) });
}

export function parseAppearance(serialized: string, registry: AppearanceProfileRegistry = {}): ParsedAppearance {
  const repairs: AppearanceRepair[] = [];
  const parsed = readJson(serialized, repairs, 'appearance');
  const envelope = record(parsed);
  const options = parserOptions(registry);
  let value = parsed;
  if (envelope && (Object.hasOwn(envelope, 'appearance') || Object.hasOwn(envelope, 'schemaVersion'))) {
    if (envelope.schemaVersion !== SCHEMA_VERSION) repairs.push({ path: 'schemaVersion', reason: 'unsupported-version' });
    reportExtraFields(envelope, ['schemaVersion', 'appearance'], '', repairs);
    value = envelope.appearance;
  }
  const appearance = parsed === undefined
    ? resolveAppearance(options.policy, undefined, options.defaults).value
    : repairAppearance(value, options, repairs, 'appearance');
  return { appearance, repairs: freezeRepairs(repairs) };
}

export function createMemoryProfileStorage(): AppearanceProfileStorage {
  const values = new Map<string, string>();
  return { get: key => values.get(key), set: (key, value) => { values.set(key, value); }, remove: key => { values.delete(key); } };
}

export function createLocalStorageProfileStorage(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): AppearanceProfileStorage {
  return {
    get(key) { try { return (storage ?? globalThis.localStorage)?.getItem(key) ?? null; } catch { return null; } },
    set(key, value) { try { (storage ?? globalThis.localStorage)?.setItem(key, value); } catch { /* Keep changes in memory. */ } },
    remove(key) { try { (storage ?? globalThis.localStorage)?.removeItem(key); } catch { /* Keep changes in memory. */ } },
  };
}

function trimName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name && [...name].length <= 60 ? name : undefined;
}

export function createProfileStore(
  storage: AppearanceProfileStorage = createMemoryProfileStorage(),
  options: AppearanceProfileStoreOptions = {},
): AppearanceProfileStore {
  const key = options.storageKey ?? APPEARANCE_PROFILE_STORAGE_KEY;
  const parser = parserOptions(options);
  const profiles = new Map<string, AppearanceProfile>();
  const repairs: AppearanceRepair[] = [];
  let activeId: string | null = null;
  let serialized: string | null | undefined;
  try { serialized = storage.get(key); } catch { /* Start with an empty in-memory store. */ }

  function nameTaken(name: string, except?: string): boolean {
    const folded = name.toLowerCase();
    return [...profiles.values()].some(profile => profile.id !== except && profile.name.toLowerCase() === folded);
  }

  if (serialized != null) {
    const parsed = readJson(serialized, repairs, 'profiles');
    const stored = record(parsed);
    if (stored) {
      if (stored.schemaVersion !== SCHEMA_VERSION) repairs.push({ path: 'schemaVersion', reason: 'unsupported-version' });
      reportExtraFields(stored, ['schemaVersion', 'activeId', 'profiles'], '', repairs);
      if (Array.isArray(stored.profiles)) {
        for (const [index, value] of stored.profiles.entries()) {
          const path = `profiles[${index}]`;
          const entry = record(value);
          const id = entry?.id;
          const name = trimName(entry?.name);
          if (!entry || typeof id !== 'string' || !id.trim() || profiles.has(id) || !name || nameTaken(name)) {
            repairs.push({ path, reason: 'invalid-field' });
            continue;
          }
          reportExtraFields(entry, ['id', 'name', 'appearance', 'updatedAt'], `${path}.`, repairs);
          const timestamp = typeof entry.updatedAt === 'string' ? Date.parse(entry.updatedAt) : NaN;
          if (!Number.isFinite(timestamp)) repairs.push({ path: `${path}.updatedAt`, reason: 'invalid-field' });
          const updatedAt = new Date(Number.isFinite(timestamp) ? timestamp : 0).toISOString();
          const appearance = repairAppearance(entry.appearance, parser, repairs, `${path}.appearance`);
          profiles.set(id, Object.freeze({ id, name, appearance, updatedAt }));
        }
      } else repairs.push({ path: 'profiles', reason: 'invalid-field' });
      if (typeof stored.activeId === 'string' && profiles.has(stored.activeId)) activeId = stored.activeId;
      else if (stored.activeId != null) repairs.push({ path: 'activeId', reason: 'invalid-field' });
    } else if (parsed !== undefined) repairs.push({ path: 'profiles', reason: 'invalid-field' });
  }

  function persist() {
    try {
      if (profiles.size === 0) storage.remove(key);
      else storage.set(key, JSON.stringify({ schemaVersion: SCHEMA_VERSION, activeId, profiles: [...profiles.values()] }));
    } catch { /* Keep the session usable when storage is unavailable. */ }
  }

  function requireProfile(id: string): AppearanceProfile {
    const profile = profiles.get(id);
    if (!profile) throw new AppearanceProfileError('profile-not-found', 'Appearance profile not found.');
    return profile;
  }

  function requireName(input: string, except?: string): string {
    const name = typeof input === 'string' ? input.trim() : '';
    if (!name) throw new AppearanceProfileError('empty-name', 'Enter a profile name.');
    if ([...name].length > 60) throw new AppearanceProfileError('name-too-long', 'Use 60 or fewer characters for the profile name.');
    if (nameTaken(name, except)) throw new AppearanceProfileError('duplicate-name', 'A profile already uses that name.');
    return name;
  }

  function writeProfile(id: string, name: string, appearance: AppearanceValue): AppearanceProfile {
    const profile = Object.freeze({ id, name, appearance, updatedAt: new Date().toISOString() });
    profiles.set(id, profile);
    persist();
    return profile;
  }

  return {
    get active() { return activeId === null ? undefined : profiles.get(activeId); },
    repairs: freezeRepairs(repairs),
    list: () => [...profiles.values()],
    save(name, appearance) {
      const validName = requireName(name);
      const id = options.createId ? options.createId() : globalThis.crypto?.randomUUID?.();
      if (typeof id !== 'string' || !id.trim() || profiles.has(id)) throw new AppearanceProfileError('invalid-id', 'A unique profile ID is required.');
      return writeProfile(id, validName, repairAppearance(appearanceRecord(appearance), parser, [], 'appearance'));
    },
    rename(id, name) { return writeProfile(id, requireName(name, id), requireProfile(id).appearance); },
    select(id) {
      const profile = id === null ? undefined : requireProfile(id);
      activeId = id;
      persist();
      return profile;
    },
    remove(id) {
      if (!profiles.delete(id)) return false;
      if (activeId === id) activeId = null;
      persist();
      return true;
    },
  };
}
