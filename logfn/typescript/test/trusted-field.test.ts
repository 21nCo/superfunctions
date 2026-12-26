import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKeyDecisionEvent,
  createLogger,
  enrichContext,
  fromKeyDecisionLogEvent,
  isValidLogEvent,
  MAX_EVENT_SIZE,
  redactSecFn,
  toKeyDecisionLogEvent,
  sinkConsole,
  sinkHttp,
  validateAndSerialize,
  type LogEvent,
  type LoggerOptions,
  type PipelineStage,
  type RedactionOptions,
} from "../src/index.js";
import { MAX_TRUSTED_SIZE } from "../src/types.js";
import { MAX_TRAVERSAL } from "../src/validation.js";

type Fields = Record<string, unknown>;

const now = () => new Date("2026-01-14T12:00:00.000Z");
const factsOf = (event: LogEvent) => event.trusted as Fields;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

function collect(options: Partial<LoggerOptions> = {}) {
  const events: LogEvent[] = [];
  const errors: Error[] = [];
  const logger = createLogger({ name: "svc", level: "info", now, sinks: [(batch) => void events.push(...batch)], onError: (error) => void errors.push(error), ...options });
  return { logger, events, errors };
}

/** Logs the same call with and without trustedContext: one event each, equal but for the field `trusted`. */
function compare(trustedContext: Fields, call: () => Fields, options: () => Partial<LoggerOptions>) {
  const [plain, trusted] = [undefined, trustedContext].map((context) => {
    const { logger, events, errors } = collect({ ...options(), trustedContext: context });
    logger.info("m", call());
    expect(errors).toEqual([]);
    expect(events).toHaveLength(1);
    return events[0];
  });
  expect(plain).not.toHaveProperty("trusted");
  const { trusted: field, ...rest } = trusted;
  expect(rest).toEqual(plain);
  return { ctx: trusted.ctx!, trusted: field };
}

const addField = (key: string, value: unknown): PipelineStage => (event) => ({ ...event, ctx: { ...event.ctx, [key]: value } });
const rebuild = (event: LogEvent): LogEvent => ({ ...event, ctx: Object.fromEntries(Object.entries(event.ctx!)) });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("trusted field", () => {
  it("keeps the logger's facts apart from what base, child and call context claim", () => {
    const { logger, events } = collect({ baseContext: { region: "base" }, trustedContext: { region: "eu" }, pipeline: [enrichContext({ trusted: { region: "enriched" } })] });
    logger.info("call", { region: "caller" });
    logger.child({ ctx: { region: "child" } }).info("child");
    expect(events.map(({ ctx, trusted }) => ({ region: ctx!.region, trusted }))).toEqual([
      { region: "caller", trusted: { region: "eu" } },
      { region: "child", trusted: { region: "eu" } },
    ]);
    expect(events[0].ctx).toEqual({ region: "caller", trusted: { region: "enriched" } });
  });

  it("inherits and overrides in a child, also with undefined, and leaves undefined, inherited and hidden keys out", () => {
    const { logger, events } = collect({ trustedContext: { region: "eu", actor: "a1", none: undefined } });
    const own = Object.defineProperty(Object.assign(Object.create({ proto: 1 }), { region: "us", actor: undefined, requestId: "r1" }), "hidden", { value: 1 });
    logger.child({ trustedContext: own }).child({ name: "grandchild" }).info("m");
    logger.info("m");
    expect(events.map((event) => event.trusted)).toEqual([{ region: "us", requestId: "r1" }, { region: "eu", actor: "a1" }]);
  });

  it("has no field without a fact", () => {
    for (const trustedContext of [undefined, {}, { region: undefined }]) {
      const { logger, events } = collect({ trustedContext });
      logger.info("m", { a: 1 }, ["t"]);
      expect(events).toStrictEqual([{ ts: "2026-01-14T12:00:00.000Z", level: "info", msg: "m", name: "svc", version: "0", ctx: { a: 1 }, tags: ["t"] }]);
    }
  });

  it("reads the values once, at construction, into a JSON-safe copy", () => {
    let reads = 0;
    const context: Fields = { get region() { reads += 1; return "eu"; }, big: 1n, at: now(), actor: { id: "a1" } };
    context.self = context;
    const { logger, events } = collect({ trustedContext: context });
    (context.actor as Fields).id = "changed";
    logger.info("one");
    logger.child({ name: "child" }).info("two");
    expect(reads).toBe(1);
    for (const event of events) {
      expect(event.trusted).toEqual({ region: "eu", big: "[unserializable]", at: "2026-01-14T12:00:00.000Z", actor: { id: "a1" }, self: "[circular]" });
    }
  });

  it("accepts an event with a record or a masking text in trusted only", () => {
    const { logger, events } = collect({ trustedContext: { region: "eu" } });
    logger.info("m");
    expect(isValidLogEvent(events[0])).toBe(true);
    expect(isValidLogEvent({ ...events[0], trusted: "eu" })).toBe(true);
    for (const trusted of [null, 1, true, ["eu"]]) expect(isValidLogEvent({ ...events[0], trusted })).toBe(false);
  });
});

describe("trusted field size", () => {
  it("replaces only the value that does not fit", () => {
    const { logger, events } = collect({ trustedContext: { first: "x".repeat(300_000), nested: { big: "x".repeat(300_000) }, region: "eu" } });
    logger.info("m");
    expect(events[0].trusted).toEqual({ first: "[max-size]", nested: "[max-size]", region: "eu", _truncated: true });
  });

  it("holds exactly 8 KB, counted in UTF-8 bytes", () => {
    const room = MAX_TRUSTED_SIZE - bytes({ a: "", region: "eu" });
    for (const [text, kept] of [["x".repeat(room), true], ["x".repeat(room + 1), false], ["€".repeat(room / 2), false]] as const) {
      const { logger, events } = collect({ trustedContext: { a: text, region: "eu" } });
      logger.info("m");
      expect(events[0].trusted).toEqual(kept ? { a: text, region: "eu" } : { a: "[max-size]", region: "eu", _truncated: true });
    }
  });

  it("keeps values in key order and the name of each field", () => {
    const { logger, events } = collect({ trustedContext: { a: "x".repeat(8_100), b: "y".repeat(500), c: "z".repeat(20) } });
    logger.info("m");
    logger.child({ trustedContext: { requestId: "r1" } }).info("m");
    expect(events[0].trusted).toEqual({ a: "x".repeat(8_100), b: "[max-size]", c: "z".repeat(20), _truncated: true });
    expect(events[1].trusted).toMatchObject({ b: "[max-size]", requestId: "r1", _truncated: true });
    for (const event of events) expect(bytes(event.trusted)).toBeLessThanOrEqual(MAX_TRUSTED_SIZE);
  });

  it("never gives up an earlier value that fits for a later name", () => {
    const first = "x".repeat(8_130);
    const { logger, events } = collect({ trustedContext: { first, second: "y".repeat(9_000), after: "eu" } });
    logger.info("m");
    expect(events[0].trusted).toEqual({ first, second: "[max-size]", _truncated: true });
    expect(bytes(events[0].trusted)).toBeLessThanOrEqual(MAX_TRUSTED_SIZE);
  });

  it("keeps a small fact after many that share one large list", () => {
    const shared = Array.from({ length: 100_000 }, () => 1);
    const { logger, events } = collect({ trustedContext: { ...Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`k${index}`, shared])), region: "eu" } });
    logger.info("m");
    expect(events[0].trusted).toMatchObject({ k0: "[max-size]", k19: "[max-size]", region: "eu", _truncated: true });
  });

  it("follows the key order of the merged field in a child", () => {
    const { logger, events } = collect({ trustedContext: { note: "n".repeat(5_000) } });
    logger.child({ trustedContext: { 0: "f".repeat(5_000) } }).info("m");
    expect(events[0].trusted).toEqual({ 0: "f".repeat(5_000), note: "[max-size]", _truncated: true });
  });

  it("applies the limit to a child's own facts, not to what the parent had to cut", () => {
    const actor = "a".repeat(100);
    const note = "n".repeat(8_100);
    const { logger, events } = collect({ trustedContext: { note, actor, huge: undefined } });
    const child = (parent: typeof logger, trustedContext?: Fields) => {
      const created = parent.child({ trustedContext });
      created.info("m");
      return created;
    };
    logger.info("m");
    child(logger, { note: "short" });
    child(logger, { note: undefined });
    const still = child(logger, { requestId: "r1" });
    child(child(still), { note: "short" });
    child(child(still, { huge: "x".repeat(300_000) }), { note: undefined });
    logger.info("m");
    const cut = { note, actor: "[max-size]", _truncated: true };
    expect(events.map((event) => event.trusted)).toEqual([
      cut,
      { note: "short", actor },
      { actor },
      { ...cut, requestId: "r1" },
      { ...cut, requestId: "r1" },
      { note: "short", actor, requestId: "r1" },
      { ...cut, requestId: "r1", huge: "[max-size]" },
      { actor, requestId: "r1", huge: "[max-size]", _truncated: true },
      cut,
    ]);
  });

  it("stays within the limit when the names alone are over it", () => {
    const { logger, events } = collect({ trustedContext: Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`key-${index}`, "value"])) });
    logger.info("m");
    expect(events[0].trusted).toMatchObject({ "key-0": "value", _truncated: true });
    expect(bytes(events[0].trusted)).toBeLessThanOrEqual(MAX_TRUSTED_SIZE);
  });

  it("survives an event over 64 KB, also with long metadata, tags and message", () => {
    const facts = { region: "eu", note: "x".repeat(8_000) };
    const long = "\u0001".repeat(20_000);
    const { logger, events } = collect({ name: long, trustedContext: facts, pipeline: [(event) => ({ ...event, traceId: long, spanId: long, requestId: long, userId: long, tenantId: long })] });
    logger.info("€".repeat(60_000), { blob: "x".repeat(70_000) }, Array.from({ length: 20 }, () => long));
    collect({ trustedContext: facts, sinks: [(batch) => void events.push(...batch)] }).logger.info("short", { blob: "x".repeat(70_000) });
    expect(events).toHaveLength(2);
    for (const event of events) {
      const { event: bounded, truncated } = validateAndSerialize(event);
      expect(truncated).toBe(true);
      expect(bounded.trusted).toEqual(facts);
      expect(bounded.ctx).toEqual({ _truncated: true, _reason: "size_limit", _originalSize: expect.any(Number) });
      expect(bytes(bounded)).toBeLessThanOrEqual(MAX_EVENT_SIZE);
    }
  });

  it("keeps a field that a stage made larger while the event can hold it, then marks it", () => {
    for (const [size, kept] of [[60_000, true], [70_000, false], [200_000, false]] as const) {
      const grow: PipelineStage = (event) => ({ ...event, trusted: { ...factsOf(event), a: "x".repeat(size / 2), b: "x".repeat(size / 2) } });
      const { logger, events } = collect({ trustedContext: { region: "eu" }, pipeline: [grow] });
      logger.info("m".repeat(10_000), { a: 1 });
      const { event } = validateAndSerialize(events[0]);
      const marker = { _truncated: true, _reason: "size_limit", _originalSize: bytes(events[0]) };
      expect(event.ctx).toEqual(marker);
      expect(event.trusted).toEqual(kept ? events[0].trusted : marker);
      expect(event.msg).toMatch(kept ? /^m+\.\.\.\[truncated\]$/ : /^m{10000}$/);
      expect(bytes(event)).toBeLessThanOrEqual(MAX_EVENT_SIZE);
    }
  });
});

describe("trusted field that a stage made too large", () => {
  it.each<[string, Fields]>([
    ["value", { blob: "x".repeat(300_000) }],
    ["key", { ["k".repeat(300_000)]: 1 }],
    ["nested list", { list: Array.from({ length: 300_000 }, () => 1) }],
  ])("is marked when a %s before the facts uses up the walk", (_name, large) => {
    for (const pipeline of [[], [redactSecFn()]]) {
      const { logger, events } = collect({ trustedContext: { region: "eu" }, pipeline: [(event) => ({ ...event, trusted: { ...large, ...factsOf(event) } }), ...pipeline] });
      logger.info("m", { a: 1 });
      const { event } = validateAndSerialize(events[0]);
      expect(event.trusted).toEqual({ _truncated: true, _reason: "size_limit" });
      expect(event.ctx).toEqual({ a: 1 });
    }
  });

  it("is kept while the event fits with a shorter or empty message", () => {
    const { logger, events } = collect({ trustedContext: { region: "eu" } });
    logger.info("m".repeat(100), { a: 1 });
    const grown = (size: number) => validateAndSerialize({ ...events[0], trusted: { region: "eu", fact: "f".repeat(size) } }).event;
    const spare = MAX_EVENT_SIZE - bytes({ ...grown(60_000), msg: "", ctx: { _truncated: true, _reason: "size_limit", _originalSize: MAX_EVENT_SIZE } });
    for (const [room, msg] of [[20, "mmmmmm...[truncated]"], [14, "...[truncated]"], [6, "...[tr"], [0, ""]] as const) {
      const event = grown(60_000 + spare - room);
      expect(event.trusted).toEqual({ region: "eu", fact: "f".repeat(60_000 + spare - room) });
      expect(event.msg).toBe(msg);
      expect(bytes(event)).toBe(MAX_EVENT_SIZE);
    }
    expect(grown(60_000 + spare + 1)).toMatchObject({ msg: "m".repeat(100), trusted: { _reason: "size_limit" } });
  });
});

describe("trusted field redaction", () => {
  const facts = { apiKey: "example-api-key", note: "password=test-password", "ops@example.com": "ops@example.com", region: "eu" };
  const masked = { apiKey: "[redacted]", note: "password=[redacted]", "[redacted]": "[redacted]", region: "eu" };

  it("masks names and values as in ctx, also twice", () => {
    for (const pipeline of [[redactSecFn()], [redactSecFn(), redactSecFn()]]) {
      const { logger, events } = collect({ trustedContext: facts, pipeline });
      logger.info("m", facts);
      expect(events[0].trusted).toEqual(masked);
      expect(events[0].ctx).toEqual(masked);
    }
  });

  it("exempts paths under trusted apart from ctx, and keeps the field when `trusted` itself is allowlisted", () => {
    const facts = { owner: "ops@example.com", other: "ops@example.com" };
    const [exempt, none] = [{ owner: "ops@example.com", other: "[redacted]" }, { owner: "[redacted]", other: "[redacted]" }];
    const rules = { keys: ["trusted"], patterns: [/trusted/, /ops@example\.com/] };
    // `trusted` is allowlisted so that neither the field nor the caller's record of that name is masked as a whole.
    for (const [allowlist, trustedAllowlist, inTrusted, inCtx] of [
      [["trusted"], ["trusted.owner"], exempt, none],
      [["trusted", "trusted.owner"], undefined, none, exempt],
    ] as const) {
      const { logger, events } = collect({ trustedContext: facts, pipeline: [redactSecFn({ ...rules, allowlist: [...allowlist], trustedAllowlist: trustedAllowlist && [...trustedAllowlist] })] });
      logger.info("m", { trusted: facts });
      expect(events[0].trusted).toEqual(inTrusted);
      expect(events[0].ctx).toEqual({ trusted: inCtx });
    }
  });

  const mail = "ops@example.com";
  it.each<[string, string, Fields, Fields]>([
    ["exempts the nested field a path names", "trusted.actor.email", { actor: { email: mail } }, { actor: { email: mail } }],
    ["exempts the list item a path names", "trusted.actors[0]", { actors: [mail, mail] }, { actors: [mail, "[redacted]"] }],
    ["masks a fact whose own key is written like a nested path", "trusted.actor.email", { "actor.email": mail }, { "actor.email": "[redacted]" }],
    ["masks a fact whose own key is written like a list item", "trusted.actors[0]", { "actors[0]": mail }, { "actors[0]": "[redacted]" }],
    ["masks what is inside a fact whose own key is written like a path", "trusted.actor.contact.email", { "actor.contact": { email: mail } }, { "actor.contact": { email: "[redacted]" } }],
    ["masks a sensitive key inside such a fact", "trusted.actor.contact.token", { "actor.contact": { token: "t1" } }, { "actor.contact": { token: "[redacted]" } }],
  ])("%s", (_name, path, trustedContext, expected) => {
    const { logger, events } = collect({ trustedContext, pipeline: [redactSecFn({ trustedAllowlist: [path] })] });
    logger.info("m");
    expect(events[0].trusted).toEqual(expected);
  });

  it("masks a stage's own field of that name as a whole when it is no record", () => {
    for (const value of ["test-private-value", ["test-private-value"]]) {
      const { logger, events } = collect({ pipeline: [(event) => ({ ...event, trusted: value }) as unknown as LogEvent, redactSecFn({ keys: ["trusted"] })] });
      logger.info("m");
      expect(events[0].trusted).toBe("[redacted]");
    }
  });

  it("masks a stage's Error or oversized non-record in trusted as a whole, also through the HTTP sink", async () => {
    const cases: unknown[] = [
      new Error("test-private-diagnostic"),
      new DOMException("test-private-diagnostic", "AbortError"),
      runInNewContext("new Error('test-private-diagnostic')"),
      new Error("x".repeat(300_000)),
      "x".repeat(300_000),
      Array.from({ length: 300_000 }, () => "x"),
    ];
    for (const value of cases) {
      let reads = 0;
      const attach: PipelineStage = (event) => Object.defineProperty({ ...event }, "trusted", {
        enumerable: true,
        get() { reads += 1; return value; },
      }) as LogEvent;
      const { logger, events } = collect({ pipeline: [attach, redactSecFn({ keys: ["trusted"] })] });
      logger.info("m");
      expect(reads).toBe(1);
      expect(events[0].trusted).toBe("[redacted]");
    }
    const fetch = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, status: 200 }));
    const errStage: PipelineStage = (event) => ({ ...event, trusted: new Error("test-private-diagnostic") }) as unknown as LogEvent;
    for (const pipeline of [[errStage], [errStage, redactSecFn()]]) {
      const { logger } = collect({ pipeline, sinks: [sinkHttp({ url: "https://logs.example.com/ingest", fetch, redact: { keys: ["trusted"] } })] });
      logger.info("m");
      await logger.flush();
    }
    const sent = fetch.mock.calls.flatMap(([, init]) => (JSON.parse(init.body) as { events: LogEvent[] }).events);
    expect(sent.map((event) => event.trusted)).toEqual(["[redacted]", "[redacted]"]);
  });

  it("masks the whole field in the HTTP sink when the app lists `trusted` as a sensitive key, and only then", async () => {
    vi.resetModules();
    const other = await import("../src/index.js");
    expect(other.sinkHttp).not.toBe(sinkHttp);
    const set = (value: unknown): PipelineStage => (event) => ({ ...event, trusted: value }) as unknown as LogEvent;
    const error = set(new Error("test-private-diagnostic"));
    const copy: PipelineStage = (event) => JSON.parse(JSON.stringify(event)) as LogEvent;
    const spread: PipelineStage = (event) => ({ ...event, trusted: { ...factsOf(event) } });
    const cases: Array<[string, PipelineStage[], typeof sinkHttp]> = [
      ["text", [set("test-private-diagnostic")], sinkHttp],
      ["Error", [error], sinkHttp],
      ["record", [set({ note: "test-private-diagnostic" })], sinkHttp],
      ["JSON copy", [error, redactSecFn(), copy], sinkHttp],
      ["spread copy", [error, redactSecFn(), spread], sinkHttp],
      ["second loaded copy of the package", [error], other.sinkHttp],
      ["checked facts", [], sinkHttp],
      ["checked facts, JSON copy", [copy], other.sinkHttp],
    ];
    const send = async (pipeline: PipelineStage[], sink: typeof sinkHttp, redact?: { keys: string[] }) => {
      const fetch = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, status: 200 }));
      const { logger, errors } = collect({ trustedContext: { region: "eu" }, pipeline, sinks: [sink({ url: "https://logs.example.com/ingest", fetch, redact })] });
      logger.info("m");
      await logger.flush();
      expect(errors).toEqual([]);
      return (JSON.parse(fetch.mock.calls[0][1].body) as { events: LogEvent[] }).events[0].trusted;
    };
    for (const [name, pipeline, sink] of cases) expect(await send(pipeline, sink, { keys: ["trusted"] }), name).toBe("[redacted]");
    for (const [name, pipeline, sink] of cases.slice(-2)) expect(await send(pipeline, sink), name).toEqual({ region: "eu" });
  });

  it("masks another field that the rules rename to `trusted`, whether or not the app lists that name", async () => {
    const rename = { patterns: [/old/], replacement: "trust" };
    const keys = ["trusted"];
    const stage: PipelineStage = (event) => ({ ...event, olded: "test-private-diagnostic" }) as unknown as LogEvent;
    const renamed = async (pipeline: PipelineStage[], redact: RedactionOptions, trustedContext?: Fields) => {
      const fetch = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, status: 200 }));
      const events: LogEvent[] = [];
      const sinks = [sinkHttp({ url: "https://logs.example.com/ingest", fetch, redact }), (batch: LogEvent[]) => void events.push(...batch)];
      const { logger, errors } = collect({ trustedContext, pipeline: [stage, ...pipeline], sinks });
      logger.info("m");
      await logger.flush();
      expect(errors).toEqual([]);
      const sent = (JSON.parse(fetch.mock.calls[0][1].body) as { events: Fields[] }).events[0];
      return { emitted: events[0] as unknown as Fields, sent };
    };
    const both = redactSecFn({ ...rename, keys });
    for (const context of [undefined, { region: "eu" }]) {
      const once = await renamed([both], {}, context);
      expect(once.emitted["trusted#2"]).toBe("trust");
      expect(once.sent["trusted#2"]).toBe("trust");
      expect((await renamed([both, both], { ...rename, keys }, context)).sent["trusted#2"]).toBe("trust");
      expect((await renamed([], { ...rename, keys }, context)).sent["trusted#2"]).toBe("trust");
      // One redactor renames the field, another one only lists the name, also when its rules change the written name again.
      expect((await renamed([redactSecFn(rename)], { keys }, context)).sent["trusted#2"]).toBe("trust");
      expect((await renamed([redactSecFn(rename)], { keys, patterns: [/trusted/] }, context)).sent["[redacted]#2"]).toBe("trust");
      const open = await renamed([redactSecFn(rename)], {}, context);
      expect(open.sent["trusted#2"]).toBe("trust");
      expect(open.sent.trusted).toEqual(context);
    }
  });

  it("masks every field renamed to a sensitive name, also after more than one collision", () => {
    const fields: PipelineStage = (event) => ({ ...event, olded: "test-private-1", "old#2": "test-private-3", "olded#2": "test-private-2" }) as unknown as LogEvent;
    const { logger, events } = collect({ pipeline: [fields, redactSecFn({ patterns: [/old/], replacement: "trust" }), redactSecFn({ keys: ["trusted#2", "trust#2"] })] });
    logger.info("m");
    expect(events[0]).toMatchObject({ "trusted#2": "[redacted]", "trusted#2#2": "trust", "trust#2": "[redacted]" });
    expect(JSON.stringify(events[0])).not.toContain("test-private");
  });

  describe("names that the rules rename to or from `trusted`", () => {
    const [one, two] = ["test-private-1", "test-private-2"];
    const rename = { patterns: [/old|late/], replacement: "trust" };
    const own = { patterns: [/trust/], replacement: "own", keys: ["owned"] };
    const listed = { keys: ["trusted"] };
    const both = { ...rename, ...listed };
    const checked = { region: "eu" };

    // What a stage sets, the redactors in order, the fields expected for it, and what becomes of the logger's checked facts.
    it.each<[string, Fields, RedactionOptions[], Fields, unknown?]>([
      ["a numbered name in the list, two fields renamed one after the other", { olded: one, "olded#2": two }, [rename, { keys: ["trusted#2"] }], { "trusted#2": "[redacted]", "trusted#2#2": "trust" }],
      ["a numbered name in the list, two fields renamed to one name", { olded: one, lateed: two }, [rename, { keys: ["trusted#2"] }], { "trusted#2": "[redacted]", "trusted#3": "trust" }],
      ["a numbered name in the list, taken by a renamed field", { olded: one, "trusted#2": two }, [rename, { keys: ["trusted#2"] }], { "trusted#2": "[redacted]", "trusted#2#2": "trust" }],
      ["the name the rules would give a record in trusted", { trusted: { note: one } }, [own], { trusted: "own" }],
      ["the name the rules would give a text in trusted", { trusted: one }, [own], { trusted: "own" }],
      ["the name the rules would give an Error in trusted", { trusted: new Error(one) }, [own], { trusted: "own" }],
      ["the name the rules would give trusted, allowlisted", { trusted: "eu" }, [{ ...own, allowlist: ["trusted"] }], { trusted: "eu" }],
      ["a numbered name in the list, the rules give trusted a reserved name", { trusted: { note: one } }, [{ patterns: [/trusted/], replacement: "userId", keys: ["userId#2"] }], { trusted: "userId" }],
      ["a numbered name in the list, the rules give trusted a name already taken", { own: 1, trusted: one }, [{ patterns: [/trusted/], replacement: "own", keys: ["own#2"] }], { own: 1, trusted: "own" }],
      ["a numbered name in the list, the rules give trusted a longer name already taken", { owned: 1, trusted: one }, [{ ...own, keys: ["owned#2"] }], { owned: 1, trusted: "own" }],
      ["a numbered name in the list, the rules give trusted the name of a masked key", { "a@example.com": 1, trusted: one }, [{ patterns: [/trusted/, /a@example\.com/], keys: ["redacted2"] }], { "[redacted]": 1, trusted: "[redacted]" }],
      ["an allowlisted trusted#2 that a renamed field moves on", { olded: one, "trusted#2": two }, [{ ...rename, allowlist: ["trusted#2"] }], { "trusted#2": "trust", "trusted#2#2": "trust" }],
      ["an allowlisted trusted#2 that keeps its name", { "trusted#2": "eu-2" }, [{ ...rename, allowlist: ["trusted#2"] }], { "trusted#2": "eu-2" }],
      ["a stage's own numbered name of a listed key", { "batch#1": "b1" }, [{ keys: ["batch"] }], { "batch#1": "b1" }],
      ["a stage's own numbered name of a default key", { "token#2": "t2" }, [{}], { "token#2": "t2" }],
      ["one redactor that renames and lists", { olded: one }, [both], { "trusted#2": "trust" }, "trust"],
      ["the same redactor twice", { olded: one }, [both, both], { "trusted#2": "trust" }, "trust"],
      ["one redactor renames, the next one lists", { olded: one }, [rename, listed], { "trusted#2": "trust" }, "[redacted]"],
      ["one redactor renames, the next one lists and rewrites", { olded: one }, [rename, { ...listed, patterns: [/trusted/] }], { "[redacted]#2": "trust" }, "[redacted]"],
      ["one redactor renames, no list", { olded: one }, [rename], { "trusted#2": "trust" }],
      ["one redactor lists, the next one renames", { olded: one }, [listed, rename], { "trusted#2": "trust" }, "[redacted]"],
      ["checked facts and no rule for the name", {}, [{}], {}],
      ["checked facts and trusted in the list", {}, [listed], {}, "[redacted]"],
      ["a stage's own trusted#2 and no rule for it", { "trusted#2": "eu-2" }, [{}], { "trusted#2": "eu-2" }],
      ["a stage's own trusted#2 and trusted in the list", { "trusted#2": "eu-2" }, [listed], { "trusted#2": "eu-2" }, "[redacted]"],
    ])("%s", async (_name, fields, redactors, expected, facts = checked) => {
      // Names are given out in field order, so a `trusted` of the stage stands where the row puts it, not where the logger put its own.
      const stage: PipelineStage = ({ trusted, ...event }) => ({ ...event, ...(trusted && !("trusted" in fields) && { trusted }), ...fields }) as unknown as LogEvent;
      for (const trustedContext of [undefined, checked]) {
        const fetch = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, status: 200 }));
        const stages = redactors.map((options) => redactSecFn(options));
        const piped = collect({ trustedContext, pipeline: [stage, ...stages] });
        const posted = collect({ trustedContext, pipeline: [stage, ...stages.slice(0, -1)], sinks: [sinkHttp({ url: "https://logs.example.com/ingest", fetch, redact: redactors.at(-1) })] });
        for (const { logger, errors } of [piped, posted]) {
          logger.info("m");
          await logger.flush();
          expect(errors).toEqual([]);
        }
        const sent = (JSON.parse(fetch.mock.calls[0][1].body) as { events: LogEvent[] }).events[0];
        for (const event of [piped.events[0], sent]) {
          const { ts, level, msg, name, version, ...rest } = event as unknown as Fields;
          expect(rest).toEqual({ ...(trustedContext && { trusted: facts }), ...expected });
        }
      }
    });
  });

  it.each(["[redacted]", "test-mask"])("gives a valid event when the whole field is masked with %j", (replacement) => {
    const decision = createKeyDecisionEvent({ stage: "verify", decision: "allow", category: "allowed", timestamp: now(), correlation: { requestId: "req-001" } });
    const mask = redactSecFn({ keys: ["trusted"], replacement });
    const { logger, events } = collect({ trustedContext: { region: "eu" }, pipeline: [(event) => ({ ...toKeyDecisionLogEvent(decision), trusted: event.trusted }), mask] });
    logger.info("m");
    expect(events[0].trusted).toBe(replacement);
    expect(isValidLogEvent(events[0])).toBe(true);
    expect(fromKeyDecisionLogEvent(events[0])).toEqual({ valid: true, event: decision, issues: [] });
  });

  it("keeps the size marks readable, whatever the rules match", async () => {
    const redact = { keys: ["_truncated"], patterns: [/_truncated|_reason|size_limit/] };
    const fetch = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, status: 200 }));
    const { logger } = collect({
      trustedContext: { big: "x".repeat(9_000), region: "eu" },
      pipeline: [(event) => (event.msg === "grown" ? { ...event, trusted: { blob: "x".repeat(300_000), ...factsOf(event) } } : event), redactSecFn(redact)],
      sinks: [sinkHttp({ url: "https://logs.example.com/ingest", fetch, redact })],
    });
    logger.info("cut");
    logger.info("grown");
    await logger.flush();
    const sent = fetch.mock.calls.flatMap(([, init]) => (JSON.parse(init.body) as { events: LogEvent[] }).events);
    expect(sent.map((event) => event.trusted)).toEqual([{ big: "[max-size]", region: "eu", _truncated: true }, { _truncated: true, _reason: "size_limit" }]);
  });

  it("is masked in the console sink, as JSON and as text", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    collect({ trustedContext: facts, pipeline: [redactSecFn()], sinks: [sinkConsole({ json: true }), sinkConsole({ json: false, color: false })] }).logger.info("m", { a: 1 });
    expect(JSON.parse(log.mock.calls[0][0] as string).trusted).toEqual(masked);
    expect(log.mock.calls[1][0]).toContain(`{"a":1} trusted=${JSON.stringify(masked)}`);
  });

  it("is masked in the HTTP sink without a redaction stage", async () => {
    const fetch = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, status: 200 }));
    const { logger } = collect({ trustedContext: facts, sinks: [sinkHttp({ url: "https://logs.example.com/ingest", fetch })] });
    logger.info("m");
    await logger.flush();
    expect(JSON.parse(fetch.mock.calls[0][1].body).events[0].trusted).toEqual(masked);
  });
});

// Each of these changed ctx, or lost a trusted field, while trusted fields were laid over ctx.
describe("ctx is the same as without trustedContext", () => {
  const email = (name: string) => `${name}@example.com/contact`;

  it("when a stage adds a field after redaction beside a large base value", () => {
    const { ctx, trusted } = compare({ region: "eu" }, () => ({ payload: "p".repeat(180_000) }), () => ({
      baseContext: { region: "r".repeat(120_000) },
      pipeline: [redactSecFn(), addField("tail", "t".repeat(100_000))],
    }));
    expect(ctx.tail).toBe("t".repeat(100_000));
    expect(trusted).toEqual({ region: "eu" });
  });

  it.each([["without", []], ["with", [redactSecFn()]]])("when an undefined key stands at the end of the budget, %s redaction", (_name, pipeline) => {
    const { ctx, trusted } = compare({ namespace: undefined, region: "eu" }, () => ({ payload: "p".repeat(MAX_TRAVERSAL - 18), namespace: undefined }), () => ({ pipeline }));
    expect(Object.keys(ctx)).toContain("payload");
    expect(trusted).toEqual({ region: "eu" });
  });

  it.each<[string, PipelineStage]>([
    ["the old event", (event) => { const redacted = redactSecFn()(event)!; event.ctx = rebuild(redacted).ctx; event.trusted = redacted.trusted; return event; }],
    ["a spread of it", (event) => rebuild(redactSecFn()(event)!)],
  ])("when a stage redacts and rebuilds ctx on %s", (_name, stage) => {
    const { trusted } = compare({ [email("a")]: "eu" }, () => ({ payload: "p".repeat(MAX_TRAVERSAL - 10) }), () => ({ pipeline: [stage] }));
    expect(trusted).toEqual({ "[redacted]/contact": "eu" });
  });

  it("when another copy of the package redacts a frozen, rebuilt event", async () => {
    vi.resetModules();
    const other = await import("../src/index.js");
    expect(other.redactSecFn).not.toBe(redactSecFn);
    const { trusted } = compare({ region: "eu" }, () => ({ payload: "p".repeat(MAX_TRAVERSAL - 10) }), () => ({ pipeline: [(event) => Object.freeze(rebuild(event)), other.redactSecFn()] }));
    expect(trusted).toEqual({ region: "eu" });
  });

  it("when a renamed trusted name and a caller's name redact to the same sensitive name", () => {
    const first = redactSecFn({ patterns: [/x/], replacement: "1" });
    const { ctx, trusted } = compare({ x2: "fact" }, () => ({ a2: "test-private-value" }), () => ({
      pipeline: [(event) => rebuild(first(event)!), redactSecFn({ patterns: [/[1a]/], replacement: "n", keys: ["n2"] })],
    }));
    expect(ctx).toEqual({ n2: "n" });
    expect(trusted).toEqual({ n2: "n" });
  });

  it("when a numbered name is sensitive and a stage copies the event through JSON", () => {
    const { ctx, trusted } = compare({ [email("a")]: undefined, region: "eu" }, () => ({ [email("b")]: "test-private-value" }), () => ({
      baseContext: { [email("a")]: "base" },
      pipeline: [(event) => JSON.parse(JSON.stringify(event)) as LogEvent, redactSecFn({ keys: ["redactedcontact2"] })],
    }));
    expect(ctx).toEqual({ "[redacted]/contact": "base", "[redacted]/contact#2": "[redacted]" });
    expect(trusted).toEqual({ region: "eu" });
  });

  it("when a stage discards a redacted copy and adds a field named like the marker", () => {
    const { ctx, trusted } = compare({ "a@example.com": "f".repeat(250_000), region: "eu" }, () => ({}), () => ({
      pipeline: [(event) => { redactSecFn()(event); return addField("[redacted]", "t".repeat(60_000))(event); }],
    }));
    expect(ctx).toEqual({ "[redacted]": "t".repeat(60_000) });
    expect(trusted).toEqual({ "a@example.com": "[max-size]", region: "eu", _truncated: true });
  });

  it("when a stage deletes a nested value: the next event and the caller's object keep it", () => {
    const facts = { actor: { id: "a1", email: "ops@example.com" } };
    let calls = 0;
    const strip: PipelineStage = (event) => {
      if (calls++ === 0) delete (factsOf(event).actor as Fields).email;
      return event;
    };
    const { logger, events } = collect({ trustedContext: facts, pipeline: [strip] });
    logger.info("one", { a: 1 });
    logger.info("two", { a: 1 });
    expect(events.map(({ ctx, trusted }) => ({ ctx, trusted }))).toEqual([
      { ctx: { a: 1 }, trusted: { actor: { id: "a1" } } },
      { ctx: { a: 1 }, trusted: { actor: { id: "a1", email: "ops@example.com" } } },
    ]);
    expect(facts).toEqual({ actor: { id: "a1", email: "ops@example.com" } });
  });

  it("when a stage freezes everything it can reach", () => {
    const deepFreeze = (value: unknown): void => {
      if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
      Object.freeze(value);
      for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    };
    const facts = { actor: { id: "a1" } };
    const freeze: PipelineStage = (event) => { deepFreeze(event); return event; };
    expect(compare(facts, () => ({ user: { id: "u1" } }), () => ({ pipeline: [freeze] })).trusted).toEqual(facts);
    const { logger, events, errors } = collect({ trustedContext: facts, pipeline: [freeze, redactSecFn()] });
    logger.info("one");
    logger.child({ trustedContext: { requestId: "r1" } }).info("two");
    expect(errors).toEqual([]);
    expect(events.map((event) => event.trusted)).toEqual([facts, { ...facts, requestId: "r1" }]);
    expect(Object.isFrozen(facts) || Object.isFrozen(facts.actor)).toBe(false);
  });

  it("when a large base value cuts the caller's tail and a stage adds a late field", () => {
    const { ctx, trusted } = compare({ region: "eu" }, () => ({ tail: "t".repeat(240_000) }), () => ({
      baseContext: { region: "r".repeat(200_000) },
      pipeline: [redactSecFn(), addField("late", "l".repeat(30_000))],
    }));
    expect(ctx.late).toBe("l".repeat(30_000));
    expect(trusted).toEqual({ region: "eu" });
  });

  it("when enrichContext supplies the same key as a trusted field", () => {
    const { ctx, trusted } = compare({ [email("a")]: "fact" }, () => ({ [email("b")]: "test-private-value" }), () => ({
      pipeline: [enrichContext({ [email("a")]: "enriched" }), redactSecFn({ keys: ["redactedcontact2"] })],
    }));
    expect(ctx).toEqual({ "[redacted]/contact": "enriched", "[redacted]/contact#2": "[redacted]" });
    expect(trusted).toEqual({ "[redacted]/contact": "fact" });
  });
});
