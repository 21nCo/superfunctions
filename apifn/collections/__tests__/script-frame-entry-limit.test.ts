import { DefaultSerializer } from "node:v8";
import { runInNewContext } from "node:vm";
import { assertionFrames, decodeAssertionFrame, decodeCookieFrame, encodeCookieFrame } from "../src/runner/assertion-transport.js";
import { createMeter, MAX_FRAME_ENTRIES } from "../src/runner/response-transport.js";

const meter = () => createMeter("Cookie data");

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) + 128);
  bytes.push(value);
  return bytes;
}

const rawBytes = (value: unknown): number[] => [...encodeCookieFrame(value, meter())];
const TAG_LIST = rawBytes([])[0];
const TAG_MAP = rawBytes(new Map())[0];
const TAG_SET = rawBytes(new Set())[0];

const buildSetFrame = (size: number, body: number[] = []): Uint8Array =>
  Uint8Array.from([TAG_SET, ...encodeVarint(size), ...body]);

const buildMapFrame = (size: number, body: number[] = []): Uint8Array =>
  Uint8Array.from([TAG_MAP, ...encodeVarint(size), ...body]);

const buildListFrame = (items: Uint8Array[]): Uint8Array => {
  const total = items.reduce((sum, item) => sum + item.byteLength, 0);
  const header = Uint8Array.from([TAG_LIST, ...encodeVarint(items.length)]);
  const out = new Uint8Array(header.byteLength + total);
  out.set(header, 0);
  let offset = header.byteLength;
  for (const item of items) {
    out.set(item, offset);
    offset += item.byteLength;
  }
  return out;
};

const integerItems = (length: number, start = 0): number[] => {
  const bytes: number[] = [];
  for (let index = 0; index < length; index++) bytes.push(...rawBytes(start + index));
  return bytes;
};

const integerPairs = (length: number, start = 0): number[] => {
  const bytes: number[] = [];
  for (let index = 0; index < length; index++) bytes.push(...rawBytes(start + index), ...rawBytes(index));
  return bytes;
};

const entryLimitError = (messageMatch: string) =>
  expect.objectContaining({
    message: expect.stringContaining(messageMatch),
    cause: expect.objectContaining({
      message: expect.stringContaining(String(MAX_FRAME_ENTRIES)),
    }),
  });

describe("script frame Set and Map entry limit", () => {
  it("uses 4,096 as the shared entry limit", () => {
    expect(MAX_FRAME_ENTRIES).toBe(4_096);
  });

  it("accepts a Set and a Map at the limit and refuses one entry more when encoding", () => {
    const exactSet = new Set(Array.from({ length: MAX_FRAME_ENTRIES }, (_, index) => index));
    const exactMap = new Map(Array.from({ length: MAX_FRAME_ENTRIES }, (_, index) => [index, `v${index}`]));

    expect(decodeCookieFrame<Set<number>>(encodeCookieFrame(exactSet, meter())).size).toBe(MAX_FRAME_ENTRIES);
    expect(decodeCookieFrame<Map<number, string>>(encodeCookieFrame(exactMap, meter())).size).toBe(MAX_FRAME_ENTRIES);

    const overSet = new Set(Array.from({ length: MAX_FRAME_ENTRIES + 1 }, (_, index) => index));
    const overMap = new Map(Array.from({ length: MAX_FRAME_ENTRIES + 1 }, (_, index) => [index, index]));
    const bufferSpy = vi.spyOn(Buffer, "from");
    const serializerSpy = vi.spyOn(DefaultSerializer.prototype, "writeValue");
    const valuesSpy = vi.spyOn(Set.prototype, "values");
    const entriesSpy = vi.spyOn(Map.prototype, "entries");
    try {
      expect(() => encodeCookieFrame(overSet, meter())).toThrow(entryLimitError("cannot be sent"));
      expect(() => encodeCookieFrame(overMap, meter())).toThrow(entryLimitError("cannot be sent"));
      expect(bufferSpy).not.toHaveBeenCalled();
      expect(serializerSpy).not.toHaveBeenCalled();
      expect(valuesSpy).not.toHaveBeenCalled();
      expect(entriesSpy).not.toHaveBeenCalled();
    } finally {
      bufferSpy.mockRestore();
      serializerSpy.mockRestore();
      valuesSpy.mockRestore();
      entriesSpy.mockRestore();
    }
  });

  it("applies the limit across several Sets and Maps together when encoding", () => {
    const half = Math.floor(MAX_FRAME_ENTRIES / 2);
    const rest = MAX_FRAME_ENTRIES - half;
    const atLimit = {
      first: new Set(Array.from({ length: half }, (_, index) => BigInt(index))),
      second: new Map(Array.from({ length: rest - 2 }, (_, index) => [`k${index}`, index])),
      nested: new Set([new Map([["last", 1]])]),
      emptySet: new Set(),
      emptyMap: new Map(),
    };
    // `nested` holds two entries: the Map, and the one entry of that Map.
    expect(atLimit.first.size + atLimit.second.size + atLimit.nested.size + 1).toBe(MAX_FRAME_ENTRIES);

    const decoded = decodeCookieFrame<typeof atLimit>(encodeCookieFrame(atLimit, meter()));
    expect(decoded.first.size).toBe(half);
    expect(decoded.second.size).toBe(rest - 2);
    expect(decoded.nested.size).toBe(1);
    expect(decoded.emptySet.size).toBe(0);
    expect(decoded.emptyMap.size).toBe(0);

    const overSiblings = [
      new Set(Array.from({ length: half }, (_, index) => index)),
      new Map(Array.from({ length: rest + 1 }, (_, index) => [index, index])),
    ];
    const overNested = new Set([
      ...Array.from({ length: half - 1 }, (_, index) => index),
      new Map(Array.from({ length: rest + 1 }, (_, index) => [index, index])),
    ]);
    const bufferSpy = vi.spyOn(Buffer, "from");
    try {
      expect(() => encodeCookieFrame(overSiblings, meter())).toThrow(entryLimitError("cannot be sent"));
      expect(() => encodeCookieFrame(overNested, meter())).toThrow(entryLimitError("cannot be sent"));
      expect(bufferSpy).not.toHaveBeenCalled();
    } finally {
      bufferSpy.mockRestore();
    }

    // A repeated reference to one Set counts its entries once.
    const shared = new Set(Array.from({ length: 3_000 }, (_, index) => index));
    const roundTripped = decodeCookieFrame<[Set<number>, Set<number>]>(encodeCookieFrame([shared, shared], meter()));
    expect(roundTripped[0]).toBe(roundTripped[1]);
    expect(roundTripped[0].size).toBe(3_000);
  });

  it("accepts hand-built frames at the limit and refuses one entry more when decoding", () => {
    const exactSetFrame = buildSetFrame(MAX_FRAME_ENTRIES, integerItems(MAX_FRAME_ENTRIES));
    const exactMapFrame = buildMapFrame(MAX_FRAME_ENTRIES, integerPairs(MAX_FRAME_ENTRIES));
    const combinedAtLimit = buildListFrame([
      buildSetFrame(2_000, integerItems(2_000)),
      buildMapFrame(MAX_FRAME_ENTRIES - 2_000, integerPairs(MAX_FRAME_ENTRIES - 2_000)),
      buildSetFrame(0),
      buildMapFrame(0),
    ]);

    expect(decodeCookieFrame<Set<number>>(exactSetFrame).size).toBe(MAX_FRAME_ENTRIES);
    expect(decodeCookieFrame<Map<number, number>>(exactMapFrame).size).toBe(MAX_FRAME_ENTRIES);
    const decodedCombined = decodeCookieFrame<[Set<number>, Map<number, number>, Set<never>, Map<never, never>]>(combinedAtLimit);
    expect(decodedCombined[0].size + decodedCombined[1].size).toBe(MAX_FRAME_ENTRIES);

    const overSetFrame = buildSetFrame(MAX_FRAME_ENTRIES + 1, integerItems(MAX_FRAME_ENTRIES + 1));
    const overMapFrame = buildMapFrame(MAX_FRAME_ENTRIES + 1, integerPairs(MAX_FRAME_ENTRIES + 1));
    const overCombinedFrame = buildListFrame([
      buildSetFrame(2_000, integerItems(2_000)),
      buildMapFrame(MAX_FRAME_ENTRIES - 1_999, integerPairs(MAX_FRAME_ENTRIES - 1_999)),
    ]);

    expect(() => decodeCookieFrame(overSetFrame)).toThrow(entryLimitError("not valid"));
    expect(() => decodeCookieFrame(overMapFrame)).toThrow(entryLimitError("not valid"));
    expect(() => decodeCookieFrame(overCombinedFrame)).toThrow(entryLimitError("not valid"));
  });

  it("refuses hand-built frames announcing more entries than allowed without storing more than the limit", () => {
    const control = buildListFrame([buildSetFrame(3, integerItems(3)), buildMapFrame(2, integerPairs(2))]);
    const nestedOver = buildSetFrame(2_000, [
      ...buildMapFrame(MAX_FRAME_ENTRIES - 1_999, integerPairs(1)),
      ...integerItems(1_999),
    ]);
    const lastItemOver = buildMapFrame(MAX_FRAME_ENTRIES, [
      ...integerPairs(MAX_FRAME_ENTRIES - 1),
      ...rawBytes(MAX_FRAME_ENTRIES - 1),
      ...buildSetFrame(1, rawBytes(0)),
    ]);
    const cases: [string, Uint8Array][] = [
      ["one Set with one extra entry", buildSetFrame(MAX_FRAME_ENTRIES + 1, integerItems(MAX_FRAME_ENTRIES + 1))],
      ["one Map with one extra entry", buildMapFrame(MAX_FRAME_ENTRIES + 1, integerPairs(MAX_FRAME_ENTRIES + 1))],
      ["one Set announcing a huge size", buildSetFrame(2 ** 40)],
      ["sibling Set and Map crossing the limit", buildListFrame([
        buildSetFrame(3_000, integerItems(3_000)),
        buildMapFrame(MAX_FRAME_ENTRIES - 2_999, integerPairs(MAX_FRAME_ENTRIES - 2_999)),
      ])],
      ["nested Map inside a Set crossing the limit", nestedOver],
      ["last entry value holding one more Set entry", lastItemOver],
    ];

    const countWrites = (run: () => void) => {
      const addSpy = vi.spyOn(Set.prototype, "add");
      const setSpy = vi.spyOn(Map.prototype, "set");
      addSpy.mockClear();
      setSpy.mockClear();
      let caught: unknown;
      let adds = 0;
      let sets = 0;
      try {
        run();
      } catch (error) {
        caught = error;
      } finally {
        adds = addSpy.mock.calls.length;
        sets = setSpy.mock.calls.length;
        addSpy.mockRestore();
        setSpy.mockRestore();
      }
      return { adds, sets, caught };
    };

    // Positive control: the spies observe normal decoding calls.
    const baseline = countWrites(() => {
      decodeCookieFrame(control);
    });
    expect(baseline).toEqual({ adds: 3, sets: 2, caught: undefined });

    for (const [label, frame] of cases) {
      const { adds, sets, caught } = countWrites(() => {
        decodeCookieFrame(frame);
      });
      expect(caught, label).toEqual(entryLimitError("not valid"));
      expect(adds + sets, label).toBeLessThanOrEqual(MAX_FRAME_ENTRIES);
    }
  });

  it("delivers a Set and a Map at the limit as structuredClone does", () => {
    const setAtLimit = new Set<unknown>(
      Array.from({ length: MAX_FRAME_ENTRIES }, (_, index) =>
        index % 3 === 0 ? index : index % 3 === 1 ? `s-${index}` : BigInt(index),
      ),
    );
    const mapAtLimit = new Map<unknown, unknown>(
      Array.from({ length: MAX_FRAME_ENTRIES }, (_, index) => [
        index % 2 === 0 ? BigInt(index) : `k-${index}`,
        { index },
      ]),
    );

    const decodedSet = decodeCookieFrame<Set<unknown>>(encodeCookieFrame(setAtLimit, meter()));
    const clonedSet = structuredClone(setAtLimit);
    expect(Object.getPrototypeOf(decodedSet)).toBe(Object.getPrototypeOf(clonedSet));
    expect([...decodedSet]).toStrictEqual([...clonedSet]);

    const decodedMap = decodeCookieFrame<Map<unknown, unknown>>(encodeCookieFrame(mapAtLimit, meter()));
    const clonedMap = structuredClone(mapAtLimit);
    expect(Object.getPrototypeOf(decodedMap)).toBe(Object.getPrototypeOf(clonedMap));
    expect([...decodedMap.entries()]).toStrictEqual([...clonedMap.entries()]);
  });

  it.each<[string, (length: number) => unknown]>([
    ["Set", (length) => new Set(Array.from({ length }, (_, index) => index))],
    ["Map", (length) => new Map(Array.from({ length }, (_, index) => [index, index]))],
  ])("limits the expected and the actual value of an assertion result each on its own: %s", (_label, create) => {
    const atLimit = create(MAX_FRAME_ENTRIES);
    const overLimit = create(MAX_FRAME_ENTRIES + 1);
    const leftOut = `[value cannot be reported: more than ${MAX_FRAME_ENTRIES} Set and Map entries]`;
    const result = { name: "sample", passed: false, error: "failed" };
    const received = [...assertionFrames([
      { ...result, expected: atLimit, actual: atLimit },
      { ...result, expected: atLimit, actual: overLimit },
      { ...result, passed: true, expected: overLimit, actual: atLimit },
    ])].flatMap(decodeAssertionFrame);

    expect(received).toStrictEqual([
      { ...result, expected: atLimit, actual: atLimit },
      { ...result, expected: atLimit, actual: leftOut },
      { ...result, passed: true, expected: leftOut, actual: atLimit },
    ]);
  });

  it("refuses objects with a hand-made prototype carrying constructor: Object while keeping plain objects", () => {
    const forgedProto = Object.assign(Object.create(null), { constructor: Object, inherited: "dropped" });
    const forged = Object.assign(Object.create(forgedProto), { own: 1 });
    const minimalForged = Object.create(Object.assign(Object.create(null), { constructor: Object }));

    const crossRealmObject = runInNewContext("Object");
    const crossRealmForgedProto = Object.assign(Object.create(null), { constructor: crossRealmObject, inherited: "dropped" });
    const crossRealmForged = Object.assign(Object.create(crossRealmForgedProto), { own: 1 });

    const getterRan = vi.fn(() => Object);
    const getterProto = Object.defineProperty(Object.create(null), "constructor", { get: getterRan, enumerable: true });
    const getterForged = Object.assign(Object.create(getterProto), { own: 1 });

    const trapRan = vi.fn(() => { throw new Error("proxy trap ran"); });
    const proxyCtorProto = Object.assign(Object.create(null), {
      constructor: new Proxy(Object, { getOwnPropertyDescriptor: trapRan, get: trapRan }),
    });
    const proxyCtorForged = Object.assign(Object.create(proxyCtorProto), { own: 1 });

    for (const bad of [forged, minimalForged, crossRealmForged, getterForged, proxyCtorForged]) {
      expect(() => encodeCookieFrame(bad, meter())).toThrow(expect.objectContaining({
        message: expect.stringContaining("cannot be sent"),
        cause: expect.objectContaining({ message: expect.stringContaining("instance of a class") }),
      }));
    }
    expect(getterRan).not.toHaveBeenCalled();
    expect(trapRan).not.toHaveBeenCalled();

    const ordinary = { a: 1, nested: { b: "two" } };
    const bare = Object.assign(Object.create(null), { a: 1 });
    const crossRealmPlain = runInNewContext("({ a: 1 })");

    expect(decodeCookieFrame(encodeCookieFrame(ordinary, meter()))).toStrictEqual(ordinary);
    expect(decodeCookieFrame(encodeCookieFrame(bare, meter()))).toStrictEqual({ a: 1 });
    expect(decodeCookieFrame(encodeCookieFrame(crossRealmPlain, meter()))).toStrictEqual({ a: 1 });
  });
});
