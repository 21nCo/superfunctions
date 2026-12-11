import { createHash } from "node:crypto";

/**
 * The format of one value stored as native keychain entries. Windows limits a generic credential's
 * blob to 2,560 bytes (1,280 UTF-16 code units), so a value is split into shards that each fit with
 * the header. A value that fits in one shard is stored as it is, as CLI-18 stored it. Otherwise the
 * first entry holds the header and the first shard, and shard n > 0 has the key `<key>#<n>`. The key
 * of a value with more than one shard ends with `~<count>`, so it can be deleted without a read.
 * This module imports only `node:` built-ins and uses erasable syntax, so Node runs it directly.
 */
export const nativeShardLength = 1200;
export const maxNativeShards = 16;

const headerPrefix = "clifn-native:";
const headerPattern = /^clifn-native:1:([1-9][0-9]?):([A-Za-z0-9_-]{43}):/u;

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

/** The keychain key of a value with this many entries. */
export function nativeKey(base: string, count: number): string {
  return count === 1 ? base : `${base}~${count}`;
}

/** How many entries the value under a key spans. A CLI-18 key names a single entry. */
export function nativeKeyCount(key: string): number {
  return Number(/~([2-9]|1[0-6])$/u.exec(key)?.[1] ?? 1);
}

/** The keychain key of a value's shard. */
export function nativeShardKey(key: string, index: number): string {
  return index === 0 ? key : `${key}#${index}`;
}

/** The keychain keys of every entry of the value under a key, first to last. */
export function nativeShardKeys(key: string): string[] {
  return Array.from({ length: nativeKeyCount(key) }, (_, index) => nativeShardKey(key, index));
}

/** The entries that store a value, first to last, or undefined when it needs more than the shard limit. */
export function splitNativeValue(value: string): string[] | undefined {
  const shards: string[] = [];
  let start = 0;
  do {
    let end = Math.min(start + nativeShardLength, value.length);
    // A lone surrogate does not survive a native string conversion, so a pair stays in one shard.
    const last = value.charCodeAt(end - 1);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
    shards.push(value.slice(start, end));
    start = end;
  } while (start < value.length && shards.length < maxNativeShards);
  if (start < value.length) return undefined;
  if (shards.length === 1) return shards;
  shards[0] = `${headerPrefix}1:${shards.length}:${digest(value)}:${shards[0]}`;
  return shards;
}

/** The value stored in these entries, or undefined when one is missing, the count is wrong or the hash
 * differs. It never returns part of a value. A header-less value, as CLI-18 wrote it, is one entry. */
export function joinNativeValue(entries: readonly (string | null | undefined)[]): string | undefined {
  const [first] = entries;
  if (typeof first !== "string" || !entries.every((entry) => typeof entry === "string")) return undefined;
  if (!first.startsWith(headerPrefix)) return entries.length === 1 ? first : undefined;
  const match = headerPattern.exec(first);
  if (!match || Number(match[1]) !== entries.length || Number(match[1]) > maxNativeShards) return undefined;
  const value = first.slice(match[0].length) + entries.slice(1).join("");
  return digest(value) === match[2] ? value : undefined;
}
