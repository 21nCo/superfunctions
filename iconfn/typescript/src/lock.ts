import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { prepareIconBody } from "./generate/body.js";
import { iconNamePattern, referencePattern, type ResolvedIcon } from "./resolve.js";

export const lockName = "iconfn.lock.json";

type SetPin = Pick<ResolvedIcon["set"], "package" | "version">;

interface IconLock {
  schemaVersion: 1;
  sets: Record<string, SetPin>;
  icons: Record<string, string>;
}

const validLock = new Ajv({ ownProperties: true }).compile<IconLock>({
  type: "object",
  required: ["schemaVersion", "sets", "icons"],
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    sets: {
      type: "object",
      propertyNames: { pattern: iconNamePattern.source },
      additionalProperties: {
        type: "object",
        required: ["package", "version"],
        additionalProperties: false,
        properties: {
          package: { type: "string", minLength: 1 },
          version: { type: "string", minLength: 1 },
        },
      },
    },
    icons: {
      type: "object",
      propertyNames: { pattern: referencePattern.source },
      additionalProperties: { type: "string", pattern: "^[a-f0-9]{64}$" },
    },
  },
});

export function readLock(configDir: string) {
  const path = join(configDir, lockName);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error("expected a regular file");
    const contents = readFileSync(path, "utf8");
    const lock: unknown = JSON.parse(contents);
    if (!validLock(lock) || Object.keys(lock.icons).some((ref) => !Object.hasOwn(lock.sets, ref.split(":")[0]))) {
      throw new Error("invalid lock format");
    }
    return { lock, contents };
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function checkSetPins(
  lock: IconLock, refs: string[], pin: (prefix: string) => SetPin | undefined,
): void {
  const prefixes = [...new Set(refs.map((ref) => ref.split(":")[0]))].sort();
  const mismatches: string[] = [];
  for (const prefix of prefixes) {
    if (!Object.hasOwn(lock.sets, prefix)) continue;
    const old = lock.sets[prefix];
    const current = pin(prefix);
    if (!current || current.package !== old.package || current.version !== old.version) {
      mismatches.push(`${prefix}: ${old.package}@${old.version} → ${current ? `${current.package}@${current.version}` : "missing set"}`);
    }
  }
  if (mismatches.length) {
    throw new Error(`Icon sets differ from ${lockName}:\n${mismatches.join("\n")}\nRun iconfn diff, then iconfn generate --update-lock to accept upgraded sets.`);
  }
}

export function hashIcon(icon: ResolvedIcon): string {
  const ref = `${icon.prefix}:${icon.name}`;
  // Use a fixed namespace so a config rename or target change does not affect the hash.
  const { body } = prepareIconBody(icon.body, ref, "Lock");
  return createHash("sha256").update(body).digest("hex");
}

export function renderLock(icons: ResolvedIcon[]): string {
  const sets = new Map<string, SetPin>();
  const hashes = new Map<string, string>();
  for (const icon of icons) {
    const { prefix, name, set: { package: pkg, version } } = icon;
    const ref = `${prefix}:${name}`;
    if (!sets.has(prefix)) sets.set(prefix, { package: pkg, version });
    if (!hashes.has(ref)) hashes.set(ref, hashIcon(icon));
  }
  const lock: IconLock = {
    schemaVersion: 1,
    sets: Object.fromEntries([...sets.keys()].sort().map((prefix) => [prefix, sets.get(prefix)!])),
    icons: Object.fromEntries([...hashes.keys()].sort().map((ref) => [ref, hashes.get(ref)!])),
  };
  return `${JSON.stringify(lock, null, 2)}\n`;
}
