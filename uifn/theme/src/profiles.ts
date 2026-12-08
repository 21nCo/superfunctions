import { v4 as randomProfileId } from 'uuid';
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
  /** Return null for a missing key and undefined when storage could not be read. */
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

function hasKnownAppearanceChoice(value: Record<string, unknown>): boolean {
  if (APPEARANCE_FIELDS.some(field => field !== 'scheme' && Object.hasOwn(value, field))) return true;
  const scheme = record(value.scheme);
  return scheme !== undefined && (Object.keys(scheme).length === 0 || SCHEME_FIELDS.some(field => Object.hasOwn(scheme, field)));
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
  const hasLegacyFields = envelope && APPEARANCE_FIELDS.some(field => Object.hasOwn(envelope, field));
  const explicitlyVersioned = envelope && Object.hasOwn(envelope, 'schemaVersion');
  if (envelope && (Object.hasOwn(envelope, 'appearance') || Object.hasOwn(envelope, 'schemaVersion')) &&
      (!hasLegacyFields || (explicitlyVersioned && record(envelope.appearance)))) {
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
  return {
    get: key => values.get(key) ?? null,
    set: (key, value) => { values.set(key, value); },
    remove: key => { values.delete(key); },
  };
}

export function createLocalStorageProfileStorage(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): AppearanceProfileStorage {
  return {
    get(key) { try { return (storage ?? globalThis.localStorage)?.getItem(key); } catch { return undefined; } },
    set(key, value) { try { (storage ?? globalThis.localStorage)?.setItem(key, value); } catch { /* Keep changes in memory. */ } },
    remove(key) { try { (storage ?? globalThis.localStorage)?.removeItem(key); } catch { /* Keep changes in memory. */ } },
  };
}

function trimName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name && [...name].length <= 60 ? name : undefined;
}

type ProfileRow = { profile: AppearanceProfile; original?: Record<string, unknown> } | { opaque: unknown };

export function createProfileStore(
  storage: AppearanceProfileStorage = createMemoryProfileStorage(),
  options: AppearanceProfileStoreOptions = {},
): AppearanceProfileStore {
  const key = options.storageKey ?? APPEARANCE_PROFILE_STORAGE_KEY;
  const parser = parserOptions(options);
  const rows = new Map<string | symbol, ProfileRow>();
  const opaqueIds = new Set<string>();
  const opaqueNames: string[] = [];
  const names = new Intl.Collator('en', { usage: 'search', sensitivity: 'accent' });
  const repairs: AppearanceRepair[] = [];
  // Keep a newer schema's unresolved selection until the user explicitly changes it.
  let activeId: unknown = null;
  let conflictingRows = false;
  let serialized: string | null | undefined;
  try { serialized = storage.get(key); } catch { /* Start with an empty in-memory store. */ }

  const parsed = serialized == null ? undefined : readJson(serialized, repairs, 'profiles');
  const stored = record(parsed);
  const version = stored?.schemaVersion;
  const schemaVersion = typeof version === 'number' && Number.isSafeInteger(version) && version > SCHEMA_VERSION
    ? version : SCHEMA_VERSION;
  const futureSchema = schemaVersion > SCHEMA_VERSION;

  function list(): readonly AppearanceProfile[] {
    return [...rows.values()].flatMap(row => 'profile' in row ? [row.profile] : []);
  }

  function getProfile(id: string): AppearanceProfile | undefined {
    const row = rows.get(id);
    return row && 'profile' in row ? row.profile : undefined;
  }

  function nameTaken(name: string, except?: string): boolean {
    return list().some(profile => profile.id !== except && names.compare(profile.name, name) === 0);
  }

  function opaqueNameTaken(name: string): boolean {
    return opaqueNames.some(opaqueName => names.compare(opaqueName, name) === 0);
  }

  if (stored) {
    if (version !== SCHEMA_VERSION) repairs.push({ path: 'schemaVersion', reason: 'unsupported-version' });
    reportExtraFields(stored, ['schemaVersion', 'activeId', 'profiles'], '', repairs);
    if (Array.isArray(stored.profiles)) {
      const seenIds = new Set<string>();
      for (const [index, value] of stored.profiles.entries()) {
        const path = `profiles[${index}]`;
        const entry = record(value);
        const id = entry?.id;
        const name = trimName(entry?.name);
        const duplicateName = name !== undefined && nameTaken(name);
        if (duplicateName || (name !== undefined && opaqueNameTaken(name))) conflictingRows = true;
        const savedAppearance = record(entry?.appearance);
        const opaqueAppearance = futureSchema && (!savedAppearance ||
          (Object.keys(savedAppearance).length > 0 && !hasKnownAppearanceChoice(savedAppearance)));
        if (typeof id === 'string' && id.trim()) {
          if (seenIds.has(id)) conflictingRows = true;
          seenIds.add(id);
        }
        if (!entry || typeof id !== 'string' || !id.trim() || !name || opaqueAppearance) {
          repairs.push({ path, reason: 'invalid-field' });
          if (futureSchema) {
            rows.set(Symbol(), { opaque: value });
            if (typeof id === 'string') opaqueIds.add(id);
            if (name !== undefined) opaqueNames.push(name);
          }
          continue;
        }
        if (rows.has(id) || duplicateName) {
          conflictingRows = true;
          repairs.push({ path, reason: 'invalid-field' });
          continue;
        }
        reportExtraFields(entry, ['id', 'name', 'appearance', 'updatedAt'], `${path}.`, repairs);
        const timestamp = typeof entry.updatedAt === 'string' ? Date.parse(entry.updatedAt) : NaN;
        if (!Number.isFinite(timestamp)) repairs.push({ path: `${path}.updatedAt`, reason: 'invalid-field' });
        const updatedAt = new Date(Number.isFinite(timestamp) ? timestamp : 0).toISOString();
        const appearance = repairAppearance(entry.appearance, parser, repairs, `${path}.appearance`);
        rows.set(id, { profile: Object.freeze({ id, name, appearance, updatedAt }), original: entry });
      }
    } else repairs.push({ path: 'profiles', reason: 'invalid-field' });
    const activeExists = typeof stored.activeId === 'string' && getProfile(stored.activeId) !== undefined;
    if (futureSchema || activeExists) activeId = stored.activeId ?? null;
    if (!activeExists && stored.activeId != null) repairs.push({ path: 'activeId', reason: 'invalid-field' });
  } else if (parsed !== undefined) repairs.push({ path: 'profiles', reason: 'invalid-field' });

  const compatible = !futureSchema || (!conflictingRows && Array.isArray(stored?.profiles) &&
    (stored.profiles.length === 0 || list().length > 0));
  const canPersist = serialized !== undefined && compatible;

  function persist() {
    if (!canPersist) return;
    try {
      if (rows.size === 0 && !futureSchema) storage.remove(key);
      else {
        const profiles = [...rows.values()].map(row => {
          if ('opaque' in row) return row.opaque;
          const { original, profile } = row;
          // Retain stored appearance choices and any fields from a newer schema.
          return original ? { ...original, name: profile.name, updatedAt: profile.updatedAt } : profile;
        });
        storage.set(key, JSON.stringify({ ...stored, schemaVersion, activeId, profiles }));
      }
    } catch { /* Keep the session usable when storage is unavailable. */ }
  }

  function requireProfile(id: string): AppearanceProfile {
    const profile = getProfile(id);
    if (!profile) throw new AppearanceProfileError('profile-not-found', 'Appearance profile not found.');
    return profile;
  }

  function requireName(input: string, existing?: AppearanceProfile): string {
    const name = typeof input === 'string' ? input.trim() : '';
    if (!name) throw new AppearanceProfileError('empty-name', 'Enter a profile name.');
    if ([...name].length > 60) throw new AppearanceProfileError('name-too-long', 'Use 60 or fewer characters for the profile name.');
    if (name !== existing?.name && (nameTaken(name, existing?.id) || opaqueNameTaken(name))) {
      throw new AppearanceProfileError('duplicate-name', 'A profile already uses that name.');
    }
    return name;
  }

  function requireId(id: unknown): string {
    if (typeof id !== 'string' || !id.trim() || rows.has(id) || opaqueIds.has(id) || activeId === id) {
      throw new AppearanceProfileError('invalid-id', 'A unique profile ID is required.');
    }
    return id;
  }

  function writeProfile(id: string, name: string, appearance: AppearanceValue): AppearanceProfile {
    const profile = Object.freeze({ id, name, appearance, updatedAt: new Date().toISOString() });
    const previous = rows.get(id);
    rows.set(id, { profile, original: previous && 'profile' in previous ? previous.original : undefined });
    persist();
    return profile;
  }

  return {
    get active() { return typeof activeId === 'string' ? getProfile(activeId) : undefined; },
    repairs: freezeRepairs(repairs),
    list,
    save(name, appearance) {
      const validName = requireName(name);
      const id = requireId((options.createId ?? randomProfileId)());
      const value = repairAppearance(appearanceRecord(appearance), parser, [], 'appearance');
      // The caller's ID factory or appearance properties can perform another store operation.
      return writeProfile(requireId(id), requireName(validName), value);
    },
    rename(id, name) {
      const profile = requireProfile(id);
      const validName = requireName(name, profile);
      return validName === profile.name ? profile : writeProfile(id, validName, profile.appearance);
    },
    select(id) {
      const profile = id === null ? undefined : requireProfile(id);
      if (activeId !== id) {
        activeId = id;
        persist();
      }
      return profile;
    },
    remove(id) {
      if (!rows.delete(id)) return false;
      if (activeId === id) activeId = null;
      persist();
      return true;
    },
  };
}
