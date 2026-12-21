import { serialize } from "node:v8";
import { decodeCookieFrame } from "../src/runner/assertion-transport.js";
import { TRANSPORT_CHUNK_BYTES } from "../src/runner/response-transport.js";
import { executeCollectionPreRequestScript } from "../src/runner/collection-script.js";
import { executeTestScript } from "../src/runner/script-sandbox.js";
import type { ExecuteTestScriptOptions } from "../src/runner/script-sandbox.js";
import type { AssertionResult } from "../src/types.js";

const transport = vi.hoisted(() => ({
  workerData: [] as unknown[],
  messages: [] as Array<{ kind: string; ops?: unknown[] }>,
  received: [] as Array<{ kind: string; ops?: unknown[] }>,
}));

// Records what crosses the runner/worker boundary without changing it.
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class RecordingWorker extends actual.Worker {
    constructor(entry: URL, options: { workerData?: unknown }) {
      transport.workerData.push(options.workerData);
      super(entry, options as never);
      this.on("message", (message) => transport.received.push(message));
    }
    postMessage(message: { kind: string; ops?: unknown[] }, ...rest: never[]) {
      transport.messages.push(message);
      super.postMessage(message, ...rest);
    }
  }
  return { ...actual, Worker: RecordingWorker };
});

beforeEach(() => {
  transport.workerData.length = 0;
  transport.messages.length = 0;
  transport.received.length = 0;
});

/** Longest gap between 1 ms timer ticks while `work` runs: the runner's longest uninterrupted turn. */
async function longestTurn<T>(work: () => Promise<T>): Promise<{ value: T; gap: number }> {
  let last = performance.now();
  let gap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  }, 1);
  try {
    const value = await work();
    return { value, gap };
  } finally {
    clearInterval(timer);
  }
}

const opsMessages = (messages: Array<{ kind: string; ops?: unknown[] }>) =>
  messages.filter((message) => message.kind === "ops" || message.kind === "edits");

const spin = (ms: number) => `{ const end = Date.now() + ${ms}; while (Date.now() < end) {} }`;

async function run(code: string, res: Partial<ExecuteTestScriptOptions["res"]> = {}, extra: Partial<ExecuteTestScriptOptions> = {}) {
  const assertionResults: AssertionResult[] = [];
  const result = await executeTestScript({
    code,
    req: { method: "GET", url: "http://localhost/items", headers: {} },
    res: { status: 200, headers: {}, body: {}, responseTime: 1, ...res },
    env: {},
    assertionResults,
    ...extra,
  });
  return { result, assertionResults };
}

describe("executeTestScript worker transport", () => {
  it("keeps both writes when concurrent calls share a response array and the shorter one finishes last", async () => {
    const shared = ["a", "b", "c"];
    const [first, second] = await Promise.all([
      run(`res.body[0] = "first"; ${spin(400)}`, { body: shared }),
      run(`res.body[1] = "second"`, { body: shared }),
    ]);

    expect(first.result.error).toBeUndefined();
    expect(second.result.error).toBeUndefined();
    expect(shared).toEqual(["first", "second", "c"]);
  });

  it("applies only the script's edits when the live array changed while it ran", async () => {
    const shared = [0, 0];
    const pending = run(`${spin(300)} res.body[0] = 1`, { body: shared });
    shared[1] = 7;
    await pending;

    expect(shared).toEqual([1, 7]);
  });

  it("leaves object-keyed maps and object-valued sets untouched when a script only reads them", async () => {
    const key = { id: 1 };
    const member = { id: 2 };
    const map = new Map([[key, { n: 1 }]]);
    const set = new Set([member]);
    const value = map.get(key);
    const { result, assertionResults } = await run(
      `test("reads", () => expect(res.body.map.size + res.body.set.size).to.equal(2))`,
      { body: { map, set } },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "reads", passed: true }]);
    expect(map.size).toBe(1);
    expect([...map.keys()][0]).toBe(key);
    expect(map.get(key)).toBe(value);
    expect(set.size).toBe(1);
    expect([...set][0]).toBe(member);
  });

  it("applies an edit to a map entry or set member exactly once and keeps its identity", async () => {
    const key = { id: 1 };
    const member = { id: 2, hits: 0 };
    const map = new Map([[key, { n: 1 }]]);
    const set = new Set([member]);
    const entry = map.get(key);
    await run(
      `for (const [, v] of res.body.map) v.n += 1; for (const m of res.body.set) m.hits += 1; res.body.map.set("added", 1)`,
      { body: { map, set } },
    );

    expect(map.size).toBe(2);
    expect(map.get(key)).toBe(entry);
    expect(entry).toEqual({ n: 2 });
    expect(set.size).toBe(1);
    expect([...set][0]).toBe(member);
    expect(member.hits).toBe(1);
    expect(map.get("added" as never)).toBe(1);
  });

  it("preserves shared references and cycles inside the response", async () => {
    const shared = { count: 0 };
    const body: Record<string, unknown> = { a: shared, b: shared, list: [shared] };
    body.self = body;
    const { assertionResults } = await run(
      `res.body.a.count += 1; test("aliases", () => expect(res.body.self === res.body && res.body.b.count === 1).to.equal(true))`,
      { body },
    );

    expect(assertionResults).toEqual([{ name: "aliases", passed: true }]);
    expect(shared.count).toBe(1);
    expect(body.self).toBe(body);
  });

  it("starts the worker without the response and streams it in bounded chunks", async () => {
    const body = { rows: Array.from({ length: 120_000 }, (_, index) => ({ index })) };
    const ticks: number[] = [];
    const timer = setInterval(() => ticks.push(performance.now()), 1);
    const { result } = await run("res.body.rows[0].index = -1", { body });
    clearInterval(timer);

    expect(result.error).toBeUndefined();
    expect(body.rows[0]?.index).toBe(-1);
    expect(JSON.stringify(transport.workerData).length).toBeLessThan(1_000);
    const chunks = transport.messages.filter((message) => message.kind === "ops");
    expect(chunks.length).toBeGreaterThan(10);
    expect(Math.max(...chunks.map((chunk) => chunk.ops?.length ?? 0))).toBeLessThan(40_000);
    // The runner kept servicing timers while it prepared the response.
    expect(ticks.length).toBeGreaterThan(10);
  });

  it("refuses a response above the transport limit without sending it", async () => {
    const { result, assertionResults } = await run("", { body: "x".repeat(11 * 1024 * 1024) });

    expect(result.error?.message).toBe("Test script failed: Response exceeds the 10 MiB script transport limit");
    expect(assertionResults).toEqual([{ name: "script execution", passed: false, error: result.error?.message }]);
    expect(transport.messages.filter((message) => message.kind === "ops")).toEqual([]);
  });

  it("carries a text body below the limit in bounded pieces and measures the limit in bytes", async () => {
    const text = "y".repeat(6 * 1024 * 1024);
    const { result, assertionResults } = await run(
      `test("length", () => expect(res.body.length).to.equal(${text.length}))`,
      { body: text },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "length", passed: true }]);
    const pieces = transport.messages.flatMap((message) => message.ops ?? []) as Array<[string, number, string]>;
    expect(pieces.filter((op) => op[0] === "t").every((op) => op[2].length <= 64 * 1024)).toBe(true);
    const json = JSON.stringify({ rows: Array.from({ length: 60_000 }, (_, id) => ({ id, name: "abcdefgh" })) });
    expect(json.length).toBeLessThan(4 * 1024 * 1024);
    const parsed = await run(`test("rows", () => expect(res.body.rows.length).to.equal(60000))`, { body: JSON.parse(json) });
    expect(parsed.assertionResults).toEqual([{ name: "rows", passed: true }]);
  });

  it("keeps a concurrent write at a higher index when a shorter growth result arrives last", async () => {
    const shared = ["a", "b", "c"];
    await Promise.all([
      run(`res.body[3] = "d"; ${spin(400)}`, { body: shared }),
      run(`res.body[4] = "e"`, { body: shared }),
    ]);

    expect(shared).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("still truncates an array when the script shortens it", async () => {
    const shared = [1, 2, 3, 4];
    await run("res.body.length = 2", { body: shared });

    expect(shared).toEqual([1, 2]);
  });

  it("carries own data properties of arrays without running accessors or reading inherited indices", async () => {
    let reads = 0;
    const list = Object.assign([1, 2], { tag: "t" }) as unknown[] & { tag: string };
    Object.defineProperty(list, 2, { get: () => (reads += 1), enumerable: true });
    Array.prototype[3 as never] = "inherited" as never;
    try {
      const { assertionResults } = await run(
        `res.body.tag = res.body.tag + "!"; test("shape", () => expect(Object.keys(res.body).join()).to.equal("0,1,tag"))`,
        { body: list },
      );

      expect(assertionResults).toEqual([{ name: "shape", passed: true }]);
    } finally {
      delete (Array.prototype as unknown as Record<number, unknown>)[3];
    }
    expect(reads).toBe(0);
    expect(list.tag).toBe("t!");
  });

  it("keeps named properties of large caller arrays and replays their edits", async () => {
    const list = Object.assign(Array<number>(70_000), { tag: "original", slice: "label" });

    const { result, assertionResults } = await run(
      `test("tag", () => expect(res.body.tag).to.equal("original"));
       res.body.tag = "edited";`,
      { body: list },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "tag", passed: true }]);
    expect(list.tag).toBe("edited");
    expect(Object.keys(list)).toEqual(["tag", "slice"]);
  });

  it("enumerates a shared caller object once without reading its accessors", async () => {
    const shared = { include: "data", get ignored() { throw new Error("getter must not run"); } };
    const keys = Object.keys;
    let scans = 0;
    const spy = vi.spyOn(Object, "keys").mockImplementation((value) => {
      if (value === shared) scans += 1;
      return keys(value);
    });
    try {
      const { assertionResults } = await run(
        `test("identity", () => expect(res.body.left === res.body.right).to.equal(true));
         test("accessor", () => expect(res.body.left.ignored).to.equal(undefined));`,
        { body: { left: shared, right: shared } },
      );

      expect(assertionResults).toEqual([{ name: "identity", passed: true }, { name: "accessor", passed: true }]);
      expect(scans).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a very sparse array in bounded turns instead of listing its keys", async () => {
    const sparse: unknown[] = [];
    sparse[3_000_000_000] = "end";
    const { value, gap } = await longestTurn(() => run("", { body: sparse }));

    expect(value.result.error?.message).toBe("Test script failed: Response exceeds the 10 MiB script transport limit");
    expect(gap).toBeLessThan(250);
  });

  it("accepts compact numeric JSON at its serialized size in bounded turns", async () => {
    const body = JSON.parse(`[${Array.from({ length: 2_000_000 }, () => 0).join(",")}]`) as number[];
    const { value, gap } = await longestTurn(() => run(`test("len", () => expect(res.body.length).to.equal(2000000))`, { body }));

    expect(value.result.error).toBeUndefined();
    expect(value.assertionResults).toEqual([{ name: "len", passed: true }]);
    expect(gap).toBeLessThan(250);
  }, 20_000);

  it("keeps operation messages within the chunk size and refuses an oversized BigInt", async () => {
    const big = { text: "w".repeat(3 * 1024 * 1024), count: 2n ** 100_000n };
    const { result } = await run(`res.body.copy = "v".repeat(${3 * 1024 * 1024}); res.body.n = res.body.count + 1n`, { body: big });

    expect(result.error).toBeUndefined();
    expect((big as Record<string, unknown>).copy).toHaveLength(3 * 1024 * 1024);
    expect((big as Record<string, unknown>).n).toBe(2n ** 100_000n + 1n);
    const sizes = [...opsMessages(transport.messages), ...opsMessages(transport.received)].map((message) => serialize(message).byteLength);
    expect(opsMessages(transport.received).length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(256 * 1024);
    const refused = await run("", { body: { n: 2n ** 300_000n } });
    expect(refused.result.error?.message).toBe("Test script failed: A BigInt value exceeds 65536 hexadecimal digits");
  });

  it("splits long URLs when sending and replaying the transport graph", async () => {
    const href = `https://example.test/${"x".repeat(300 * 1024)}`;
    const url = new URL(href);
    const { result, assertionResults } = await run(
      `test("path", () => expect(res.body.url.pathname.length).to.equal(${300 * 1024 + 1}));
       res.body.url.href = res.body.url.href + "?edited=yes";`,
      { body: { url } },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "path", passed: true }]);
    expect(url.href).toBe(href + "?edited=yes");
    for (const messages of [transport.messages, transport.received]) {
      const sizes = opsMessages(messages).map((message) => serialize(message).byteLength);
      expect(sizes.length).toBeGreaterThan(1);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(256 * 1024);
    }
  });

  it("keeps live values when replay framing exceeds the cumulative budget", async () => {
    const body = { payload: "original", count: 1 };
    const { result, assertionResults } = await run(
      `res.body.count = 2;
       res.body.payload = "x".repeat(${10 * 1024 * 1024 - 128});
       test("finished", () => expect(res.body.count).to.equal(2));`,
      { body },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([
      { name: "finished", passed: true },
      { name: "script response edits", passed: false, error: "Response edits were discarded: Replay traffic exceeds the 10 MiB script transport limit" },
    ]);
    expect(body).toEqual({ payload: "original", count: 1 });
    expect(opsMessages(transport.received)).toHaveLength(0);
  });

  it("replays new and re-added map and set entries in order without touching other entries", async () => {
    const map = new Map([["a", 1], ["b", 2], ["c", 3]]);
    const set = new Set(["a", "b", "c"]);
    const pending = run(
      `${spin(600)} const m = res.body.map; m.set("d", 4); m.delete("a"); m.set("a", 1);
       const s = res.body.set; s.add("d"); s.delete("a"); s.add("a")`,
      { body: { map, set } },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    map.set("b", 20);
    map.delete("c");
    set.delete("c");
    await pending;

    expect([...map]).toEqual([["b", 20], ["d", 4], ["a", 1]]);
    expect([...set]).toEqual(["b", "d", "a"]);
  });

  it("keeps the live value and reports an edit whose value cannot be carried back", async () => {
    const body = { x: 1, map: new Map([["k", 1]]) };
    const { assertionResults } = await run(`res.body.x = /re/; res.body.map.set("k", () => 1); res.body.y = 2`, { body });

    expect(body).toEqual({ x: 1, map: new Map([["k", 1]]), y: 2 });
    expect(assertionResults).toEqual([
      { name: "script response edits", passed: false, error: "2 edit(s) were not applied because the assigned value cannot be carried back" },
    ]);
  });

  it("skips a nested unsupported assignment without applying part of a map reorder", async () => {
    const original = { value: 1 };
    const map = new Map([["first", original], ["second", { value: 2 }]]);
    const body: { original: unknown; map: typeof map; valid?: { self: unknown } } = { original, map };
    const { result, assertionResults } = await run(
      `const bad = { deep: { value: () => 1 } }; bad.self = bad;
       const valid = {}; valid.self = valid;
       res.body.original = bad;
       res.body.map.delete("first"); res.body.map.set("first", bad);
       res.body.valid = valid;`,
      { body },
    );

    expect(result.error).toBeUndefined();
    expect(body.original).toBe(original);
    expect([...map.keys()]).toEqual(["first", "second"]);
    expect(map.get("first")).toBe(original);
    expect(body.valid?.self).toBe(body.valid);
    expect(assertionResults).toEqual([
      { name: "script response edits", passed: false, error: "2 edit(s) were not applied because the assigned value cannot be carried back" },
    ]);
  });

  it("keeps unsupported collection identities distinct from undefined", async () => {
    const unsupported = () => "caller owned";
    const map = new Map<unknown, string>([[undefined, "visible"], [unsupported, "original"]]);
    const set = new Set<unknown>([unsupported, undefined]);
    const { result, assertionResults } = await run(
      `test("keys", () => expect(res.body.map.get(undefined)).to.equal("visible"));
       res.body.map.delete(undefined); res.body.set.delete(undefined);`,
      { body: { map, set } },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "keys", passed: true }]);
    expect([...map]).toEqual([[unsupported, "original"]]);
    expect([...set]).toEqual([unsupported]);
  });

  it("omits proxies, including revoked and array proxies, without running their traps", async () => {
    let traps = 0;
    const handler = { get: () => (traps += 1), ownKeys: () => (traps += 1, []) };
    const revocable = Proxy.revocable([1], {});
    revocable.revoke();
    const body = { list: new Proxy([1, 2], handler), gone: revocable.proxy, keep: 1 };
    const { result, assertionResults } = await run(
      `test("rest", () => expect(res.body.list === undefined && res.body.gone === undefined && res.body.keep === 1).to.equal(true))`,
      { body },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "rest", passed: true }]);
    expect(traps).toBe(0);
  });

  it("keeps the request and a response that refers to it as one object", async () => {
    const req = { method: "GET", url: "http://localhost/items", headers: {} };
    const { assertionResults } = await run(
      `req.method = "POST"; test("same", () => expect(res.body === req && res.body.method === "POST").to.equal(true))`,
      { body: req },
      { req },
    );

    expect(assertionResults).toEqual([{ name: "same", passed: true }]);
    expect(req.method).toBe("POST");
    expect(transport.workerData.every((data) => !(data as { req?: unknown }).req)).toBe(true);
  });

  it("leaves shared request headers it could not carry untouched when a script only reads them", async () => {
    const bytes = Buffer.from("x");
    const shared: Record<string, unknown> = { a: "1", bytes };
    const readHeader = vi.fn(() => "c");
    const readRequest = vi.fn(() => "items");
    Object.defineProperty(shared, "computed", { get: readHeader, enumerable: true, configurable: true });
    const req = { method: "GET", url: "http://localhost/items", headers: shared as Record<string, string> };
    Object.defineProperty(req, "hint", { get: readRequest, enumerable: true });
    const { assertionResults } = await run(`test("read", () => expect(req.headers.a).to.equal("1"))`, { headers: shared as never }, { req });

    expect(assertionResults).toEqual([{ name: "read", passed: true }]);
    expect(shared.bytes).toBe(bytes);
    expect(Object.getOwnPropertyDescriptor(shared, "computed")?.get).toBe(readHeader);
    expect(readHeader).not.toHaveBeenCalled();
    expect(readRequest).not.toHaveBeenCalled();
  });

  it("replays the order change when a script removes and re-adds a map or set entry", async () => {
    const map = new Map([["a", 1], ["b", 2], ["c", 3]]);
    const set = new Set(["a", "b", "c"]);
    await run(`const v = res.body.map.get("a"); res.body.map.delete("a"); res.body.map.set("a", v); res.body.set.delete("a"); res.body.set.add("a")`, { body: { map, set } });

    expect([...map.keys()]).toEqual(["b", "c", "a"]);
    expect([...set]).toEqual(["b", "c", "a"]);
  });

  it("writes through a sealed property and reports a write to a read-only target", async () => {
    const sealed = Object.seal({ n: 1 });
    const frozen = Object.freeze({ n: 1 });
    const { assertionResults } = await run("res.body.sealed.n = 2; res.body.frozen.n = 2", { body: { sealed, frozen } });

    expect(sealed.n).toBe(2);
    expect(frozen.n).toBe(1);
    expect(assertionResults).toEqual([
      { name: "script response edits", passed: false, error: "1 edit(s) to the response could not be applied because the target is read-only" },
    ]);
  });

  it("keeps one object when the request and response share their headers", async () => {
    const shared: Record<string, string> = { a: "1" };
    const req = { method: "GET", url: "http://localhost/items", headers: shared };
    const { assertionResults } = await run(
      `req.headers.b = "2"; test("aliased", () => expect(res.headers.b).to.equal("2"))`,
      { headers: shared },
      { req },
    );

    expect(assertionResults).toEqual([{ name: "aliased", passed: true }]);
    expect(shared).toEqual({ a: "1", b: "2" });
  });

  it("omits values it cannot carry instead of failing the script", async () => {
    const body = { bytes: Buffer.from("x"), pattern: /x/, error: new Error("e"), keep: 1 };
    const { result, assertionResults } = await run(
      `test("rest", () => expect(res.body.keep === 1 && res.body.bytes === undefined && res.body.pattern === undefined).to.equal(true))`,
      { body },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "rest", passed: true }]);
  });

  it("runs the script with undefined for an unsupported response root", async () => {
    const body = Buffer.from("example");
    const { result, assertionResults } = await run(
      `test("root", () => expect(res.body).to.equal(undefined));`,
      { body },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "root", passed: true }]);
    expect(body.toString()).toBe("example");
  });

  it("preserves existing and new references shared with the environment", async () => {
    const env = {};
    const item = { title: "existing" };
    const body = { env, item, newItem: undefined };
    const { result } = await run(
      `res.body.env.existing = res.body.item;
       res.body.env.created = res.body.newItem = { title: "new" };`,
      { body },
      { env },
    );

    expect(result.error).toBeUndefined();
    const bindings = env as { existing?: object; created?: object };
    expect(bindings.existing).toBe(item);
    expect(bindings.created).toBe(body.newItem);
  });

  it.each([true, false])("preserves live properties when the script assigns accessors with enumerable=%s", async (enumerable) => {
    const body = { keep: "original", list: [1], nested: { prior: true } };
    const { result, assertionResults } = await run(
      `const accessor = { get: () => "script value", enumerable: ${enumerable}, configurable: true };
       Object.defineProperty(res.body, "keep", accessor);
       Object.defineProperty(res.body.list, "0", accessor);
       res.body.nested = Object.defineProperty({}, "child", { ...accessor, enumerable: true });`,
      { body },
    );

    expect(result.error).toBeUndefined();
    expect(body).toEqual({ keep: "original", list: [1], nested: { prior: true } });
    expect(assertionResults).toEqual([{
      name: "script response edits", passed: false,
      error: "3 edit(s) were not applied because the assigned value cannot be carried back",
    }]);
  });

  it.each([
    "map.delete('b'); set.delete('b');",
    "Map.prototype.delete.call(map, 'b'); Set.prototype.delete.call(set, 'b');",
  ])("replays a last-entry reinsertion after an independent live append (%s)", async (remove) => {
    const body = { map: new Map([["a", 1], ["b", 2]]), set: new Set(["a", "b"]) };
    const pending = run(
      `${spin(450)} const { map, set } = res.body;
       ${remove} map.set("b", 2); set.add("b");`,
      { body },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    body.map.set("c", 3);
    body.set.add("c");

    expect((await pending).result.error).toBeUndefined();
    expect([...body.map.keys()]).toEqual(["a", "c", "b"]);
    expect([...body.set]).toEqual(["a", "c", "b"]);
  });

  it("uses native collection operations when a caller Map overrides iteration", async () => {
    const map = new Map([["x", 1]]);
    Object.defineProperty(map, Symbol.iterator, { get() { throw new Error("custom iterator"); } });
    const { result } = await run('res.body.set("x", 2);', { body: map });

    expect(result.error).toBeUndefined();
    expect(map.get("x")).toBe(2);
  });

  it("reports read-only environment edits against the environment", async () => {
    const env = Object.freeze({ keep: "original" });
    const { result, assertionResults } = await run('env.set("keep", "edited")', {}, { env });

    expect(result.error).toBeUndefined();
    expect(env.keep).toBe("original");
    expect(assertionResults).toEqual([{
      name: "script environment edits", passed: false,
      error: "1 edit(s) to the environment could not be applied because the target is read-only",
    }]);
  });

  it("rejects an oversized cookie frame before applying it", async () => {
    const cookies = { set: vi.fn(), get: () => "r".repeat(300 * 1024) };
    const extra = { cookies: cookies as never };
    const rejectedRequest = await run('cookies.set("sample", "s".repeat(300 * 1024));', {}, extra);
    const rejectedReply = await run('cookies.get("sample");', {}, extra);

    expect(rejectedRequest.result.error?.message).toContain("Cookie data exceeds the script transport chunk limit");
    expect(rejectedReply.result.error?.message).toContain("Cookie data exceeds the script transport chunk limit");
    expect(cookies.set).not.toHaveBeenCalled();
  });

  it("counts cookie view backing storage before replying to the script", async () => {
    const thumbnail = new Uint8Array(new ArrayBuffer(300 * 1024), 0, 1);
    const cookies = { toJSON: () => [{ name: "sample", value: "demo", thumbnail }] };
    const { result } = await run("cookies.toJSON()", {}, { cookies: cookies as never });

    expect(result.error?.message).toContain("Cookie data exceeds the script transport chunk limit");
  });

  it("sends cookie values using the same bounded bytes in each direction", async () => {
    const preview = new Uint8Array(new ArrayBuffer(128 * 1024), 0, 1);
    preview[0] = 7;
    const cookies = { toJSON: () => [{ name: "demo", preview, points: new Set([1.5, 2.5]) }] };
    const { result, assertionResults } = await run(
      `const [cookie] = cookies.toJSON();
       test("points", () => expect(cookie.points.size + cookie.preview[0]).to.equal(9));`,
      {},
      { cookies: cookies as never },
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults).toEqual([{ name: "points", passed: true }]);
    const request = transport.received.find((message) => message.kind === "cookie-frame") as { payload?: Uint8Array } | undefined;
    const reply = transport.messages.find((message) => message instanceof Uint8Array) as unknown as Uint8Array;
    expect(request?.payload).toBeInstanceOf(Uint8Array);
    expect(reply).toBeInstanceOf(Uint8Array);
    expect(reply.buffer.byteLength).toBe(reply.byteLength);
    expect(reply.byteLength).toBeLessThan(TRANSPORT_CHUNK_BYTES);
    expect(decodeCookieFrame<{ value: Array<{ name: string }> }>(reply).value[0]?.name).toBe("demo");
  });

  it("uses the validated source even if the caller reuses the options object", async () => {
    const code = `test("original source", () => expect(true).to.equal(true));`;
    const options: ExecuteTestScriptOptions = {
      code,
      req: { method: "GET", url: "http://localhost/items", headers: {} },
      res: { status: 200, headers: {}, body: {}, responseTime: 1 },
      env: {},
      assertionResults: [],
    };
    const pending = executeTestScript(options);
    options.code = "/*" + "s".repeat(10 * 1024 * 1024) + "*/";

    expect((await pending).error).toBeUndefined();
    expect(options.assertionResults).toEqual([{ name: "original source", passed: true }]);
    expect(transport.workerData[0]).toMatchObject({ code });
  });

  it("rejects an oversized test script before it starts a worker", async () => {
    const source = "/*" + "s".repeat(10 * 1024 * 1024) + "*/";
    const { result, assertionResults } = await run(source);

    expect(result.error?.message).toContain("Test script source exceeds the 10 MiB script transport limit");
    expect(assertionResults[0]).toMatchObject({ name: "script execution", passed: false });
    expect(transport.workerData).toHaveLength(0);
  });

  it("preserves numeric error codes from custom cookies in pre-request scripts", async () => {
    const env: Record<string, string> = {};
    const { error } = await executeCollectionPreRequestScript({
      code: `try { cookies.get("demo"); } catch (error) { env.set("seen", typeof error.code + ":" + error.code); }`,
      req: { method: "GET", url: "http://localhost/items", headers: {} },
      env,
      cookies: {
        get() { throw Object.assign(new Error("sample failure"), { code: 42 }); },
      } as never,
    });

    expect(error).toBeUndefined();
    expect(env.seen).toBe("number:42");
  });

  it("returns a short diagnostic for a large binary assertion value", async () => {
    const { result, assertionResults } = await run(
      `test("binary", () => expect(new Uint8Array(200 * 1024)).to.equal(undefined));`,
    );

    expect(result.error).toBeUndefined();
    expect(assertionResults[0]).toMatchObject({ name: "binary", passed: false, actual: "[value too large or cannot be reported]" });
  });

  it("keeps assertions and environment edits when the response edits are too large to return", async () => {
    const env: Record<string, string> = {};
    const { assertionResults } = await run(
      `env.set("kept", "yes"); res.body.big = "z".repeat(11 * 1024 * 1024); test("ran", () => {})`,
      { body: {} },
      { env },
    );

    expect(env).toEqual({ kept: "yes" });
    expect(assertionResults.map((entry) => [entry.name, entry.passed])).toEqual([
      ["ran", true],
      ["script response edits", false],
    ]);
  });

  it("times out inside the budget and lets the next call run", async () => {
    const body = { rows: Array.from({ length: 50_000 }, (_, index) => index) };
    const start = performance.now();
    const slow = await run("while (true) {}", { body }, { timeoutMs: 400 });

    expect(slow.result.error?.message).toBe("Test script failed: Script execution timed out after 400ms");
    expect(performance.now() - start).toBeLessThan(4_000);
    const next = await run(`test("ok", () => expect(res.body.rows.length).to.equal(3))`, { body: { rows: [1, 2, 3] } });
    expect(next.assertionResults).toEqual([{ name: "ok", passed: true }]);
  });

  it("stops preparing a response that cannot be sent before the deadline", async () => {
    const body = Array.from({ length: 400_000 }, (_, index) => ({ index }));
    const { result } = await run("", { body }, { timeoutMs: 50 });

    expect(result.error?.message).toBe("Test script failed: Script execution timed out after 50ms");
  });

  it("keeps request, environment and cookie edits and reports failing assertions with their values", async () => {
    const jar = new Map<string, string>();
    const cookies = {
      get: (name: string) => jar.get(name),
      set: (name: string, value: string) => void jar.set(name, value),
    };
    const req = { method: "GET", url: "http://localhost/items", headers: {} as Record<string, string> };
    const env: Record<string, string> = {};
    const { assertionResults } = await run(
      `env.set("seen", String(res.status)); req.headers["x-seen"] = "yes"; cookies.set("sid", "1");
       test("fails", () => expect(res.body.n).to.equal(2))`,
      { body: { n: 1 } },
      { req, env, cookies: cookies as never },
    );

    expect(env).toEqual({ seen: "200" });
    expect(req.headers).toEqual({ "x-seen": "yes" });
    expect(jar.get("sid")).toBe("1");
    expect(assertionResults[0]).toMatchObject({ name: "fails", passed: false, expected: 2, actual: 1 });
  });

  it("reports a script error as a failed assertion", async () => {
    const { result, assertionResults } = await run("throw new Error('boom')");

    expect(result.error?.message).toBe("Test script failed: Error: boom");
    expect(assertionResults).toEqual([{ name: "script execution", passed: false, error: "Test script failed: Error: boom" }]);
  });

  it("streams large diagnostics and environment edits separately from completion", async () => {
    const env: Record<string, string> = {};
    const { result, assertionResults } = await run(
      `const detail = "d".repeat(38 * 1024);
       env.set("sample", "x".repeat(300 * 1024));
       for (let i = 0; i < 12; i++) test("check " + i, () => expect(detail + i).to.equal("expected"));`,
      {},
      { env },
    );

    expect(env.sample).toHaveLength(300 * 1024);
    expect(result.error).toBeUndefined();
    expect(assertionResults).toHaveLength(12);
    expect(assertionResults[0]).toMatchObject({ name: "check 0", passed: false });
    expect(transport.received.filter((message) => message.kind === "assertions").length).toBeGreaterThan(1);
    expect(transport.received.at(-1)).toEqual({ kind: "result", error: undefined });
    expect(Math.max(...transport.received.map((message) => serialize(message).byteLength))).toBeLessThanOrEqual(256 * 1024);

    const failed = await run('throw new Error("e".repeat(300 * 1024))');
    expect(failed.result.error?.message).toMatch(/…$/);
    expect(serialize(transport.received.at(-1)).byteLength).toBeLessThanOrEqual(256 * 1024);
  });
});
