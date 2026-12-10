// CLI-58 Done check: runs with `node --test` and no installed dependencies.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  joinNativeValue, maxNativeShards, nativeKey, nativeKeyCount, nativeShardKey, nativeShardLength, splitNativeValue,
} from "../src/auth/native-value.ts";

const windowsBlobBytes = 2560;
// A period of 7 keeps every shard different, so reordered shards change the value.
const session = (length) => JSON.stringify({ accessToken: `test-access-token-${"abcdefg".repeat(Math.ceil(length / 7))}` });
const large = session(3000);

function stored(value = large) {
  const entries = splitNativeValue(value);
  assert.ok(entries, "the value fits the shard limit");
  return entries;
}

test("a value over 2,560 bytes splits into shards of at most 1,200 code units and joins back exactly", () => {
  assert.ok(Buffer.byteLength(large, "utf16le") > windowsBlobBytes);
  const entries = stored();
  assert.equal(entries.length, Math.ceil(large.length / nativeShardLength));
  // The header shares the first entry, which still fits one Windows credential value.
  assert.ok(Buffer.byteLength(entries[0], "utf16le") <= windowsBlobBytes);
  assert.equal(entries.slice(1).join(""), large.slice(nativeShardLength));
  for (const entry of entries.slice(1)) assert.ok(entry.length <= nativeShardLength);
  assert.equal(joinNativeValue(entries), large);

  const key = nativeKey("00000000-0000-4000-8000-000000000001", entries.length);
  assert.equal(nativeKeyCount(key), entries.length);
  assert.equal(nativeShardKey(key, 0), key);
  assert.equal(nativeShardKey(key, 2), `${key}#2`);
});

test("a surrogate pair stays in one shard", () => {
  const value = `${"a".repeat(nativeShardLength - 1)}\u{1F511}${"b".repeat(10)}`;
  const entries = stored(value);
  assert.ok(entries.slice(1).every((entry) => !/^[\uDC00-\uDFFF]/u.test(entry)));
  assert.equal(joinNativeValue(entries), value);
});

test("a missing shard, a wrong count and a hash mismatch are each rejected", () => {
  const entries = stored();
  assert.ok(entries.length >= 3);
  const tampered = [...entries];
  tampered[1] = `${tampered[1].slice(0, -1)}1`;
  const wrongCount = entries[0].replace(`:${entries.length}:`, `:${entries.length - 1}:`);
  for (const [label, candidate] of [
    ["missing shard", [entries[0], null, ...entries.slice(2)]],
    ["missing last shard", entries.slice(0, -1)],
    ["header count below the stored count", [wrongCount, ...entries.slice(1, -1)]],
    ["extra shard", [...entries, entries[1]]],
    ["hash mismatch", tampered],
    ["shards out of order", [entries[0], entries[2], entries[1], ...entries.slice(3)]],
    ["unknown format version", [entries[0].replace("clifn-native:1:", "clifn-native:2:"), ...entries.slice(1)]],
  ]) {
    assert.equal(joinNativeValue(candidate), undefined, label);
  }
});

test(`a value over ${maxNativeShards} shards is refused`, () => {
  assert.ok(splitNativeValue("x".repeat(maxNativeShards * nativeShardLength)));
  assert.equal(splitNativeValue("x".repeat(maxNativeShards * nativeShardLength + 1)), undefined);
});

test("a header-less CLI-18 value reads as itself", () => {
  const legacy = session(100);
  assert.equal(nativeKeyCount("00000000-0000-4000-8000-000000000001"), 1);
  assert.equal(joinNativeValue([legacy]), legacy);
  assert.equal(joinNativeValue([legacy, legacy]), undefined);
});
