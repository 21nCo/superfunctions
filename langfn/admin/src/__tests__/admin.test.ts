import { describe, expect, it, vi } from "vitest";
import { LangFn, models, observability } from "langfn";
import { createAdminClient, validateAdminCapabilityManifest, type AdminOperationContext } from "@superfunctions/admin";
import {
  createLangFnAdminAdapter,
  createLangFnAdminClient,
  createLangFnOperatorService,
  createLangFnTraceReader,
  langFnAdminCapability,
  langFnTraceOwner,
  MemoryLangFnOperatorStore,
  type LangFnOperatorScope,
  type LangFnTraceReader,
  type LangFnTraceRecord,
} from "../index.js";

function context(projectId: string, workspaceId = "workspace", environmentId?: string): AdminOperationContext {
  return { scope: { installationId: "installation", workspaceId, projectId, environmentId }, actor: { id: "operator", permissions: ["*"] }, requestId: crypto.randomUUID(), source: "console", idempotencyKey: crypto.randomUUID() };
}
function legacyContext(projectId: string): AdminOperationContext {
  return { ...context(projectId), scope: { organizationId: "installation", workspaceId: "workspace", projectId } };
}
/** Minimal database adapter for LangFn's real scope-aware TraceStorage (eq filters only). */
function traceTable() {
  const rows: Record<string, unknown>[] = [];
  const matches = (row: Record<string, unknown>, where: Array<{ field: string; value: unknown }> = []) =>
    where.every((clause) => row[clause.field] === clause.value);
  return {
    async create(params: { data: Record<string, unknown> }) { rows.push(structuredClone(params.data)); return params.data; },
    async findOne(params: { where: Array<{ field: string; value: unknown }> }) { return rows.find((row) => matches(row, params.where)) ?? null; },
    async findMany(params: { where?: Array<{ field: string; value: unknown }> }) { return rows.filter((row) => matches(row, params.where)); },
  };
}
function scopeKey(scope: LangFnOperatorScope): string {
  return `${scope.installationId}/${scope.workspaceId}/${scope.projectId}/${scope.environmentId ?? ""}`;
}

describe("@langfn/admin", () => {
  it("publishes a valid optional exact operator surface", () => {
    expect(validateAdminCapabilityManifest(langFnAdminCapability)).toEqual([]);
    expect(langFnAdminCapability.availability).toBe("optional-product");
    expect(langFnAdminCapability.operations).toHaveLength(11);
    expect(langFnAdminCapability.operations.every((operation) => operation.minimumScope === "project")).toBe(true);
  });

  it("runs through LangFn, paginates, and isolates the complete scope", async () => {
    const traces = new Map<string, LangFnTraceRecord[]>();
    const traceReader: LangFnTraceReader = {
      async list(scope) { return structuredClone(traces.get(scopeKey(scope)) ?? []); },
      async get(scope, id) { return structuredClone((traces.get(scopeKey(scope)) ?? []).find((trace) => trace.id === id) ?? null); },
    };
    const client = new LangFn({ model: new models.MockChatModel({ responses: ["Hello Ada"], usage: { prompt_tokens: 4, completion_tokens: 2 } }) });
    const adapter = createLangFnAdminAdapter(createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: traceReader, client: async () => client, createId: () => "invocation-1" }));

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
    const client = new LangFn({
      model: new models.MockChatModel({ responses: ["Hello Ada"], usage: { prompt_tokens: 4, completion_tokens: 2 } }),
      observability: { enabled: true, traceStorage: new observability.TraceStorage(traceTable() as never) },
    });
    const adapter = createLangFnAdminAdapter(createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: createLangFnTraceReader(client), client: async () => client }));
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

  it("reads only rows owned by the exact scope and skips malformed timestamps", async () => {
    const scope: LangFnOperatorScope = { installationId: "installation", workspaceId: "workspace", projectId: "same-project", environmentId: null };
    const owner = langFnTraceOwner(scope);
    const rows = [
      { traceId: "own", tenantId: owner.tenantId, createdAt: 1e20, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      { traceId: "foreign", tenantId: langFnTraceOwner({ ...scope, workspaceId: "other-workspace" }).tenantId },
      { traceId: "unowned" },
      { traceId: "odd-usage", tenantId: owner.tenantId, usage: { prompt_tokens: 1.5, completion_tokens: -1, total_tokens: 3 }, cost: { total: -1 } },
    ];
    const reader = createLangFnTraceReader({ getTraces: async () => structuredClone(rows) });
    const listed = await reader.list(scope);
    expect(listed.map((trace) => trace.id)).toEqual(["own", "odd-usage"]);
    expect(listed[1]).toMatchObject({ promptTokens: 0, completionTokens: 0, totalTokens: 3, costTotal: 0 });
    expect(listed[0]).toMatchObject({ startedAt: new Date(0).toISOString(), endedAt: null, totalTokens: 2 });
    expect(await reader.get(scope, "foreign")).toBeNull();
    expect(await reader.get(scope, "unowned")).toBeNull();
  });

  it("lists missing prompt variables in sorted order", async () => {
    const complete = vi.fn();
    const service = createLangFnOperatorService({ store: new MemoryLangFnOperatorStore(), traces: { list: async () => [], get: async () => null }, client: () => ({ complete }) });
    await service.upsertProfile({ id: "primary", name: "Primary", provider: "mock", model: "mock-1" }, context("same-project"));
    await service.upsertPrompt({ id: "letter", name: "Letter", template: "{{zeta}} {{alpha}} {{Mid}} {{beta}}" }, context("same-project"));
    await expect(service.runPrompt({ promptId: "letter", profileId: "primary", variables: { beta: "b" } }, context("same-project")))
      .rejects.toThrow("Missing prompt variables: alpha, Mid, zeta.");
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
