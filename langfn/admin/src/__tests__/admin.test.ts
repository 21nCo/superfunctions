import { describe, expect, it, vi } from "vitest";
import { LangFn, models, observability } from "langfn";
import { createAdminClient, validateAdminCapabilityManifest, type AdminOperationContext } from "@superfunctions/admin";
import {
  createLangFnAdminAdapter,
  createLangFnAdminClient,
  createLangFnOperatorService,
  createLangFnTraceReader,
  langFnAdminCapability,
  langFnTraceEpoch,
  langFnTraceOwner,
  langFnTraceStorageId,
  MemoryLangFnOperatorStore,
  type LangFnOperatorScope,
  type LangFnOperatorStore,
  type LangFnTraceReader,
} from "../index.js";

function context(projectId: string, workspaceId = "workspace", environmentId?: string): AdminOperationContext {
  return { scope: { installationId: "installation", workspaceId, projectId, environmentId }, actor: { id: "operator", permissions: ["*"] }, requestId: crypto.randomUUID(), source: "console", idempotencyKey: crypto.randomUUID() };
}
function legacyContext(projectId: string): AdminOperationContext {
  return { ...context(projectId), scope: { organizationId: "installation", workspaceId: "workspace", projectId } };
}
type Where = Array<{ field: string; operator?: string; value: unknown }>;
type OrderBy = Array<{ field: string; direction: "asc" | "desc" }>;
/** Minimal database adapter for LangFn's real scope-aware TraceStorage; `stats.read` counts rows it returns. */
function traceTable() {
  const rows: Record<string, unknown>[] = [];
  const stats = { read: 0 };
  const below = (left: unknown, right: unknown) => (typeof left === "number" && typeof right === "number" ? left < right : String(left) < String(right));
  const matches = (row: Record<string, unknown>, where: Where = []) => where.every((clause) =>
    clause.operator === "lt" ? below(row[clause.field], clause.value) : row[clause.field] === clause.value);
  const returned = <T>(values: T[]) => { stats.read += values.length; return values; };
  return {
    stats,
    async create(params: { data: Record<string, unknown> }) { rows.push(structuredClone(params.data)); return params.data; },
    async findOne(params: { where: Where }) { return returned(rows.filter((row) => matches(row, params.where)).slice(0, 1))[0] ?? null; },
    async findMany(params: { where?: Where; limit?: number; offset?: number; orderBy?: OrderBy }) {
      const compare = (left: Record<string, unknown>, right: Record<string, unknown>) => {
        for (const { field, direction } of params.orderBy ?? []) {
          const [a, b] = direction === "desc" ? [right[field], left[field]] : [left[field], right[field]];
          if (a !== b) return below(a, b) ? -1 : 1;
        }
        return 0;
      };
      // Flip the scan order on every call: like a database, rows with equal sort keys have no fixed order.
      rows.reverse();
      const ordered = rows.filter((row) => matches(row, params.where)).sort(compare);
      const offset = params.offset ?? 0;
      return returned(ordered.slice(offset, params.limit === undefined ? undefined : offset + params.limit));
    },
  };
}
const emptyTraces: LangFnTraceReader = { list: async () => ({ items: [], next: null }), get: async () => null };

describe("@langfn/admin", () => {
  it("publishes a valid optional exact operator surface", () => {
    expect(validateAdminCapabilityManifest(langFnAdminCapability)).toEqual([]);
    expect(langFnAdminCapability.availability).toBe("optional-product");
    expect(langFnAdminCapability.operations).toHaveLength(11);
    expect(langFnAdminCapability.operations.every((operation) => operation.minimumScope === "project")).toBe(true);
  });

  it("runs through LangFn, paginates, and isolates the complete scope", async () => {
    const client = new LangFn({ model: new models.MockChatModel({ responses: ["Hello Ada"], usage: { prompt_tokens: 4, completion_tokens: 2 } }) });
    const adapter = createLangFnAdminAdapter(createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: emptyTraces, client: async () => client, createId: () => "invocation-1" }));

    expect(Object.keys(adapter.handlers)).toHaveLength(11);
    await adapter.execute("langfn.profiles.upsert", { id: "primary", name: "Primary", provider: "mock", model: "mock-1" }, context("same-project"));
    await adapter.execute("langfn.profiles.upsert", { id: "secondary", name: "Secondary", provider: "mock", model: "mock-1" }, context("same-project"));
    await adapter.execute("langfn.prompts.upsert", { id: "welcome", name: "Welcome", template: "Welcome {{name}}" }, context("same-project"));
    const run = await adapter.execute<any>("langfn.prompts.run", { promptId: "welcome", profileId: "primary", variables: { name: "Ada" } }, context("same-project"));
    expect(run.data.item).toMatchObject({ id: "invocation-1", promptTokens: 4, completionTokens: 2, totalTokens: 6 });
    expect(JSON.stringify(run)).not.toContain("Hello Ada");

    const first = await adapter.execute<any>("langfn.profiles.list", { limit: 1 }, context("same-project"));
    const second = await adapter.execute<any>("langfn.profiles.list", { limit: 1, cursor: first.data.nextCursor }, context("same-project"));
    expect(first.data.nextCursor).toBe("1");
    expect(second.data.nextCursor).toBeNull();
    const otherWorkspace = await adapter.execute<any>("langfn.profiles.list", {}, context("same-project", "other-workspace"));
    const otherEnvironment = await adapter.execute<any>("langfn.profiles.list", {}, context("same-project", "workspace", "production"));
    expect(otherWorkspace.data.items).toEqual([]);
    expect(otherEnvironment.data.items).toEqual([]);
    expect((await adapter.execute<any>("langfn.profiles.list", {}, legacyContext("same-project"))).data.items).toHaveLength(2);
  });

  it("lists and fetches a prompt run trace only in the scope that produced it", async () => {
    const traceStorage = new observability.TraceStorage(traceTable() as never);
    const client = new LangFn({
      model: new models.MockChatModel({ responses: ["Hello Ada"], usage: { prompt_tokens: 4, completion_tokens: 2 } }),
      observability: { enabled: true, traceStorage },
    });
    const adapter = createLangFnAdminAdapter(createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(traceStorage), client: async () => client }));
    const own = context("same-project", "workspace", "staging");
    await adapter.execute("langfn.profiles.upsert", { id: "primary", name: "Primary", provider: "mock", model: "mock-1" }, own);
    await adapter.execute("langfn.prompts.upsert", { id: "welcome", name: "Welcome", template: "Welcome {{name}}" }, own);
    const run = await adapter.execute<any>("langfn.prompts.run", { promptId: "welcome", profileId: "primary", variables: { name: "Ada" } }, own);
    const traceId: string = run.data.item.traceId;
    expect(traceId).toEqual(expect.any(String));

    const listed = await adapter.execute<any>("langfn.traces.list", {}, own);
    expect(listed.data.items.map((trace: { id: string }) => trace.id)).toEqual([traceId]);
    expect(listed.data.items[0]).toMatchObject({ kind: "completion", status: "succeeded", promptTokens: 4, completionTokens: 2, totalTokens: 6 });
    expect((await adapter.execute<any>("langfn.traces.get", { id: traceId }, own)).data.item.id).toBe(traceId);

    for (const neighbour of [context("same-project", "other-workspace", "staging"), context("same-project", "workspace", "production"), context("same-project", "workspace"), context("other-project", "workspace", "staging")]) {
      expect((await adapter.execute<any>("langfn.traces.list", {}, neighbour)).data.items).toEqual([]);
      await expect(adapter.execute("langfn.traces.get", { id: traceId }, neighbour)).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("reads only rows owned by the exact scope and tolerates out-of-range timestamps", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const owner = langFnTraceOwner(scope);
    const rows = [
      { traceId: "own", tenantId: owner.tenantId, createdAt: 8_640_000_000_000_001, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      { traceId: "odd-usage", tenantId: owner.tenantId, createdAt: 2, usage: { prompt_tokens: 1.5, completion_tokens: -1, total_tokens: 3 }, cost: { total: -1 } },
      { traceId: "foreign", tenantId: langFnTraceOwner({ ...scope, workspaceId: "other-workspace" }).tenantId, createdAt: 1 },
      { traceId: "unowned", createdAt: 1 },
      { traceId: "unpositioned", tenantId: owner.tenantId },
      { traceId: "lossy", tenantId: owner.tenantId, createdAt: "1000000000000000100" },
      { traceId: "padded", tenantId: owner.tenantId, createdAt: "01" },
      { traceId: "numeric-id", id: 7, tenantId: owner.tenantId, createdAt: 1 },
    ];
    let listed: object[] = rows.slice(0, 2);
    const reader = createLangFnTraceReader({
      findMany: async ({ limit }) => structuredClone(listed.slice(0, limit)),
      findOne: async (traceId) => structuredClone(rows.find((row) => row.traceId === traceId) ?? null),
    });
    const { items, next } = await reader.list(scope, { limit: 10, after: null });
    expect(next).toBeNull();
    expect(items.map((trace) => trace.id)).toEqual(["own", "odd-usage"]);
    expect(items[1]).toMatchObject({ promptTokens: 0, completionTokens: 0, totalTokens: 3, costTotal: 0 });
    expect(items[0]).toMatchObject({ startedAt: new Date(0).toISOString(), endedAt: null, totalTokens: 2 });
    // A store that returns foreign, unowned or unpositioned rows breaks its contract: fail closed, even in the lookahead row.
    for (const stray of rows.slice(2)) {
      listed = [rows[1]!, stray];
      await expect(reader.list(scope, { limit: 1, after: null })).rejects.toMatchObject({ code: "internal" });
    }
    expect(await reader.get(scope, "foreign")).toBeNull();
    expect(await reader.get(scope, "unowned")).toBeNull();
    expect((await reader.get(scope, "unpositioned"))?.id).toBe("unpositioned");
  });

  it("pages traces and fetches one by ID without reading the scope's full history", async () => {
    const table = traceTable();
    const storage = new observability.TraceStorage(table as never);
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: "staging" };
    const own = context("same-project", "workspace", "staging");
    for (let index = 0; index < 1000; index += 1) {
      await storage.saveTrace({ ...langFnTraceOwner(scope), traceId: `trace-${index}`, kind: "completion", provider: "mock", model: "mock-1", createdAt: index + 1 });
    }
    await storage.saveTrace({ ...langFnTraceOwner({ ...scope, workspaceId: "other" }), traceId: "foreign", kind: "completion", provider: "mock", model: "mock-1", createdAt: 5000 });
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(storage), client: () => ({ complete: vi.fn() }) });

    const first = await service.listTraces({ limit: 1 }, own);
    expect(first).toMatchObject({ items: [{ id: "trace-999" }], nextCursor: expect.any(String) });
    expect(table.stats.read).toBe(2);
    table.stats.read = 0;
    const second = await service.listTraces({ limit: 2, cursor: first.nextCursor! }, own);
    expect(second.items.map((trace) => trace.id)).toEqual(["trace-998", "trace-997"]);
    expect(table.stats.read).toBeLessThanOrEqual(3);
    const tail = await service.listTraces({ limit: 100, cursor: "t:10:trace-9" }, own);
    expect(tail.items.map((trace) => trace.id)).toEqual(["trace-8", "trace-7", "trace-6", "trace-5", "trace-4", "trace-3", "trace-2", "trace-1", "trace-0"]);
    expect(tail.nextCursor).toBeNull();
    const fractional = await service.listTraces({ limit: 1.5 }, own);
    expect(fractional).toMatchObject({ items: [{ id: "trace-999" }], nextCursor: first.nextCursor });
    await expect(service.listTraces({ limit: Number.NaN }, own)).rejects.toMatchObject({ code: "invalid_argument" });
    for (const cursor of ["1", "t:", "t::trace-1", "t:abc:trace-1", "t:0x10:trace-1", "t:Infinity:trace-1", "t:01:trace-1", "t:1e3:trace-1", "t:9007199254740993:trace-1", "t:9007199254740992:trace-1", "t:1000000000000000128:trace-1", "t:1152921504606846976:trace-1", "t:1"]) {
      await expect(service.listTraces({ limit: 1, cursor }, own)).rejects.toMatchObject({ code: "invalid_argument" });
    }

    table.stats.read = 0;
    expect((await service.getTrace({ id: "trace-3" }, own)).item.id).toBe("trace-3");
    expect(table.stats.read).toBe(1);
    await expect(service.getTrace({ id: "foreign" }, own)).rejects.toMatchObject({ code: "not_found" });
  });

  it("pages traces with equal timestamps exactly once", async () => {
    const storage = new observability.TraceStorage(traceTable() as never);
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const ids = ["a", "b", "c", "d", "e"];
    for (const traceId of ids) await storage.saveTrace({ ...langFnTraceOwner(scope), traceId, kind: "completion", provider: "mock", model: "mock-1", createdAt: 1 });
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(storage), client: () => ({ complete: vi.fn() }) });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await service.listTraces({ limit: 2, cursor }, context("same-project"));
      seen.push(...result.items.map((trace) => trace.id));
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(["e", "d", "c", "b", "a"]);
  });

  it("continues trace pages after the last row read when traces are written between requests", async () => {
    const storage = new observability.TraceStorage(traceTable() as never);
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const save = (traceId: string, createdAt: number, owner = scope) =>
      storage.saveTrace({ ...langFnTraceOwner(owner), traceId, kind: "completion", provider: "mock", model: "mock-1", createdAt });
    // Equal createdAt values straddle the first page boundary.
    for (const [traceId, createdAt] of [["t1", 1], ["t2", 2], ["t3a", 3], ["t3b", 3], ["t3c", 3], ["t4", 4]] as const) await save(traceId, createdAt);
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(storage), client: () => ({ complete: vi.fn() }) });
    const own = context("same-project");

    const first = await service.listTraces({ limit: 3 }, own);
    expect(first.items.map((trace) => trace.id)).toEqual(["t4", "t3c", "t3b"]);
    // New runs, including one with the boundary's own timestamp and a larger ID, land before the cursor.
    await save("t5", 5);
    await save("t3z", 3);
    await save("t6", 6);
    const second = await service.listTraces({ limit: 3, cursor: first.nextCursor! }, own);
    expect(second.items.map((trace) => trace.id)).toEqual(["t3a", "t2", "t1"]);
    expect(second.nextCursor).toBeNull();

    // A cursor carries only a position: in another scope it reads that scope's own traces, never this one's.
    await save("n1", 1, { ...scope, workspaceId: "neighbour" });
    const neighbour = await service.listTraces({ limit: 3, cursor: first.nextCursor! }, context("same-project", "neighbour"));
    expect(neighbour).toEqual({ items: [expect.objectContaining({ id: "n1" })], nextCursor: null });
    expect(await service.listTraces({ limit: 3, cursor: first.nextCursor! }, context("same-project", "workspace", "staging"))).toEqual({ items: [], nextCursor: null });
    // An older row of another scope may reuse the cursor's storage id.
    await storage.saveTrace({ ...langFnTraceOwner({ ...scope, projectId: "other-project" }), traceId: "t3b", kind: "completion", provider: "mock", model: "mock-1", createdAt: 2 });
    expect((await service.listTraces({ limit: 3, cursor: first.nextCursor! }, context("other-project"))).items.map((trace) => trace.id)).toEqual(["t3b"]);
  });

  it("round-trips cursors for long trace IDs", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const owner = langFnTraceOwner(scope).tenantId;
    const storage = new observability.TraceStorage(traceTable() as never);
    const longId = "x".repeat(2000);
    for (const [traceId, createdAt] of [["older", 1], [longId, 2]] as const) {
      await storage.saveTrace({ tenantId: owner, traceId, kind: "completion", provider: "mock", model: "mock-1", createdAt });
    }
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(storage), client: () => ({ complete: vi.fn() }) });
    const page1 = await service.listTraces({ limit: 1 }, context("same-project"));
    expect(page1.items[0]?.id).toBe(longId);
    expect((await service.listTraces({ limit: 1, cursor: page1.nextCursor! }, context("same-project"))).items.map((trace) => trace.id)).toEqual(["older"]);

    // Rows sharing a createdAt and traceId stay apart by their unique storage id.
    const duplicates = new observability.TraceStorage(traceTable() as never);
    for (const id of ["row-a", "row-b"]) await duplicates.saveTrace({ tenantId: owner, id, traceId: "trace-a", kind: "completion", provider: "mock", model: "mock-1", createdAt: 3 });
    const twins = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(duplicates), client: () => ({ complete: vi.fn() }) });
    const twin1 = await twins.listTraces({ limit: 1 }, context("same-project"));
    const twin2 = await twins.listTraces({ limit: 1, cursor: twin1.nextCursor! }, context("same-project"));
    expect([twin1.items.length, twin2.items.length, twin2.nextCursor]).toEqual([1, 1, null]);
  });

  it("lists and continues after epoch timestamps a SQL adapter returns as bigint", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const rows = [2, 1].map((at) => ({ id: `trace-${at}`, traceId: `trace-${at}`, tenantId: langFnTraceOwner(scope).tenantId, createdAt: BigInt(at) }));
    const findMany = async ({ limit, before }: { limit: number; before?: { createdAt: number } }) =>
      rows.filter((row) => !before || Number(row.createdAt) < before.createdAt).slice(0, limit);
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader({ findMany, findOne: async () => null }), client: () => ({ complete: vi.fn() }) });
    const first = await service.listTraces({ limit: 1 }, context("same-project"));
    expect(first.items[0]).toMatchObject({ id: "trace-2", startedAt: new Date(2).toISOString() });
    expect((await service.listTraces({ limit: 1, cursor: first.nextCursor! }, context("same-project"))).items.map((trace) => trace.id)).toEqual(["trace-1"]);
  });

  it("accepts one exactly bindable epoch domain in trace positions and TraceStorage boundaries", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    // [stored or bound value, epoch langFnTraceEpoch returns]; TraceStorage takes a boundary only for a number in the same domain.
    const vectors: Array<[unknown, number | null]> = [
      [0, 0], [1_700_000_000_000, 1_700_000_000_000], [1.5, 1.5], [max, max], [-max, -max], [BigInt(max), max], [BigInt(-max), -max],
      [max + 1, null], [2 ** 53, null], [1e18 + 128, null], [BigInt(2) ** BigInt(60), null], [BigInt(max) + BigInt(1), null], [1e20, null],
      ["1700000000000", 1_700_000_000_000], ["1.5", 1.5], [String(max), max], ["01", null], ["1e3", null], ["", null], ["-0", null], [" 5", null],
      ["9007199254740992", null], ["1000000000000000128", null], ["1000000000000000100", null], ["Infinity", null],
      [Number.NaN, null], [Number.POSITIVE_INFINITY, null], [Number.NEGATIVE_INFINITY, null], [null, null], [undefined, null], [new Date(5), null],
    ];
    const storage = new observability.TraceStorage(traceTable() as never);
    for (const [value, epoch] of vectors) {
      expect(langFnTraceEpoch(value), String(value)).toBe(epoch);
      const query = storage.findMany({ limit: 1, before: { createdAt: value as number, id: "x" } });
      if (typeof value === "number" && epoch !== null) await expect(query).resolves.toEqual([]);
      else await expect(query, String(value)).rejects.toBeInstanceOf(TypeError);
    }
    expect([{ id: "row", traceId: "trace" }, { id: "", traceId: "trace" }, { traceId: "trace" }, { id: null, traceId: "trace" }, { id: 7, traceId: "trace" }].map(langFnTraceStorageId))
      .toEqual(["row", "", "trace", "trace", null]);
  });

  it("never skips rows when the driver binds a cursor epoch in shortest form", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const tenantId = langFnTraceOwner(scope).tenantId;
    // PostgreSQL-like bigint column: stored values are exact decimal strings, and a bound number is sent as String(n), as node-postgres does.
    const exact = (value: unknown) => BigInt(String(value));
    const pgTable = (rows: Record<string, unknown>[]) => ({
      async findOne() { return null; },
      async findMany(params: { where?: Where; limit?: number }) {
        const matches = (row: Record<string, unknown>) => (params.where ?? []).every((clause) => clause.field === "createdAt"
          ? (clause.operator === "lt" ? exact(row.createdAt) < exact(clause.value) : exact(row.createdAt) === exact(clause.value))
          : clause.operator === "lt" ? String(row[clause.field]) < String(clause.value) : row[clause.field] === clause.value);
        const newest = (left: Record<string, unknown>, right: Record<string, unknown>) => {
          const at = exact(right.createdAt) - exact(left.createdAt);
          return at === BigInt(0) ? (String(left.id) < String(right.id) ? 1 : -1) : at > BigInt(0) ? 1 : -1;
        };
        return structuredClone(rows.filter(matches).sort(newest).slice(0, params.limit));
      },
    });
    const datasets = [
      [["a", "1700000000000"], ["b", "1700000000000"], ["c", "1700000000000"], ["d", "1700000000001"], ["e", String(Number.MAX_SAFE_INTEGER)]],
      [["a", "1000000000000000128"], ["b", "1000000000000000128"], ["c", "1000000000000000128"]],
      [["a", "1700000000000"], ["b", "1000000000000000128"]],
    ];
    for (const dataset of datasets) {
      const rows = dataset.map(([id, createdAt]) => ({ id, traceId: id, tenantId, kind: "completion", createdAt }));
      const traces = createLangFnTraceReader(new observability.TraceStorage(pgTable(rows) as never));
      const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces, client: () => ({ complete: vi.fn() }) });
      const seen: string[] = [];
      let cursor: string | undefined;
      const outcome = await (async () => {
        do {
          const result = await service.listTraces({ limit: 1, cursor }, context("same-project"));
          seen.push(...result.items.map((trace) => trace.id));
          cursor = result.nextCursor ?? undefined;
        } while (cursor && seen.length < 10);
        return "listed";
      })().catch((error: { code?: string }) => error.code);
      // Each run either fails closed or returns every row exactly once.
      if (dataset.some(([, createdAt]) => langFnTraceEpoch(createdAt) === null)) expect(outcome).toBe("internal");
      else expect([outcome, [...seen].sort()]).toEqual(["listed", rows.map((row) => row.id).sort()]);
    }
  });

  it("lists and continues after epoch timestamps PostgreSQL returns as decimal strings", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const rows = [1_700_000_000_002, 1_700_000_000_001].map((at) => ({ id: `trace-${at}`, traceId: `trace-${at}`, tenantId: langFnTraceOwner(scope).tenantId, createdAt: String(at) }));
    const findMany = async ({ limit, before }: { limit: number; before?: { createdAt: number } }) =>
      rows.filter((row) => !before || Number(row.createdAt) < before.createdAt).slice(0, limit);
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader({ findMany, findOne: async () => null }), client: () => ({ complete: vi.fn() }) });
    const first = await service.listTraces({ limit: 1 }, context("same-project"));
    expect(first).toEqual({ items: [expect.objectContaining({ id: "trace-1700000000002", startedAt: new Date(1_700_000_000_002).toISOString() })], nextCursor: "t:1700000000002:trace-1700000000002" });
    const second = await service.listTraces({ limit: 1, cursor: first.nextCursor! }, context("same-project"));
    expect(second).toEqual({ items: [expect.objectContaining({ id: "trace-1700000000001" })], nextCursor: null });
  });

  it("pages rows with an explicit empty storage id exactly once", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const storage = new observability.TraceStorage(traceTable() as never);
    for (const [traceId, id, createdAt] of [["a", "", 5], ["b", undefined, 5], ["c", undefined, 4]] as const) {
      await storage.saveTrace({ ...langFnTraceOwner(scope), traceId, id, kind: "completion", provider: "mock", model: "mock-1", createdAt });
    }
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(storage), client: () => ({ complete: vi.fn() }) });
    const seen: string[] = [];
    const cursors: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await service.listTraces({ limit: 1, cursor }, context("same-project"));
      seen.push(...result.items.map((trace) => trace.id));
      cursor = result.nextCursor ?? undefined;
      if (cursor) cursors.push(cursor);
    } while (cursor && seen.length < 10);
    expect(seen).toEqual(["b", "a", "c"]);
    expect(cursors).toEqual(["t:5:b", "t:5:"]);
  });

  it("rejects a same-timestamp page from a store that ignores the boundary", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const rows = ["d", "c", "b", "a"].map((id) => ({ id, traceId: id, tenantId: langFnTraceOwner(scope).tenantId, createdAt: 5 }));
    const ignoresBefore = { findMany: async ({ limit }: { limit: number }) => rows.slice(0, limit), findOne: async () => null };
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(ignoresBefore), client: () => ({ complete: vi.fn() }) });
    await expect(service.listTraces({ limit: 2, cursor: "t:5:b" }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    // A rising createdAt or a repeated row within a page is rejected too.
    const rising = createLangFnTraceReader({ findMany: async () => [{ ...rows[0], createdAt: 4 }, rows[1]], findOne: async () => null });
    await expect(rising.list(scope, { limit: 2, after: null })).rejects.toMatchObject({ code: "internal" });
    const repeated = createLangFnTraceReader({ findMany: async () => [rows[0], rows[1], rows[0]], findOne: async () => null });
    await expect(repeated.list(scope, { limit: 3, after: null })).rejects.toMatchObject({ code: "internal" });
    expect((await createLangFnTraceReader(ignoresBefore).list(scope, { limit: 2, after: null })).items.map((trace) => trace.id)).toEqual(["d", "c"]);
  });

  it("fails closed when a trace reader returns more items than the limit", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const trace = (id: string) => ({ id, scope, provider: "mock", model: "mock-1", kind: "completion" as const, status: "succeeded" as const, promptTokens: 0, completionTokens: 0, totalTokens: 0, costTotal: 0, currency: "USD", startedAt: new Date(5).toISOString(), endedAt: null });
    // Returning c with next at c would skip c: the next page starts after it.
    const oversized = { list: async () => ({ items: [trace("a"), trace("b"), trace("c")], next: { createdAt: 5, id: "c" } }), get: async () => null };
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: oversized, client: () => ({ complete: vi.fn() }) });
    await expect(service.listTraces({ limit: 2 }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    expect(await service.listTraces({ limit: 3 }, context("same-project"))).toMatchObject({ nextCursor: "t:5:c" });
    // A reader that later grows the array it returned does not change the checked page.
    const buffer = [trace("a")];
    const reused = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: { list: async () => ({ items: buffer, next: null }), get: async () => null }, client: () => ({ complete: vi.fn() }) });
    const accepted = await reused.listTraces({ limit: 1 }, context("same-project"));
    buffer.push(trace("b"));
    expect(accepted.items.map((value) => value.id)).toEqual(["a"]);
    // An array whose iterator yields more than its length is read by index.
    const tricky = Object.assign([trace("a")], { [Symbol.iterator]: function* () { yield trace("a"); yield trace("b"); } });
    const iterated = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: { list: async () => ({ items: tricky, next: null }), get: async () => null }, client: () => ({ complete: vi.fn() }) });
    expect((await iterated.listTraces({ limit: 1 }, context("same-project"))).items.map((value) => value.id)).toEqual(["a"]);
    // A page without an items array never yields a cursor.
    const noItems = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: { list: async () => ({ items: {}, next: { createdAt: 5, id: "c" } }) as never, get: async () => null }, client: () => ({ complete: vi.fn() }) });
    await expect(noItems.listTraces({ limit: 1 }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    const emptyWithNext = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: { list: async () => ({ items: [], next: { createdAt: 5, id: "c" } }), get: async () => null }, client: () => ({ complete: vi.fn() }) });
    await expect(emptyWithNext.listTraces({ limit: 2 }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    // Every cursor the service emits is one it accepts, and it moves past the requested position.
    const reader = (items: unknown[], next: unknown) => createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: { list: async () => ({ items, next }) as never, get: async () => null }, client: () => ({ complete: vi.fn() }) });
    for (const [next, at] of [[{ createdAt: Number.NaN, id: "x" }, 0], [{ createdAt: 5, id: 7 }, 5]] as const) {
      await expect(reader([{ ...trace("a"), startedAt: new Date(at).toISOString() }], next).listTraces({ limit: 1 }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    }
    for (const next of [{ createdAt: 5, id: "b" }, { createdAt: 6, id: "a" }, { createdAt: 4, id: "skipped" }]) {
      await expect(reader([trace("a")], next).listTraces({ limit: 1, cursor: "t:5:b" }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    }
    expect(await reader([trace("a")], { createdAt: 5, id: "a" }).listTraces({ limit: 1, cursor: "t:5:b" }, context("same-project"))).toMatchObject({ nextCursor: "t:5:a" });
    const reuse = { list: async (_: unknown, { after }: { after: { createdAt: number; id: string } }) => ({ items: [trace("a")], next: Object.assign(after, { id: "a" }) }), get: async () => null }; // reuses the boundary it got
    expect(await createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: reuse as never, client: () => ({ complete: vi.fn() }) }).listTraces({ limit: 1, cursor: "t:5:b" }, context("same-project"))).toMatchObject({ nextCursor: "t:5:a" });
    for (const items of [Object.assign([trace("a")], { length: 2 }), [undefined]]) {
      await expect(reader(items, null).listTraces({ limit: 2 }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    }
  });

  it("trusts the store's collation for keys that share a createdAt", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    // Like PostgreSQL under en_US: case is ignored first, so "Trace-b" sorts above "trace-a" newest first, against code-unit order.
    const collator = new Intl.Collator("en", { sensitivity: "base" });
    const rows = ["trace-a", "Trace-b", "trace-c", "\u{10000}", "\uE000"].map((id) => ({ id, traceId: id, tenantId: langFnTraceOwner(scope).tenantId, createdAt: 5 }))
      .sort((left, right) => collator.compare(right.id, left.id));
    const findMany = async ({ limit, before }: { limit: number; before?: { createdAt: number; id: string } }) =>
      rows.filter((row) => !before || collator.compare(row.id, before.id) < 0).slice(0, limit);
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader({ findMany, findOne: async () => null }), client: () => ({ complete: vi.fn() }) });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await service.listTraces({ limit: 1, cursor }, context("same-project"));
      seen.push(...result.items.map((trace) => trace.id));
      cursor = result.nextCursor ?? undefined;
    } while (cursor && seen.length < 10);
    expect(seen).toEqual(rows.map((row) => row.id));
  });

  it("pages fractional epochs TraceStorage stored and fails closed on epochs beyond the safe range", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const storage = new observability.TraceStorage(traceTable() as never);
    const save = (traceId: string, createdAt: number) => storage.saveTrace({ ...langFnTraceOwner(scope), traceId, kind: "completion", provider: "mock", model: "mock-1", createdAt });
    await save("fraction", 1.5);
    await save("whole", 1);
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(storage), client: () => ({ complete: vi.fn() }) });
    const first = await service.listTraces({ limit: 1 }, context("same-project"));
    expect(first).toEqual({ items: [expect.objectContaining({ id: "fraction", startedAt: new Date(1).toISOString() })], nextCursor: "t:1.5:fraction" });
    expect(await service.listTraces({ limit: 1, cursor: first.nextCursor! }, context("same-project"))).toEqual({ items: [expect.objectContaining({ id: "whole" })], nextCursor: null });
    // Drivers may bind an epoch beyond +/-MAX_SAFE_INTEGER rounded, so a page that reaches one fails closed instead of skipping rows.
    await save("beyond-safe", 2 ** 60);
    await expect(service.listTraces({ limit: 1 }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    // Cursors issued for safe epochs still continue.
    expect((await service.listTraces({ limit: 1, cursor: "t:1.5:fraction" }, context("same-project"))).items.map((trace) => trace.id)).toEqual(["whole"]);
  });

  it("rejects trace stores and readers that cannot continue a page", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const rows = [2, 1].map((createdAt) => ({ traceId: `trace-${createdAt}`, tenantId: langFnTraceOwner(scope).tenantId, createdAt }));
    const offsetOnly = { findMany: async ({ limit }: { limit: number }) => rows.slice(0, limit), findOne: async () => null };
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(offsetOnly), client: () => ({ complete: vi.fn() }) });
    const first = await service.listTraces({ limit: 1 }, context("same-project"));
    await expect(service.listTraces({ limit: 1, cursor: first.nextCursor! }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
    const legacyPage = { list: async () => ({ items: [], hasMore: true }), get: async () => null } as never;
    const legacy = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: legacyPage, client: () => ({ complete: vi.fn() }) });
    await expect(legacy.listTraces({ limit: 1 }, context("same-project"))).rejects.toMatchObject({ code: "internal" });
  });

  it("keeps array-returning trace readers working and rejects sources it cannot bound", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const trace = (id: string) => ({ id, scope, provider: "mock", model: "mock-1", kind: "completion" as const, status: "succeeded" as const, promptTokens: 0, completionTokens: 0, totalTokens: 0, costTotal: 0, currency: "USD", startedAt: new Date(0).toISOString(), endedAt: null });
    const legacy = { list: async () => [trace("c"), trace("a"), trace("b")], get: async () => null };
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: legacy, client: () => ({ complete: vi.fn() }) });
    const first = await service.listTraces({ limit: 2 }, context("same-project"));
    expect(first.items.map((value) => value.id)).toEqual(["a", "b"]);
    expect(first.nextCursor).toBe("2");
    // In-memory pages use UTF-16 code-unit order, whatever the host locale.
    const unicode = { list: async () => ["b", "a", "é", "Z", "😀", "～"].map(trace), get: async () => null };
    const ordered = await createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: unicode, client: () => ({ complete: vi.fn() }) }).listTraces({ limit: 10 }, context("same-project"));
    expect(ordered.items.map((value) => value.id)).toEqual(["Z", "a", "b", "é", "😀", "～"]);
    await expect(service.listTraces({ limit: 2, cursor: "t:1:a" }, context("same-project"))).rejects.toMatchObject({ code: "invalid_argument" });
    expect(() => createLangFnTraceReader({ getTraces: async () => [] } as never)).toThrow(TypeError);
  });

  it("keeps scopes whose identifiers would alias under a joined key apart", async () => {
    const complete = vi.fn();
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: emptyTraces, client: () => ({ complete }) });
    const owner = context("p", "a\0b");
    const aliased = context("b\0p", "a");
    await service.upsertProfile({ id: "primary", name: "Primary", provider: "mock", model: "mock-1" }, owner);
    await service.upsertPrompt({ id: "welcome", name: "Welcome", template: "Hi" }, owner);
    await expect(service.getPrompt({ id: "welcome" }, aliased)).rejects.toMatchObject({ code: "not_found" });
    await expect(service.getProfile({ id: "primary" }, aliased)).rejects.toMatchObject({ code: "not_found" });
    expect((await service.listPrompts({}, aliased)).items).toEqual([]);
    await expect(service.runPrompt({ promptId: "welcome", profileId: "primary" }, aliased)).rejects.toMatchObject({ code: "not_found" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("refuses to run a prompt or profile a store returns from another scope", async () => {
    const complete = vi.fn();
    const memory = new MemoryLangFnOperatorStore();
    const setup = createLangFnOperatorService({ store: memory, traces: emptyTraces, client: () => ({ complete }) });
    for (const projectId of ["other-project", "same-project"]) {
      await setup.upsertProfile({ id: "primary", name: "Primary", provider: "mock", model: "mock-1" }, context(projectId));
      await setup.upsertPrompt({ id: "welcome", name: "Welcome", template: "Hi" }, context(projectId));
    }
    const foreign: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "other-project", environmentId: null };
    for (const leak of ["prompt", "profile"] as const) {
      // A host store that ignores the requested scope for one record type.
      const store: LangFnOperatorStore = Object.assign(Object.create(memory) as MemoryLangFnOperatorStore, {
        getPrompt: (scope: LangFnOperatorScope, id: string) => memory.getPrompt(leak === "prompt" ? foreign : scope, id),
        getProfile: (scope: LangFnOperatorScope, id: string) => memory.getProfile(leak === "profile" ? foreign : scope, id),
      });
      const leaky = createLangFnOperatorService({ store, traces: emptyTraces, client: () => ({ complete }) });
      await expect(leaky.runPrompt({ promptId: "welcome", profileId: "primary" }, context("same-project"))).rejects.toMatchObject({ code: "not_found" });
    }
    expect(complete).not.toHaveBeenCalled();
  });

  it("lists missing prompt variables in code-unit order", async () => {
    const complete = vi.fn();
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: emptyTraces, client: () => ({ complete }) });
    await service.upsertProfile({ id: "primary", name: "Primary", provider: "mock", model: "mock-1" }, context("same-project"));
    await service.upsertPrompt({ id: "letter", name: "Letter", template: "{{zeta}} {{alpha}} {{Mid}} {{beta}} {{_x}} {{9}}" }, context("same-project"));
    await expect(service.runPrompt({ promptId: "letter", profileId: "primary", variables: { beta: "b" } }, context("same-project")))
      .rejects.toThrow("Missing prompt variables: 9, Mid, _x, alpha, zeta.");
    expect(complete).not.toHaveBeenCalled();
  });

  it("exposes named typed methods and common capability methods", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { items: [], nextCursor: null } }), { status: 200 }));
    const client = createLangFnAdminClient(createAdminClient({ baseUrl: "https://example.test/admin", fetch: fetcher as typeof fetch }));
    await client.profiles.list();
    expect(String(fetcher.mock.calls[0]![0])).toContain("langfn.profiles.list");
    expect(client.prompts.run).toEqual(expect.any(Function));
    expect(client.traces.get).toEqual(expect.any(Function));
    expect(client.availability).toEqual(expect.any(Function));
  });
});
