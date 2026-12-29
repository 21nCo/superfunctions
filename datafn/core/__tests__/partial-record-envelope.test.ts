import { describe, expect, it } from "vitest";
import {
  DATAFN_PARTIAL_RECORD_VERSION,
  DATAFN_PARTIAL_RECORD_VERSIONS,
  decodeRecordEnvelope,
  encodeRecordEnvelope,
  negotiatePartialRecordVersion,
  ok,
  readRowRevision,
  unwrapEnvelope,
  type DatafnFullRecord,
  type DatafnPartialRecord,
  type DatafnServerCapabilities,
  type DatafnSyncRecord,
} from "../src/index.js";

const full: DatafnFullRecord = {
  kind: "full",
  resource: "user",
  id: "user:1",
  rev: 4,
  fields: { name: "Example User", nickname: null, tags: ["a"], address: { city: null } },
};
const partial: DatafnPartialRecord = {
  kind: "partial",
  resource: "user",
  id: "user:1",
  rev: null,
  fields: { name: "Example User", nickname: null },
  removed: ["salary"],
};

/** A list of one hole, whose index 0 answers with the inherited `entry`. */
function holeInheriting(entry: string): unknown[] {
  return Object.setPrototypeOf(new Array(1), Object.assign(Object.create(Array.prototype), { 0: entry }));
}

/** Encodes, sends as JSON and decodes. */
function roundTrip(record: DatafnSyncRecord): DatafnSyncRecord {
  const wire = JSON.stringify(unwrapEnvelope(encodeRecordEnvelope(record)));
  return unwrapEnvelope(decodeRecordEnvelope(JSON.parse(wire)));
}

describe("partial-record envelope round trip", () => {
  it.each<[string, DatafnSyncRecord]>([
    ["a full row", full],
    ["a partial row", partial],
    ["a full row without fields", { ...full, fields: {} }],
    ["a partial row with nothing to remove", { ...partial, removed: [] }],
    ["a partial row that only removes", { ...partial, fields: {} }],
    ["revision 0", { ...full, rev: 0 }],
    ["an unknown revision", { ...partial, rev: null }],
    ["an id with surrounding whitespace", { ...partial, id: "user:1 " }],
    ["an id of only whitespace", { ...partial, id: " " }],
    ["a full row with an id of only whitespace", { ...full, id: "\t " }],
    ["a field name of only whitespace", { ...partial, fields: { " ": 1 }, removed: ["  "] }],
    ["nested JSON values", { ...full, fields: { doc: { list: [1, -2.5, "", false, null, { a: [] }], empty: {} } } }],
    ["one object used by two fields", { ...full, fields: { a: full.fields.address, b: full.fields.address } }],
    ["field names that exist on every object", { ...partial, fields: { toString: "a" }, removed: ["valueOf"] }],
  ])("keeps %s", (_name, record) => {
    expect(roundTrip(record)).toStrictEqual(record);
  });

  it("tells null, removed and omitted fields apart", () => {
    const decoded = roundTrip(partial) as DatafnPartialRecord;
    expect(decoded.fields.nickname).toBeNull();
    expect(decoded.removed).toEqual(["salary"]);
    expect("salary" in decoded.fields).toBe(false);
    expect("email" in decoded.fields).toBe(false);
    expect(decoded.removed).not.toContain("email");
  });

  it("keeps the revision out of the fields, so a partial row certifies nothing", () => {
    expect(roundTrip(partial).rev).toBeNull();
    expect(readRowRevision(roundTrip(partial).fields)).toBeUndefined();
  });

  it("does not share its containers with the input", () => {
    const encoded = unwrapEnvelope(encodeRecordEnvelope(partial));
    expect(encoded).toStrictEqual({ partialRecordVersion: "1", ...partial });
    expect(encoded.fields).not.toBe(partial.fields);
    const nested = unwrapEnvelope(encodeRecordEnvelope(full)).fields;
    expect(nested.tags).not.toBe(full.fields.tags);
    expect(nested.address).not.toBe(full.fields.address);
  });
});

describe("partial-record envelope versions", () => {
  it.each(["2", "0", "", " 1", "1.0"])("refuses version %j and returns no data", (version) => {
    const decoded = decodeRecordEnvelope({ ...partial, partialRecordVersion: version });
    expect(decoded).toStrictEqual({
      ok: false,
      error: {
        code: "DATAFN_UNSUPPORTED_PROTOCOL_VERSION",
        message: `Unsupported DataFn partial-record version: ${version}`,
        details: { path: "partialRecordVersion" },
      },
    });
  });

  it("reports the version of a newer envelope whose shape it does not know", () => {
    expect(decodeRecordEnvelope({ partialRecordVersion: "2", rows: [] })).toMatchObject({
      ok: false,
      error: { code: "DATAFN_UNSUPPORTED_PROTOCOL_VERSION" },
    });
  });

  it.each([undefined, null, 1, ["1"]])("refuses the non-string version %j", (version) => {
    expect(decodeRecordEnvelope({ ...partial, partialRecordVersion: version })).toMatchObject({
      ok: false,
      error: { code: "DFQL_INVALID", details: { path: "partialRecordVersion" } },
    });
  });

  it("does not let a caller add a supported version", () => {
    expect(() => (DATAFN_PARTIAL_RECORD_VERSIONS as unknown as string[]).push("2")).toThrow(TypeError);
    expect(decodeRecordEnvelope({ ...partial, partialRecordVersion: "2" }).ok).toBe(false);
  });

  it("does not encode a version it does not know", () => {
    expect(encodeRecordEnvelope(partial, "2" as never)).toMatchObject({
      ok: false,
      error: { code: "DATAFN_UNSUPPORTED_PROTOCOL_VERSION" },
    });
  });
});

describe("partial-record envelope validation", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["an unknown kind", { kind: "delta" }, "kind"],
    ["an unknown property", { cleared: ["salary"] }, "cleared"],
    ["a full row with removals", { kind: "full" }, "removed"],
    ["a blank resource", { resource: " " }, "resource"],
    ["an empty id", { id: "" }, "id"],
    ["a missing id", { id: undefined }, "id"],
    ["a numeric id", { id: 1 }, "id"],
    ["a missing revision", { rev: undefined }, "rev"],
    ["a text revision", { rev: "5" }, "rev"],
    ["missing fields", { fields: undefined }, "fields"],
    ["a list of fields", { fields: [] }, "fields"],
    ["an id field", { fields: { id: "user:2" } }, "fields.id"],
    ["a revision field", { fields: { $rev: 9 } }, "fields.$rev"],
    ["a prototype field", { fields: JSON.parse('{"__proto__":{"admin":true}}') }, "fields.__proto__"],
    ["an undefined value", { fields: { name: undefined } }, "fields.name"],
    ["missing removals", { removed: undefined }, "removed"],
    ["a removed id", { removed: ["id"] }, "removed[0]"],
    ["a removed revision", { removed: ["$rev"] }, "removed[0]"],
    ["a non-string removal", { removed: ["salary", null] }, "removed[1]"],
    ["a repeated removal", { removed: ["salary", "salary"] }, "removed[1]"],
    // record-envelope-materializes-inherited-removal
    ["a removal list with a hole", { removed: Object.assign(new Array(2), { 0: "salary" }) }, "removed"],
    ["a removal behind a getter", { removed: Object.defineProperty([1], 0, { get: () => "salary", enumerable: true }) }, "removed[0]"],
    ["a removal that is only inherited", { removed: holeInheriting("salary") }, "removed"],
    ["a field both set and removed", { removed: ["nickname"] }, "removed[0]"],
  ])("refuses %s, sent or received", (_name, change, path) => {
    const refused = { ok: false, error: { code: "DFQL_INVALID", details: { path } } };
    const record = { ...partial, ...change };
    expect(decodeRecordEnvelope({ partialRecordVersion: "1", ...record })).toMatchObject(refused);
    expect(encodeRecordEnvelope(record as DatafnSyncRecord)).toMatchObject(refused);
  });

  it.each([undefined, -1, 1.5, -0, "5"])("refuses %j as the revision of a full record", (rev) => {
    const refused = { ok: false, error: { code: "DFQL_INVALID", details: { path: "rev" } } };
    const record = { ...full, rev } as DatafnFullRecord;
    expect(decodeRecordEnvelope({ partialRecordVersion: "1", ...record })).toMatchObject(refused);
    expect(encodeRecordEnvelope(record)).toMatchObject(refused);
  });

  it.each([0, 5])("does not encode a partial record with revision %j", (rev) => {
    // @ts-expect-error a partial record has no revision number
    const record: DatafnPartialRecord = { ...partial, rev };
    expect(encodeRecordEnvelope(record)).toMatchObject({
      ok: false,
      error: { code: "DFQL_INVALID", details: { path: "rev" } },
    });
  });

  it.each([0, 5])("does not decode a partial record with revision %j", (rev) => {
    expect(decodeRecordEnvelope({ partialRecordVersion: "1", ...partial, rev })).toMatchObject({
      ok: false,
      error: { code: "DFQL_INVALID", details: { path: "rev" } },
    });
  });

  // record-envelope-lossy-json-values: JSON would drop or change each of these.
  it.each<[string, unknown, string]>([
    ["Infinity", Infinity, ""],
    ["-Infinity", -Infinity, ""],
    ["NaN", NaN, ""],
    ["a bigint", 1n, ""],
    ["a function", () => 1, ""],
    ["a symbol", Symbol("test"), ""],
    ["a Date", new Date(0), ""],
    ["a Map", new Map([["a", 1]]), ""],
    ["a nested undefined", { city: undefined }, ".city"],
    ["a nested Infinity", { list: [1, { max: Infinity }] }, ".list[1].max"],
    ["an undefined list entry", [1, undefined], "[1]"],
    ["a list with a hole", new Array(1), ""],
    ["a list with a hole and a property", Object.assign(new Array(1), { extra: 1 }), ""],
    ["a list with a property", Object.assign([1], { extra: 1 }), ""],
    ["a symbol key", { [Symbol("test")]: 1 }, ""],
    ["a non-enumerable property", Object.defineProperty({}, "hidden", { value: 1 }), ""],
    ["a toJSON method", { toJSON: () => "other" }, ".toJSON"],
    // record-envelope-loses-negative-zero-sign
    ["-0", -0, ""],
    ["a nested -0", { list: [0, -0] }, ".list[1]"],
    // record-envelope-serializes-unvalidated-field-values
    ["a list with an inherited toJSON method", new (class extends Array { toJSON() { return null; } })(), ".toJSON"],
    ["a nested getter", { get city() { return "Example City"; } }, ".city"],
    ["a list entry behind a getter", Object.defineProperty([1], 0, { get: () => 1, enumerable: true }), "[0]"],
    // envelope-nested-prototype-pollution
    ["a nested __proto__ key", JSON.parse('{"a":[{"__proto__":{"admin":true}}]}'), ".a[0].__proto__"],
    ["a nested constructor key", { a: { constructor: { prototype: {} } } }, ".a.constructor"],
    ["a nested prototype key", [{ prototype: {} }], "[0].prototype"],
  ])("refuses %s as a field value, sent or received", (_name, value, path) => {
    const refused = { ok: false, error: { code: "DFQL_INVALID", details: { path: `fields.value${path}` } } };
    for (const record of [full, partial]) {
      const changed = { ...record, fields: { ...record.fields, value } };
      expect(encodeRecordEnvelope(changed)).toMatchObject(refused);
      expect(decodeRecordEnvelope({ partialRecordVersion: "1", ...changed })).toMatchObject(refused);
    }
  });

  const notOrdinary = { ok: false, error: { code: "DFQL_INVALID", details: { path: "fields.value" } } };

  it.each<[string, object]>([
    ["Boolean", new Boolean(true)],
    ["Number", new Number(1)],
    ["String", new String("a")],
    ["BigInt", Object(1n)],
    ["Date", new Date(0)],
  ])("does not encode a %s object without its prototype", (_name, object) => {
    const value = Object.setPrototypeOf(object, null);
    expect(encodeRecordEnvelope({ ...partial, fields: { value } })).toMatchObject(notOrdinary);
  });

  const { rawJSON } = JSON as { rawJSON?: (text: string) => unknown };
  it.skipIf(!rawJSON)("does not encode a JSON.rawJSON object", () => {
    const value = rawJSON!("9007199254740993");
    expect(encodeRecordEnvelope({ ...partial, fields: { value } })).toMatchObject(notOrdinary);
  });

  it("encodes an ordinary object without a prototype", () => {
    const value = Object.assign(Object.create(null), { city: "Example City" });
    expect(unwrapEnvelope(encodeRecordEnvelope({ ...partial, fields: { value } })).fields)
      .toEqual({ value: { city: "Example City" } });
  });

  // record-envelope-serializes-unvalidated-field-values: the second read would drop the field.
  it("refuses a field whose getter answers differently on each read", () => {
    let reads = 0;
    const fields = Object.defineProperty({}, "name", {
      enumerable: true,
      get: () => (reads++ === 0 ? "Example User" : undefined),
    });
    expect(encodeRecordEnvelope({ ...full, fields })).toMatchObject({
      ok: false,
      error: { code: "DFQL_INVALID", details: { path: "fields.name" } },
    });
    expect(reads).toBe(0);
  });

  it("refuses a number too large for JSON.parse to keep", () => {
    const wire = JSON.stringify({ partialRecordVersion: "1", ...full, fields: { n: 0 } }).replace('"n":0', '"n":1e999');
    expect(decodeRecordEnvelope(JSON.parse(wire))).toMatchObject({ ok: false, error: { details: { path: "fields.n" } } });
  });

  it("refuses cycles and very deep values without throwing", () => {
    const cycle: Record<string, unknown> = {};
    cycle.left = cycle.right = cycle;
    const deep: unknown = JSON.parse("[".repeat(50_000) + "]".repeat(50_000));
    for (const value of [cycle, deep]) {
      expect(encodeRecordEnvelope({ ...full, fields: { value } })).toMatchObject({
        ok: false,
        error: { code: "DFQL_INVALID" },
      });
    }
  });

  it("refuses nested sharing that would multiply the copy", () => {
    let value: unknown = ["a"];
    for (let level = 0; level < 24; level++) value = [value, value];
    expect(encodeRecordEnvelope({ ...full, fields: { value } })).toMatchObject({
      ok: false,
      error: { code: "DFQL_INVALID", message: "Invalid record envelope: too many repeated values" },
    });
  });

  it("does not count a large value without sharing as repeated", () => {
    const list = Array.from({ length: 1_000_001 }, () => 0);
    expect(decodeRecordEnvelope({ partialRecordVersion: "1", ...full, fields: { list } }).ok).toBe(true);
  });

  it.each<[string, PropertyKey, string]>([
    ["non-enumerable", "cleared", "cleared"],
    ["symbol", Symbol("test"), "Symbol(test)"],
  ])("refuses an unknown %s property, sent or received", (_name, key, path) => {
    const refused = { ok: false, error: { code: "DFQL_INVALID", details: { path } } };
    const hide = <T extends object>(target: T): T =>
      Object.defineProperty(target, key, { value: 1, enumerable: typeof key === "symbol" });
    expect(decodeRecordEnvelope(hide({ partialRecordVersion: "1", ...partial }))).toMatchObject(refused);
    expect(encodeRecordEnvelope(hide({ ...partial }))).toMatchObject(refused);
  });

  it.each([null, undefined, "1", [], new Date(0)])("refuses %j", (value) => {
    expect(decodeRecordEnvelope(value)).toMatchObject({ ok: false, error: { code: "DFQL_INVALID" } });
    expect(encodeRecordEnvelope(value as never)).toMatchObject({ ok: false, error: { code: "DFQL_INVALID" } });
  });

  it("ignores envelope properties that are inherited", () => {
    const inherited = Object.create({ partialRecordVersion: "1", ...partial });
    expect(decodeRecordEnvelope(inherited).ok).toBe(false);
  });
});

describe("partial-record negotiation", () => {
  it.each<[unknown, string | undefined]>([
    [DATAFN_PARTIAL_RECORD_VERSIONS, DATAFN_PARTIAL_RECORD_VERSION],
    [["2", "1"], "1"],
    [["2"], undefined],
    [["1", null], undefined],
    [["1", 2], undefined],
    [Object.assign(new Array(2), { 0: "1" }), undefined],
    [holeInheriting("1"), undefined],
    [[], undefined],
    ["1", undefined],
    [undefined, undefined],
  ])("answers %j with %j", (offered, expected) => {
    expect(negotiatePartialRecordVersion(offered)).toBe(expected);
  });

  it("finds no version in the capabilities servers announce today", () => {
    const capabilities: DatafnServerCapabilities = { revisions: true };
    expect(negotiatePartialRecordVersion(capabilities.partialRecords)).toBeUndefined();
  });
});

describe("full-read rows", () => {
  const row = { id: "user:1", name: "Example User", nickname: null, $rev: 4 };

  it("keep their wire shape and revision", () => {
    expect(JSON.stringify(ok({ records: { user: [row] } }))).toBe(
      '{"ok":true,"result":{"records":{"user":[{"id":"user:1","name":"Example User","nickname":null,"$rev":4}]}}}',
    );
    expect(readRowRevision(row)).toBe(4);
  });

  it("are never taken for a record envelope", () => {
    expect(decodeRecordEnvelope(row)).toMatchObject({ ok: false, error: { code: "DFQL_INVALID" } });
  });
});
