import { parseDocument } from "yaml";
import { isGlob, isPathKind, isRelativePath, slugPattern } from "./paths.js";
import { pathKinds, type FeatureMap, type FeatureMapFailure, type FeatureMapResult } from "./types.js";

type ObjectValue = Record<string, unknown>;
type Check = (value: unknown) => boolean;

function isRecord(value: unknown): value is ObjectValue {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const nonempty: Check = (value) => typeof value === "string" && /\S/.test(value);
const slug: Check = (value) => typeof value === "string" && slugPattern.test(value);
const title: Check = (value) => typeof value === "string" && nonempty(value) && Array.from(value).length <= 120;

function validId(value: unknown): string | undefined {
  try {
    if (!isRecord(value) || !Object.hasOwn(value, "id")) return undefined;
    const id = value.id;
    return typeof id === "string" && slugPattern.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function validateMap(value: unknown): FeatureMapResult {
  const failures: FeatureMapFailure[] = [];
  function fail(code: FeatureMapFailure["code"], path?: string, detail?: FeatureMapFailure["detail"]) {
    failures.push({ code, ...(path === undefined ? {} : { path }), ...(detail ? { detail } : {}) });
  }
  function object(value: unknown, path: string, allowed: string[]): value is ObjectValue {
    if (!isRecord(value)) {
      fail("FEATURE_MAP_MALFORMED", path);
      return false;
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (!allowed.includes(key)) fail("FEATURE_MAP_MALFORMED", path ? `${path}.${key}` : key);
    }
    return true;
  }
  function field(record: ObjectValue, key: string, path: string, check: Check, optional = false) {
    if (!Object.hasOwn(record, key)) {
      if (!optional) fail("FEATURE_MAP_MISSING_FIELD", path);
    } else if (!check(record[key])) {
      fail("FEATURE_MAP_MALFORMED", path);
    }
  }
  function array(record: ObjectValue, key: string, path: string, visit: (item: unknown, at: string) => void, optional = false) {
    field(record, key, path, (items) => Array.isArray(items) && items.length > 0, optional);
    const items = record[key];
    if (Object.hasOwn(record, key) && Array.isArray(items)) {
      for (let index = 0; index < items.length; index++) {
        visit(Object.hasOwn(items, index) ? items[index] : undefined, `${path}[${index}]`);
      }
    }
  }
  function checkGlob(value: unknown, path: string) {
    if (typeof value !== "string") fail("FEATURE_MAP_MALFORMED", path);
    else if (!isGlob(value)) fail("FEATURE_MAP_GLOB_UNSUPPORTED", path);
  }
  function checkText(value: unknown, path: string) {
    if (!nonempty(value)) fail("FEATURE_MAP_MALFORMED", path);
  }
  function checkPaths(record: ObjectValue, path: string) {
    field(record, "paths", path, isRecord);
    const paths = record.paths;
    if (!Object.hasOwn(record, "paths") || !isRecord(paths)) return;
    for (const kind of pathKinds) {
      if (!Object.hasOwn(paths, kind)) fail("FEATURE_MAP_PATH_KIND_MISSING", path, { kind });
    }
    for (const kind of Object.getOwnPropertyNames(paths)) {
      const at = `${path}.${kind}`;
      if (!isPathKind(kind)) {
        fail("FEATURE_MAP_PATH_KIND_UNKNOWN", at, { kind });
        continue;
      }
      const proof = paths[kind];
      if (!isRecord(proof) || Object.getOwnPropertyNames(proof).length !== 1 ||
        !(Object.hasOwn(proof, "flow") && typeof proof.flow === "string" && isRelativePath(proof.flow) ||
          Object.hasOwn(proof, "manual") && nonempty(proof.manual) ||
          Object.hasOwn(proof, "notApplicable") && nonempty(proof.notApplicable))) {
        fail("FEATURE_MAP_PROOF_INVALID", at);
      }
    }
  }

  if (!object(value, "", ["schemaVersion", "id", "title", "ownedPaths", "entryPoints", "invariants", "subFeatures"])) {
    return { ok: false, failures };
  }
  field(value, "schemaVersion", "schemaVersion", (version) => version === 1);
  field(value, "id", "id", slug);
  field(value, "title", "title", title);
  array(value, "ownedPaths", "ownedPaths", checkGlob);
  array(value, "entryPoints", "entryPoints", checkText);
  array(value, "invariants", "invariants", checkText, true);

  const subIds = new Set<string>();
  array(value, "subFeatures", "subFeatures", (sub, path) => {
    if (!object(sub, path, ["id", "title", "reach", "ownedPaths", "paths"])) return;
    field(sub, "id", `${path}.id`, slug);
    if (typeof sub.id === "string" && slug(sub.id)) {
      if (subIds.has(sub.id)) fail("FEATURE_MAP_DUPLICATE_ID", `${path}.id`);
      subIds.add(sub.id);
    }
    field(sub, "title", `${path}.title`, nonempty);
    field(sub, "reach", `${path}.reach`, nonempty);
    array(sub, "ownedPaths", `${path}.ownedPaths`, checkGlob, true);
    checkPaths(sub, `${path}.paths`);
  });
  return failures.length ? { ok: false, failures } : { ok: true, map: value as unknown as FeatureMap, failures: [] };
}

export function validateFeatureMap(value: unknown): FeatureMapResult {
  try {
    return validateMap(value);
  } catch {
    return { ok: false, failures: [{ code: "FEATURE_MAP_MALFORMED" }] };
  }
}

export function parseFeatureMap(text: unknown, { path }: { path: string }): FeatureMapResult {
  let value: unknown;
  try {
    if (typeof text !== "string") throw new Error("Expected Markdown text");
    const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
    if (!opening) throw new Error("Expected YAML front matter at the start of the file");
    const body = text.slice(opening[0].length);
    const closing = /(?:^|\n)(?=---[ \t]*(?:\r?\n|$))/.exec(body);
    if (!closing) throw new Error("Expected a closing YAML front matter fence");
    const document = parseDocument(body.slice(0, closing.index + closing[0].length), { schema: "core", version: "1.2", stringKeys: true });
    if (document.errors.length || document.warnings.length) {
      throw document.errors[0] ?? document.warnings[0];
    }
    value = document.toJS({ maxAliasCount: 100 });
  } catch (error) {
    return {
      ok: false,
      failures: [{ code: "FEATURE_MAP_PARSE", detail: { file: path, message: error instanceof Error ? error.message : "Invalid YAML" } }],
    };
  }
  const result = validateFeatureMap(value);
  const fileName = path.split("/").at(-1);
  const id = validId(value);
  if (id === undefined || fileName === `${id}.md`) return result;
  return { ok: false, failures: [...result.failures, { code: "FEATURE_MAP_ID_MISMATCH", path: "id", detail: { file: path } }] };
}

export function validateFeatureMaps(maps: readonly unknown[]): { ok: boolean; failures: FeatureMapFailure[] } {
  const seen = new Set<string>();
  const failures: FeatureMapFailure[] = [];
  for (let index = 0; index < maps.length; index++) {
    const value = Object.hasOwn(maps, index) ? maps[index] : undefined;
    const result = validateFeatureMap(value);
    for (const failure of result.failures) {
      failures.push({ ...failure, path: failure.path ? `[${index}].${failure.path}` : `[${index}]` });
    }
    const id = validId(value);
    if (id === undefined) continue;
    if (seen.has(id)) failures.push({ code: "FEATURE_MAP_DUPLICATE_ID", path: `[${index}].id` });
    seen.add(id);
  }
  return { ok: failures.length === 0, failures };
}
