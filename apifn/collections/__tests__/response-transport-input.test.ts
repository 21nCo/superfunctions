import { execFile } from "node:child_process";
import { createSecretKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { MIMEType, promisify } from "node:util";
import { Serializer, serialize } from "node:v8";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  applyTransportOps,
  encodeGraph,
  MAX_TRANSPORT_BYTES,
  resolveTransportValue,
  TRANSPORT_CHUNK_BYTES,
  type TransportOp,
} from "../src/runner/response-transport.js";

const budgetError = new RangeError("Script input exceeds the 10 MiB script transport limit");
const chunkError = new RangeError("An operation exceeds the script transport chunk limit");

/** Sends the roots as separate messages, applies each one on arrival, and returns what arrived. */
async function transfer(roots: unknown[], turn = async () => {}, encodeRoots = encodeGraph) {
  const objects: object[] = [];
  const texts: string[][] = [];
  const sizes: number[] = [];
  const send = (ops: TransportOp[]) => {
    sizes.push(serialize({ kind: "ops", ops }).byteLength);
    expect(applyTransportOps(objects, structuredClone(ops), texts)).toBe(0);
  };
  const { roots: encoded, live } = await encodeRoots(roots, send, turn);
  expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  sizes.push(serialize({ kind: "end", roots: encoded }).byteLength);
  expect(sizes.at(-1)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
  const received = structuredClone(encoded).map((root) => resolveTransportValue(objects, root, texts)) as any[];
  return { received, live, objects, sizes };
}

/** An object that fails the test when any of its traps runs. */
function guarded(target: object): object {
  const fail = (_: object, trap: string) => () => {
    throw new Error(`The trap ${trap} ran`);
  };
  return new Proxy(target, new Proxy({}, { get: fail as ProxyHandler<object>["get"] }));
}

const failingGetter = () => {
  throw new Error("The getter ran");
};

describe("encodeGraph", () => {
  it("sends a graph larger than one frame within the chunk limit and keeps shared objects shared", async () => {
    const shared = { note: "shared" };
    const request = { headers: { accept: "text/plain" }, shared };
    const body = {
      text: "sample \u4e00".repeat(60_000),
      rows: Array.from({ length: 5_000 }, (_, id) => ({ id, label: `row ${id}`, ratio: id + 0.5 })),
      byKey: new Map<unknown, unknown>([[shared, "as a key"], ["request", request]]),
      members: new Set<unknown>([shared, 1]),
      self: undefined as unknown,
    };
    body.self = body;
    const { received, live, objects, sizes } = await transfer([request, body, { MODE: "test" }]);

    expect(sizes.length).toBeGreaterThan(3);
    expect(received).toEqual([request, body, { MODE: "test" }]);
    const [requestCopy, bodyCopy] = received;
    expect(bodyCopy.self).toBe(bodyCopy);
    expect(bodyCopy.byKey.get("request")).toBe(requestCopy);
    expect(bodyCopy.byKey.has(requestCopy.shared)).toBe(true);
    expect(bodyCopy.members.has(requestCopy.shared)).toBe(true);
    // Numbers on both sides refer to the same object, which is what sending edits back needs.
    expect(live.slice(0, 2)).toEqual([request, body]);
    expect(live[0]).toBe(request);
    expect(live[1]).toBe(body);
    expect(objects).toHaveLength(live.length);
    expect(objects[live.indexOf(shared)]).toBe(requestCopy.shared);
  });

  it("keeps values, order and kinds", async () => {
    const list = Object.assign([1, , undefined, 4], { index: 2, "01": "named" });
    const values = {
      z: -0, nan: Number.NaN, big: -(1n << 70n), none: null, missing: undefined, yes: true, empty: "", lone: "\ud800",
      999: "number name", list, trailing: new Array(3), nested: { deep: [{}] },
      bare: Object.assign(Object.create(null), { a: 1 }), foreign: runInNewContext("({ a: [1] })"),
    };
    Object.defineProperty(values, "__proto__", { value: "own", enumerable: true });
    const { received: [copy] } = await transfer([values]);

    expect(Object.keys(copy)).toEqual(Object.keys(values));
    expect(Object.getOwnPropertyDescriptor(copy, "__proto__")?.value).toBe("own");
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.is(copy.z, -0)).toBe(true);
    expect(copy).toMatchObject({ nan: Number.NaN, big: values.big, none: null, yes: true, empty: "", lone: "\ud800", 999: "number name" });
    expect(Object.keys(copy.list)).toEqual(["0", "2", "3", "index", "01"]);
    expect(copy.list).toEqual(list);
    expect([copy.trailing.length, Object.keys(copy.trailing)]).toEqual([3, []]);
    expect(copy.nested).toEqual({ deep: [{}] });
    expect(Object.getPrototypeOf(copy.bare)).toBeNull();
    expect(copy.foreign).toEqual({ a: [1] });
  });

  it("leaves out an array item that is not enumerable, as structuredClone does", async () => {
    const list = Object.defineProperty([1, 2, 3], 1, { enumerable: false });
    const { received: [copy] } = await transfer([list]);
    expect(Object.keys(copy)).toEqual(["0", "2"]);
    expect(copy).toEqual(structuredClone(list));
    expect(copy).toHaveLength(3);
  });

  it("reads dates and URLs through the native accessors", async () => {
    const date = new Date(100);
    const url = new URL(`https://example.test/${"a".repeat(70_000)}`);
    Object.defineProperty(date, "getTime", { get: failingGetter });
    Object.defineProperty(url, "href", { get: failingGetter });
    const { received } = await transfer([date, url, new Date(Number.NaN)]);
    expect(received[0].getTime()).toBe(100);
    expect(received[1]).toBeInstanceOf(URL);
    expect(received[1].pathname).toHaveLength(70_001);
    expect(received[2].getTime()).toBeNaN();
  });

  it("fits the largest names, keys and inline texts in one frame each", async () => {
    const wide = "\u4e00";
    const [name, text] = [wide.repeat(64 * 1024), wide.repeat(32 * 1024)];
    const { received } = await transfer([{ [name]: text }, new Map([[text, text]]), new Map([[name, `${name}${text}`]]), name, ""]);
    expect(received[0][name] === text).toBe(true);
    expect(received[1].get(text) === text).toBe(true);
    expect(received[2].get(name) === `${name}${text}`).toBe(true);
    expect(received[3] === name).toBe(true);
    expect(received[4]).toBe("");
  });

  it("returns roots that fit one message when several of them are texts", async () => {
    const roots = Array.from({ length: 5 }, (_, index) => `${"\u4e00".repeat(30_000)}${index}`);
    const { received } = await transfer(roots);
    expect(received.every((text, index) => text === roots[index])).toBe(true);
  });

  describe("budget", () => {
    const many = (count: number, create: (index: number) => unknown) => Array.from({ length: count }, (_, index) => create(index));
    it.each<[string, () => unknown]>([
      ["one long text", () => "a".repeat(10 * 1024 * 1024)],
      ["one wide text", () => "\u4e00".repeat(4 * 1024 * 1024)],
      ["one text used many times", () => many(11, () => "a".repeat(1024 * 1024))],
      ["long property names", () => many(200, (index) => ({ [`${"a".repeat(60_000)}${index}`]: 1 }))],
      ["large BigInts", () => many(100, () => 1n << BigInt(200_000 * 8))],
      ["a long URL", () => many(11, () => new URL(`https://example.test/${"a".repeat(1024 * 1024)}`))],
      ["several sparse arrays", () => [new Array(1024 * 1024), new Array(9.5 * 1024 * 1024)]],
    ])("refuses %s above it", async (_label, create) => {
      await expect(transfer([create()])).rejects.toThrow(budgetError);
    });

    it("accepts a text just below it", async () => {
      // The rest is what frames the 160 pieces of the text.
      const text = "a".repeat(10 * 1024 * 1024 - 16 * 1024);
      const { received } = await transfer([{ text }]);
      expect(received[0].text === text).toBe(true);
    });

    it.each<[string, (count: number) => unknown, number, number]>([
      ["references to one object", (count) => new Array(count).fill({ a: 1 }), 470_000, 550_000],
      ["empty objects", (count) => many(count, () => ({})), 200_000, 350_000],
      ["Set members", (count) => new Set(many(count, (index) => index)), 600_000, 850_000],
    ])("charges what frames %s in the messages", async (_label, create, below, above) => {
      // Only adds up the sizes: rebuilding this many objects would take most of the time.
      let posted = 0;
      const send = (ops: TransportOp[]) => { posted += serialize({ kind: "ops", ops }).byteLength; };
      const { roots } = await encodeGraph([create(below)], send, async () => {});
      posted += serialize({ kind: "end", roots }).byteLength;
      expect(posted).toBeGreaterThan(8 * 1024 * 1024);
      expect(posted).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
      posted = 0;
      await expect(encodeGraph([create(above)], send, async () => {})).rejects.toThrow(budgetError);
      expect(posted).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
    }, 30_000);

    it("charges the message for the roots", async () => {
      // As values these roots fit the budget, and so do the messages before the one for the roots.
      const roots = (spare: number) => ["a".repeat(MAX_TRANSPORT_BYTES - 20_000 * 9 - spare), ...many(20_000, () => 0.5)];
      await expect(encodeGraph(roots(8_000), () => {}, async () => {})).rejects.toThrow(budgetError);
      expect((await transfer(roots(100_000))).received).toHaveLength(20_001);
    });

    it("sends an ordinary graph in the same operations as ever", async () => {
      const shared = { note: "shared" };
      const send = vi.fn();
      const { roots } = await encodeGraph([{ shared, list: [1, shared] }, new Set([shared])], send, async () => {});
      expect(roots).toEqual([{ r: 0 }, { r: 1 }]);
      expect(send.mock.calls).toEqual([[[
        ["n", 0, "object"], ["n", 1, "set"], ["n", 2, "object"], ["p", 0, "shared", { r: 2 }], ["n", 3, "array"], ["p", 0, "list", { r: 3 }],
        ["a", 1, { r: 2 }], ["p", 2, "note", "shared"], ["l", 3, 2], ["p", 3, 0, 1], ["p", 3, 1, { r: 2 }],
      ]]]);
    });

    it("charges mostly narrow text what the engine posts for it", async () => {
      // One wide character makes the engine post two bytes for each of the others too.
      const text = (length: number) => `\u0100${"a".repeat(length)}`;
      await expect(transfer([{ text: text(6 * 1024 * 1024) }])).rejects.toThrow(budgetError);
      await expect(transfer([{ [text(60_000)]: 1 }, ...many(90, () => text(60_000))])).rejects.toThrow(budgetError);
      const { received, sizes } = await transfer([{ text: text(4 * 1024 * 1024) }]);
      expect(received[0].text === text(4 * 1024 * 1024)).toBe(true);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(10 * 1024 * 1024);
    });

    it("posts narrow text and names cut from a wide text at one byte per character", async () => {
      const wide = `\u0100${"a".repeat(8 * 1024 * 1024)}`;
      const long = wide.slice(1);
      const short = many(1_000, (index) => wide.slice(index + 1, index + 1_001));
      const name = wide.slice(1, 60_001);
      const { received, sizes } = await transfer([{ long, short, [name]: 1 }]);
      expect(received[0].long === long && received[0][name] === 1).toBe(true);
      expect(received[0].short).toEqual(short);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(10 * 1024 * 1024);
    });

    it.each<[string, (index: number) => unknown]>([
      ["fractions", () => 0.5],
      ["dates", (index) => new Date(index)],
    ])("charges %s what the engine posts for them", async (_label, create) => {
      // The text leaves room for the values at their size in JSON or less, but not at the nine bytes posted for each.
      const roots = ["a".repeat(9.5 * 1024 * 1024), many(60_000, create)];
      await expect(encodeGraph(roots, () => {}, async () => {})).rejects.toThrow(budgetError);
    });

    const total = async (root: unknown) => (await transfer([root])).sizes.reduce((sum, size) => sum + size, 0);

    it("posts whole numbers as small integers, however the engine keeps them", async () => {
      // A fraction in one object makes the engine keep that property as a double in all objects of the same shape.
      const mixed = [0.5, ...many(1_000, (index) => index)].map((mixed) => ({ mixed }));
      const whole = ["0.5", ...many(1_000, (index) => index)].map((whole) => ({ whole }));
      expect(Math.abs((await total(mixed)) - (await total(whole)))).toBeLessThan(100);
    });

    it.each([2, 8, 12, 13, 24, 31, 64, 65])("posts texts of %i characters cut from a wide text at one byte each", async (length) => {
      const wide = `\u0100${"abcdefgh\u00e9".repeat(20)}`;
      const cut = many(100, (index) => wide.slice(1 + (index % 50), 1 + (index % 50) + length)) as string[];
      const flat = many(100, (index) => Buffer.from(wide.slice(1 + (index % 50), 1 + (index % 50) + length), "latin1").toString("latin1"));
      expect(await total(cut)).toBe(await total(flat));
      expect((await transfer([cut])).received[0]).toEqual(flat);
    });

    it("refuses too many named properties of an array before it looks at any", async () => {
      const list: unknown[] = [1, 2];
      for (let index = 0; index < 100; index++) Object.assign(list, { [`name${index}`]: index });
      const names = Object.keys(list).concat(new Array(3 * 1024 * 1024).fill("name0"));
      const listNames = Object.keys;
      const keys = vi.spyOn(Object, "keys").mockImplementation((target: object) => (target === list ? names : listNames(target)));
      const read = vi.spyOn(Reflect, "getOwnPropertyDescriptor");
      try {
        await expect(encodeGraph([list], () => {}, async () => {})).rejects.toThrow(budgetError);
        expect(read.mock.calls.some(([target, key]) => target === list && typeof key === "string")).toBe(false);
      } finally {
        keys.mockRestore();
        read.mockRestore();
      }
    });

    it("counts request, response and environment together", async () => {
      const text = () => ({ text: "a".repeat(4 * 1024 * 1024) });
      await expect(transfer([text(), text()])).resolves.toBeDefined();
      await expect(transfer([text(), text(), text()])).rejects.toThrow(budgetError);
    });

    it("stops a Map that keeps growing while it is read", async () => {
      const map = new Map<number, string>();
      const grow = async () => {
        for (let count = 0; count < 500; count++) map.set(map.size, "a".repeat(1_000));
      };
      await grow();
      await expect(transfer([map], grow)).rejects.toThrow(budgetError);
    });

    it("refuses a very sparse array before it looks at any item or name", async () => {
      const sparse: unknown[] = [];
      sparse[2 ** 32 - 2] = "last";
      const spies = [vi.spyOn(Object, "keys"), vi.spyOn(Reflect, "ownKeys"), vi.spyOn(Reflect, "getOwnPropertyDescriptor")];
      const looked = () => spies.some((spy) => (spy.mock.calls as unknown[][]).some(([target]) => target === sparse));
      try {
        await expect(encodeGraph([{ sparse }], () => {}, async () => {})).rejects.toThrow(budgetError);
        expect(looked()).toBe(false);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    it.each<[string, unknown[], RangeError]>([
      ["a property name that is too long", [{ ["a".repeat(64 * 1024 + 1)]: 1 }], new RangeError("A property name exceeds 65536 characters")],
      ["a BigInt that is too large", [{ value: 1n << BigInt(TRANSPORT_CHUNK_BYTES * 8) }], chunkError],
      ["a Map entry of two large BigInts", [new Map([[1n << 1_200_000n, 1n << 1_200_000n]])], chunkError],
      ["roots that do not fit one message", [1n << 1_200_000n, 1n << 1_200_000n], chunkError],
    ])("refuses %s", async (_label, roots, error) => {
      await expect(transfer(roots)).rejects.toThrow(error);
    });
  });

  describe("turns", () => {
    it("stops as soon as the caller throws, without reading or sending more", async () => {
      const stop = new Error("deadline");
      const send = vi.fn();
      const later = { value: 1 };
      const reads = vi.spyOn(Object, "keys");
      try {
        await expect(encodeGraph(["a".repeat(1024 * 1024), later], send, () => Promise.reject(stop))).rejects.toBe(stop);
        expect(reads.mock.calls.some(([target]) => target === later)).toBe(false);
      } finally {
        reads.mockRestore();
      }
      expect(send).toHaveBeenCalledTimes(1);
    });

    it.each<[string, () => unknown]>([
      ["gaps in an array", () => new Array(200_000)],
      ["Set members that cannot be carried", () => new Set(Array.from({ length: 200_000 }, () => () => {}))],
    ])("gives the caller turns during %s, which send nothing", async (_label, create) => {
      let turns = 0;
      const { sizes } = await transfer([create()], async () => { turns++; });
      expect(sizes.length).toBeLessThan(3);
      expect(turns).toBeGreaterThan(10);
    });
  });

  describe("values that cannot be carried", () => {
    class Custom {
      own = 1;
      get computed() { return failingGetter(); }
    }
    it.each<[string, unknown]>([
      ["a function", failingGetter],
      ["a symbol", Symbol("sample")],
      ["a proxy", guarded({ a: 1 })],
      ["a proxy of an array", guarded([1])],
      ["a proxy of a function", guarded(failingGetter)],
      ["binary data", new Uint8Array([1])],
      ["a buffer", new ArrayBuffer(1)],
      ["a regular expression", /a/],
      ["an error", new Error("sample")],
      ["a promise", Promise.resolve()],
      ["a boxed text", Object("a")],
      ["a WeakMap", new WeakMap()],
      ["an iterator", new Map().entries()],
      ["Headers", new Headers({ accept: "text/plain" })],
      ["URLSearchParams", new URLSearchParams("a=1")],
      ["an Intl format", new Intl.NumberFormat("en")],
      ["an Intl format of another realm", runInNewContext("new Intl.DateTimeFormat('en')")],
      ["an array iterator", [1].values()],
      ["a text iterator", "a"[Symbol.iterator]()],
      ["a key object", createSecretKey(Buffer.from("test-key"))],
      ["a WebAssembly memory", new WebAssembly.Memory({ initial: 1 })],
      ["an event, whose only property is an accessor", new Event("sample")],
      ["a MIME type", new MIMEType("text/plain;a=b")],
      ["MIME parameters", new MIMEType("text/plain;a=b").params],
      ["the segments of a text", new Intl.Segmenter("en").segment("a b")],
      ["the segments of a text of another realm", runInNewContext("new Intl.Segmenter('en').segment('a b')")],
      ["an array iterator of another realm", runInNewContext("[1].values()")],
      ["a WebAssembly module", new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))],
      ["an iterator of Headers", new Headers().entries()],
      ["a text encoder stream", new TextEncoderStream()],
      ["a subclass of URLSearchParams", new (class Query extends URLSearchParams {})("a=1")],
    ])("delivers %s as undefined, wherever it is", async (_label, value) => {
      const map = new Map<unknown, unknown>([[undefined, "kept"], [value, "left out"], ["value", value]]);
      const { received } = await transfer([value, { value, after: 1 }, [value, 1], map, new Set([undefined, value, 1])]);
      expect(received[0]).toBeUndefined();
      expect(Object.entries(received[1])).toEqual([["value", undefined], ["after", 1]]);
      expect(Object.entries(received[2])).toEqual([["0", undefined], ["1", 1]]);
      // As a key or member it is left out, so that it cannot replace a real undefined.
      expect([...received[3]]).toEqual([[undefined, "kept"], ["value", undefined]]);
      expect([...received[4]]).toEqual([undefined, 1]);
    });

    it("never runs an accessor", async () => {
      const accessor = { get: failingGetter, set: failingGetter, enumerable: true };
      const object = Object.defineProperty({ after: 1 }, "computed", accessor);
      const list = Object.defineProperty([0, 1], 0, accessor);
      const { received } = await transfer([object, list, new Custom()]);
      expect(received[0]).toStrictEqual({ after: 1, computed: undefined });
      expect(received[1]).toStrictEqual([undefined, 1]);
      expect(received[2]).toStrictEqual({ own: 1 });
    });

    it("delivers a root that is an accessor as undefined, and the others", async () => {
      const roots = Object.defineProperty([{ a: 1 }, 0, "text", 4], 1, { get: failingGetter, enumerable: true });
      expect((await transfer(roots)).received).toEqual([{ a: 1 }, undefined, "text", 4]);
    });

    it("carries the data of a caller's class, whatever it is called or extends", async () => {
      class SampleModel { id = 1; }
      class Tagged { id = 2; }
      Object.defineProperty(Tagged.prototype, Symbol.toStringTag, { value: "Tagged" });
      class Query extends URLSearchParams { id = 3; }
      class Lazy { id = 4; }
      vi.stubGlobal("SampleModel", SampleModel);
      Object.defineProperty(globalThis, "Lazy", { get: failingGetter, configurable: true });
      try {
        const { received } = await transfer([new SampleModel(), new Tagged(), new Query("a=1"), new Lazy()]);
        expect(received).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
      } finally {
        vi.unstubAllGlobals();
        Reflect.deleteProperty(globalThis, "Lazy");
      }
    });

    it("loads without running a getter that the host put on a global, and without the fetch classes", async () => {
      const replaced = ["Navigator", "EventSource", "CustomEvent", "Blob", "DOMException"];
      const names = [...replaced, "Headers", "FormData", "Request", "Response"];
      const url = new URL("https://example.test/path");
      const iterator = new Headers().entries();
      const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
      const ran: string[] = [];
      vi.resetModules();
      try {
        for (const name of names) Reflect.deleteProperty(globalThis, name);
        for (const name of replaced) {
          Object.defineProperty(globalThis, name, { get: () => { ran.push(name); }, configurable: true });
        }
        const fresh = await import("../src/runner/response-transport.js");
        const send = vi.fn();
        const { roots } = await fresh.encodeGraph([url, iterator, new Event("sample")], send, async () => {});
        expect(roots).toEqual([{ r: 0 }, undefined, undefined]);
        expect(send.mock.calls).toEqual([[[["n", 0, "url"], ["u", 0, "https://example.test/path"]]]]);
        expect(ran).toEqual([]);
      } finally {
        for (const [name, descriptor] of before) {
          Reflect.deleteProperty(globalThis, name);
          if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        }
        vi.resetModules();
      }
    });

    it("loads without running a getter that only begins like one of Node.js", async () => {
      const ran = vi.fn();
      // Each declares after its return what it needs to run.
      const imitations = {
        Blob: function get() { mod ??= require(id); return mod; var mod: unknown, id: unknown; function require(_: unknown) { ran(); } },
        Request: { get() { return lazyUndici()[name]; var name: any; function lazyUndici(): any { ran(); return {}; } } }.get,
        DOMException: () => { const DOMException = lazyDOMExceptionClass(); return DOMException; function lazyDOMExceptionClass() { ran(); } },
      };
      const before = Object.keys(imitations).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)!] as const);
      vi.resetModules();
      try {
        for (const [name, get] of Object.entries(imitations)) Object.defineProperty(globalThis, name, { get, configurable: true });
        await import("../src/runner/response-transport.js");
        expect(ran).not.toHaveBeenCalled();
      } finally {
        for (const [name, descriptor] of before) Object.defineProperty(globalThis, name, descriptor);
        vi.resetModules();
      }
    });

    it.each(["Navigator", "EventSource"])("carries an empty object of an ordinary class that the host called %s before the load", async (name) => {
      const before = Object.getOwnPropertyDescriptor(globalThis, name);
      const empty = new (class Sample {})();
      vi.resetModules();
      try {
        Object.defineProperty(globalThis, name, { value: empty.constructor, configurable: true, writable: true });
        const fresh = await import("../src/runner/response-transport.js");
        const { received } = await transfer([empty, new Map([[empty, "kept"]]), new Set([empty])], undefined, fresh.encodeGraph);
        expect(received[0]).toStrictEqual({});
        expect(received[1].get(received[0])).toBe("kept");
        expect(received[2].has(received[0])).toBe(true);
      } finally {
        Reflect.deleteProperty(globalThis, name);
        if (before) Object.defineProperty(globalThis, name, before);
        vi.resetModules();
      }
    });

    it.each([
      "BroadcastChannel", "MessageChannel", "MessagePort", "Navigator", "PerformanceEntry", "TextDecoderStream",
      "TextEncoderStream", "MessageEvent", "Headers", "EventTarget", "Blob", "FormData", "Request", "Response",
      "CompressionStream", "DecompressionStream",
    ])("delivers an empty object of the platform's %s as undefined", async (name) => {
      const found = (globalThis as Record<string, any>)[name];
      // Node.js 20 has no Navigator.
      if (found === undefined) return expect([name, process.versions.node]).toEqual(["Navigator", expect.stringMatching(/^20\./)]);
      const empty = Object.create(found.prototype);
      const { received } = await transfer([empty, new Map([[empty, "left out"]])]);
      expect(received).toEqual([undefined, new Map()]);
    });

    /** An object of a class that is marked just as the platform marks its own. */
    const tagged = (properties: PropertyDescriptorMap) =>
      Object.create(Object.defineProperty({}, Symbol.toStringTag, { value: "Tagged", configurable: true }), properties);

    it("carries a caller's tagged object that has only accessors, also as a key or member", async () => {
      const lazy = tagged({ computed: { get: failingGetter, enumerable: true } });
      const { received } = await transfer([lazy, new Map([[lazy, "kept"]]), new Set([lazy])]);
      expect(received[0]).toStrictEqual({ computed: undefined });
      expect(received[1].get(received[0])).toBe("kept");
      expect(received[2].has(received[0])).toBe(true);
    });

    it.each<[string, () => object]>([
      ["marked as the platform marks its own", () => tagged({})],
      ["marked with a fixed tag", () => Object.create(Object.defineProperty({}, Symbol.toStringTag, { value: "Tagged" }))],
      ["marked in another realm", () => runInNewContext(
        "Object.create(Object.defineProperty({}, Symbol.toStringTag, { value: 'Tagged', configurable: true }))",
      )],
      ["not marked", () => new (class Empty {})()],
      ["with a hidden accessor", () => tagged({ computed: { get: failingGetter } })],
    ])("carries an empty object of a caller's class %s, also as a key or member", async (_label, create) => {
      const empty = create();
      const { received } = await transfer([empty, new Map([[empty, "kept"]]), new Set([empty])]);
      expect(received[0]).toStrictEqual({});
      expect(received[1].get(received[0])).toBe("kept");
      expect(received[2].has(received[0])).toBe(true);
    });

    it("lists an object at most twice, wherever and however often it is found", async () => {
      const create = () => tagged({ a: { value: 1, enumerable: true } });
      // The last two have no properties: the first of them is carried, the other is not.
      const objects = [create(), create(), create(), tagged({}), new Headers()];
      const keys = vi.spyOn(Object, "keys");
      const write = vi.spyOn(Serializer.prototype, "writeValue");
      try {
        const roots = [new Map(objects.map((object) => [object, object])), new Map(objects.map((object) => [object, 1])), new Set(objects), objects];
        await encodeGraph(roots, () => {}, async () => {});
        const looks = [...keys.mock.calls, ...write.mock.calls] as unknown[][];
        for (const object of objects) {
          const count = looks.filter(([target]) => target === object).length;
          expect(count).toBeGreaterThan(0);
          expect(count).toBeLessThanOrEqual(2);
        }
      } finally {
        keys.mockRestore();
        write.mockRestore();
      }
    });

    describe("the address of a URL", () => {
      const append = (query: URLSearchParams) => query.append("b", "2 3");
      // Before Node.js 20.12 an edit brings the address up to date at once, and reading it runs nothing of the parameters.
      const isCurrent = /^20\.([0-9]|1[01])\./.test(process.versions.node);

      it.each([
        "https://example.test/?q=a%20b", "https://example.test/?flag", "https://example.test/#", "https://example.test/?",
        "foo:///path", "foo:/.//path", "mailto:sample", "file:///sample.txt",
      ])("arrives as %s, just as the platform holds it", async (address) => {
        const { received } = await transfer([new URL(address)]);
        expect(received[0].href).toBe(address);
      });

      it.each([
        ["https://example.test/path", "https://example.test/path?b=2+3"],
        ["https://example.test/?a=1#part", "https://example.test/?a=1&b=2+3#part"],
      ])("arrives with an edit of the parameters of %s", async (address, expected) => {
        const url = new URL(address);
        append(url.searchParams);
        const { received } = await transfer([url]);
        expect(received[0].href).toBe(expected);
      });

      const own = (name: PropertyKey) => (query: object) => Object.defineProperty(query, name, { get: failingGetter, configurable: true });
      it.each<[string, (query: object) => void]>([
        ["an own size", own("size")],
        ["an own toString", own("toString")],
        ["an own Symbol.toPrimitive", own(Symbol.toPrimitive)],
        ["another prototype", (query) => Object.setPrototypeOf(query, guarded({}))],
      ])("is undefined when its parameters have %s, which is not run", async (_label, change) => {
        for (const edit of [append, () => {}]) {
          const url = new URL("https://example.test/path");
          edit(url.searchParams);
          // Changed after the edit, because an edit may read it, in the caller's own code.
          change(url.searchParams);
          const { received } = await transfer([url, { url }, new Map([[url, "left out"]])]);
          expect(received).toEqual(isCurrent ? [url, { url }, new Map([[url, "left out"]])] : [undefined, { url: undefined }, new Map()]);
        }
      });

      it.each<[string, (query: object) => void]>([
        ["a note", (query) => Object.assign(query, { note: "sample" })],
        ["a symbol", (query) => Object.assign(query, { [Symbol("note")]: 1 })],
        ["an accessor that the engine does not read", own("note")],
        ["an own valueOf", own("valueOf")],
      ])("arrives when its parameters have %s, also as a key", async (_label, change) => {
        for (const [address, edit, expected] of [
          ["https://example.test/?q=a%20b#", () => {}, "https://example.test/?q=a%20b#"],
          ["https://example.test/path", append, "https://example.test/path?b=2+3"],
          ["https://example.test/?a=1", append, "https://example.test/?a=1&b=2+3"],
        ] as const) {
          const url = new URL(address);
          edit(url.searchParams);
          change(url.searchParams);
          const { received } = await transfer([url, new Map([[url, "kept"]])]);
          expect(received[0].href).toBe(expected);
          expect(received[1].get(received[0])).toBe("kept");
        }
      });

      it("arrives without running a search getter of the URL's own", async () => {
        const url = Object.defineProperty(new URL("https://example.test/?a=1"), "search", { get: failingGetter });
        const { received } = await transfer([url]);
        expect(received[0].href).toBe("https://example.test/?a=1");
      });

      it.each<[string, object, PropertyKey]>([
        ["size", URLSearchParams.prototype, "size"],
        ["toString", URLSearchParams.prototype, "toString"],
        ["Symbol.toPrimitive", URLSearchParams.prototype, Symbol.toPrimitive],
        ["Symbol.toPrimitive of every object", Object.prototype, Symbol.toPrimitive],
      ])("is undefined while the host replaces the inherited %s, and the caller's URL keeps its edit", async (_label, target, name) => {
        const url = new URL("https://example.test/path");
        append(url.searchParams);
        const before = Object.getOwnPropertyDescriptor(target, name);
        const send = vi.fn();
        const run = vi.fn(failingGetter);
        let roots: unknown;
        Object.defineProperty(target, name, { get: run, configurable: true });
        try {
          ({ roots } = await encodeGraph([url], send, async () => {}));
        } finally {
          Reflect.deleteProperty(target, name);
          if (before) Object.defineProperty(target, name, before);
        }
        expect(roots).toEqual([isCurrent ? { r: 0 } : undefined]);
        expect(send).toHaveBeenCalledTimes(isCurrent ? 1 : 0);
        expect(run).not.toHaveBeenCalled();
        expect(url.href).toBe("https://example.test/path?b=2+3");
        expect((await transfer([url])).received[0].href).toBe("https://example.test/path?b=2+3");
      });

      describe("in a program that replaces what the platform reads", () => {
        const source = ts.transpile(readFileSync(new URL("../src/runner/response-transport.ts", import.meta.url), "utf8"), {
          target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
        });

        /** Runs a new process that replaces a member before or after it loads the module, then sends two edited URLs. */
        async function runProgram(when: "before" | "after" | "never", owner: string, name: string, replacement: string) {
          const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
            let ran = 0;
            const urls = [new URL("https://example.test/path"), Object.assign(new URL("https://example.test/"), { note: "sample" })];
            for (const url of urls) url.searchParams.append("b", "2 3");
            const native = Object.getOwnPropertyDescriptor(${owner}.prototype, "${name}");
            const kind = native.get ? "get" : "value";
            const replace = () => Object.defineProperty(${owner}.prototype, "${name}", { ...native, [kind]: ${replacement} });
            if ("${when}" === "before") replace();
            const { encodeGraph } = await import("data:text/javascript;base64,${Buffer.from(source).toString("base64")}");
            if ("${when}" === "after") replace();
            const sent = [];
            const { roots } = await encodeGraph([...urls, { after: 1 }], (ops) => sent.push(...ops), async () => {});
            Object.defineProperty(${owner}.prototype, "${name}", native);
            const addresses = sent.filter(([op]) => op === "u").map((op) => op[2]);
            console.log(JSON.stringify({ ran, carried: roots.map((root) => root !== undefined), addresses, kept: urls.map((url) => url.href) }));
          `], { timeout: 12_000 });
          return JSON.parse(stdout);
        }

        const kept = ["https://example.test/path?b=2+3", "https://example.test/?b=2+3"];
        const throwing = "function () { ran++; throw new Error('The replacement ran'); }";
        // Node.js reads other URLs while it loads a module.
        const throwingForSent = `function () { return urls.includes(this) ? (${throwing})() : native.get.call(this); }`;

        it.each([
          ["a size getter that throws", "URLSearchParams", "size", throwing],
          ["a size getter that returns another value", "URLSearchParams", "size", "function () { ran++; return 0; }"],
          ["a size getter whose toString is faked", "URLSearchParams", "size",
            "Object.assign(function () { ran++; return 0; }, { toString: () => Function.prototype.toString.call(native.get) })"],
          ["a proxy of the size getter", "URLSearchParams", "size", "new Proxy(native.get, { apply() { ran++; return 0; } })"],
          ["another native function as the size getter", "URLSearchParams", "size", "URLSearchParams.prototype.toString"],
          ["another toString", "URLSearchParams", "toString", throwing],
          ["another href getter", "URL", "href", throwingForSent],
          ["another protocol getter", "URL", "protocol", throwingForSent],
          ["another searchParams getter", "URL", "searchParams", throwingForSent],
        ])("is undefined with %s before the load, which is not run", async (_label, owner, name, replacement) => {
          expect(await runProgram("before", owner, name, replacement))
            .toEqual({ ran: 0, carried: [false, false, true], addresses: [], kept });
        });

        it.each([
          ["nothing replaced", "never", "size"],
          ["another href getter after the load", "after", "href"],
          ["another protocol getter after the load", "after", "protocol"],
          ["another searchParams getter after the load", "after", "searchParams"],
        ] as const)("arrives with %s", async (_label, when, name) => {
          const owner = name === "size" ? "URLSearchParams" : "URL";
          expect(await runProgram(when, owner, name, throwingForSent)).toEqual({ ran: 0, carried: [true, true, true], addresses: kept, kept });
        });
      });

      it("is read before the caller gets a turn to change the parameters", async () => {
        const url = new URL("https://example.test/path");
        append(url.searchParams);
        const { received } = await transfer([["a".repeat(1024 * 1024)], url], async () => {
          own("size")(url.searchParams);
        });
        expect(received[1].href).toBe("https://example.test/path?b=2+3");
      });

      it("is refused above the budget when its query is what is long", async () => {
        const url = new URL(`https://example.test/?q=${"a".repeat(10 * 1024 * 1024)}`);
        await expect(transfer([url])).rejects.toThrow(budgetError);
      });
    });

    it("never runs a trap or accessor behind an object's prototype", async () => {
      // Assigning a property would run the trap here, in the test itself.
      const withOwn = (from: object) => Object.create(from, { a: { value: 1, enumerable: true } });
      const prototype = Object.defineProperty({}, "constructor", { get: failingGetter });
      const oddClass = { constructor: guarded(class {}) };
      const oddName = { constructor: class { static get name() { return failingGetter(); } } };
      const oddTag = Object.defineProperty({}, Symbol.toStringTag, { get: failingGetter });
      const { received } = await transfer([guarded({}), prototype, oddClass, oddName, oddTag].map(withOwn));
      expect(received).toEqual([{ a: 1 }, { a: 1 }, { a: 1 }, { a: 1 }, { a: 1 }]);
    });
  });
});
