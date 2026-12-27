import type { DesignFailure, DesignResult } from './types';

export function failure(path: string, reason: string): DesignFailure {
  return { ok: false, diagnostics: [{ path, reason }] };
}

export function unsupportedVersion(): DesignFailure {
  return failure('/formatVersion', 'Missing or unsupported design format version.');
}

export function readFormatVersion(input: unknown): { ok: true; version: number } | DesignFailure {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return failure('', 'Expected a design document object.');
  }
  const version = Object.hasOwn(input, 'formatVersion')
    ? (input as { formatVersion: unknown }).formatVersion
    : undefined;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return unsupportedVersion();
  return { ok: true, version };
}

interface MigrationStep {
  validate: (input: unknown) => DesignResult<unknown>;
  upgrade?: (input: unknown) => unknown;
}

/** Each entry validates its own version and optionally upgrades to the next integer version. */
export function migrateToVersion(
  input: unknown,
  target: number,
  versions: ReadonlyMap<number, MigrationStep>,
): DesignResult<unknown> {
  const format = readFormatVersion(input);
  if (!format.ok) return format;
  const source = format.version;
  if (source > target) return unsupportedVersion();
  const initial = versions.get(source);
  if (!initial) return unsupportedVersion();
  const validated = initial.validate(input);
  if (!validated.ok || source === target) return validated;

  let working: unknown;
  for (let version = source; version < target; version += 1) {
    const upgrade = versions.get(version)?.upgrade;
    const next = versions.get(version + 1);
    if (!upgrade || !next) {
      return failure('/formatVersion', `No migration from version ${version} to ${version + 1}.`);
    }
    try {
      working = upgrade(version === source ? structuredClone(validated.design) : working);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return failure('', `Migration from version ${version} to ${version + 1} failed with ${reason}`);
    }
    const migrated = readFormatVersion(working);
    if (!migrated.ok || migrated.version !== version + 1) {
      return failure('/formatVersion', `Migration from version ${version} must produce version ${version + 1}.`);
    }
    const result = next.validate(working);
    if (!result.ok) return result;
    working = result.design;
  }
  return { ok: true, design: working };
}
