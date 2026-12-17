import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import configSchema from "../schema/iconfn.config.schema.json";
import { errorLocation, type IconMappings } from "./config.js";
import { prepareIconBody } from "./generate/body.js";
import { iconNamePattern, referencePattern, type ResolvedIcon } from "./resolve.js";

export const lockName = "iconfn.lock.json";

type SetPin = Pick<ResolvedIcon["set"], "package" | "version">;
type LockedIcon = Pick<ResolvedIcon, "width" | "height"> & { bodySha256: string };

interface ConfigLock {
  sets: Record<string, SetPin>;
  icons: Record<string, LockedIcon>;
  bindings?: IconMappings;
}

interface IconLock {
  schemaVersion: 1;
  configs: Record<string, ConfigLock>;
  pendingOutputs?: string[];
}

const pinnedSet = {
  type: "object",
  required: ["package", "version"],
  additionalProperties: false,
  properties: {
    package: { type: "string", minLength: 1 },
    version: { type: "string", minLength: 1 },
  },
};

const lockedIcon = {
  type: "object",
  required: ["bodySha256", "width", "height"],
  additionalProperties: false,
  properties: {
    bodySha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    width: { type: "number", exclusiveMinimum: 0 },
    height: { type: "number", exclusiveMinimum: 0 },
  },
};

const configLock = {
  type: "object",
  required: ["sets", "icons"],
  additionalProperties: false,
  properties: {
    sets: {
      type: "object",
      propertyNames: { pattern: iconNamePattern.source },
      additionalProperties: pinnedSet,
    },
    icons: {
      type: "object",
      propertyNames: { pattern: referencePattern.source },
      additionalProperties: lockedIcon,
    },
    bindings: { $ref: "#/definitions/iconMappings" },
  },
};

const validLock = new Ajv({ ownProperties: true }).compile<IconLock>({
  type: "object",
  definitions: configSchema.definitions,
  required: ["schemaVersion", "configs"],
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    configs: {
      type: "object",
      propertyNames: { minLength: 1 },
      additionalProperties: configLock,
    },
    pendingOutputs: { type: "array", uniqueItems: true, items: { type: "string", minLength: 1 } },
  },
});

export function readLock(configDir: string, configName: string) {
  const path = join(configDir, lockName);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error("expected a regular file");
    const contents = readFileSync(path, "utf8");
    const lock: unknown = JSON.parse(contents);
    if (!validLock(lock)) {
      const issue = validLock.errors?.[0];
      throw new Error(issue ? `invalid lock format at ${errorLocation(issue)}: ${issue.message}` : "invalid lock format");
    }
    for (const [name, { icons, sets, bindings }] of Object.entries(lock.configs)) {
      const unpinned = Object.keys(icons).find((ref) => !Object.hasOwn(sets, ref.split(":")[0]));
      if (unpinned) throw new Error(`invalid lock format: ${JSON.stringify(name)} has no set pin for ${JSON.stringify(unpinned)}`);
      for (const [bindingName, binding] of Object.entries(bindings ?? {})) {
        if (typeof binding !== "string" && !Object.hasOwn(binding.variants, binding.default)) {
          throw new Error(`invalid lock format: ${JSON.stringify(bindingName)} has no default variant`);
        }
        const refs = typeof binding === "string" ? [binding] : Object.values(binding.variants);
        if (refs.some((ref) => !Object.hasOwn(icons, ref))) {
          throw new Error(`invalid lock format: ${JSON.stringify(bindingName)} refers to artwork without a snapshot`);
        }
      }
    }
    const current = Object.hasOwn(lock.configs, configName) ? lock.configs[configName] : undefined;
    return { lock, current, contents, pending: lock.pendingOutputs?.includes(configName) ?? false };
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function checkSetPins(
  lock: ConfigLock, refs: string[], pin: (prefix: string) => SetPin | undefined,
): void {
  const prefixes = [...new Set(refs.map((ref) => ref.split(":")[0]))].sort();
  const mismatches: string[] = [];
  let missing = false;
  let upgraded = false;
  for (const prefix of prefixes) {
    if (!Object.hasOwn(lock.sets, prefix)) continue;
    const old = lock.sets[prefix];
    const current = pin(prefix);
    if (!current) {
      missing = true;
      mismatches.push(`${prefix}: ${old.package}@${old.version} → missing set`);
    } else if (current.package !== old.package || current.version !== old.version) {
      upgraded = true;
      mismatches.push(`${prefix}: ${old.package}@${old.version} → ${current.package}@${current.version}`);
    }
  }
  if (mismatches.length) {
    if (missing) mismatches.push("Install the missing sets or remove their references from the configuration.");
    if (upgraded) mismatches.push("Run iconfn diff, then iconfn generate --update-lock to accept upgraded sets.");
    throw new Error(`Icon sets differ from ${lockName}:\n${mismatches.join("\n")}`);
  }
}

export function snapshotIcon(icon: ResolvedIcon): LockedIcon {
  const { prefix, name, body, width, height } = icon;
  const { instanceParts } = prepareIconBody(body, `${prefix}:${name}`, "Lock");
  // XML rejects NUL, so an input body cannot imitate an inserted ID boundary.
  const bodySha256 = createHash("sha256").update(instanceParts.join("\u0000")).digest("hex");
  return { bodySha256, width, height };
}

export function renderLock(icons: ResolvedIcon[], configName: string, old?: IconLock, bindings: IconMappings = {}) {
  const sets = new Map<string, SetPin>();
  const snapshots = new Map<string, LockedIcon>();
  for (const icon of icons) {
    const { prefix, name, set: { package: pkg, version } } = icon;
    const ref = `${prefix}:${name}`;
    if (!sets.has(prefix)) sets.set(prefix, { package: pkg, version });
    if (!snapshots.has(ref)) snapshots.set(ref, snapshotIcon(icon));
  }
  const configs = new Map(Object.entries(old?.configs ?? {}));
  configs.set(configName, {
    sets: Object.fromEntries([...sets.keys()].sort().map((prefix) => [prefix, sets.get(prefix)!])),
    icons: Object.fromEntries([...snapshots.keys()].sort().map((ref) => [ref, snapshots.get(ref)!])),
    ...(Object.keys(bindings).length ? { bindings } : {}),
  });
  const lock: IconLock = {
    schemaVersion: 1,
    configs: Object.fromEntries([...configs.keys()].sort().map((name) => [name, configs.get(name)!])),
  };
  const otherPending = (old?.pendingOutputs ?? []).filter((name) => name !== configName);
  const pendingOutputs = [...otherPending, configName].sort();
  const serialize = (snapshot: IconLock) => `${JSON.stringify(snapshot, null, 2)}\n`;
  return {
    complete: serialize({ ...lock, ...(otherPending.length ? { pendingOutputs: otherPending.sort() } : {}) }),
    pending: serialize({ ...lock, pendingOutputs }),
    rollback: serialize({ schemaVersion: 1, configs: old?.configs ?? {}, pendingOutputs }),
  };
}
