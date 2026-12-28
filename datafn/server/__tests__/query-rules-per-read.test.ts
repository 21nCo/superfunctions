import { afterEach, describe, expect, it, vi } from "vitest";
import { kvId, type DatafnSchema } from "@datafn/core";
import { createMemoryIndexedDirectoryStore, memoryAdapter } from "@superfunctions/db/adapters";
import {
  createDatafnPublicLinksPlugin,
  datafn,
  type DatafnPublicLinkPrincipal,
  type DatafnServerComposablePlugin,
} from "../src/index.js";
import type { DataFnEvent } from "../src/events.js";
import { createDatafnServer, type DatafnServer, type DatafnServerConfig } from "../src/server.js";
import { mutationRoutes } from "./helpers/mutation-routes.js";
import { seedFixture } from "./helpers/seed-fixture.js";

const schema = {
  resources: ["task", "note"].map((name) => ({
    name,
    version: 1,
    fields: [{ name: "title", type: "string", required: true }],
    permissions: { read: { fields: ["id", "title"] }, write: { fields: ["id", "title"] } },
  })),
} satisfies DatafnSchema;
const taskRead = { resource: "task", version: 1 };
const noteRead = { resource: "note", version: 1 };
const reads = [taskRead, noteRead];
const task = { id: "task:test", title: "Test task" };
const note = { id: "note:test", title: "Test note" };
type RulesContext = { parsedBody?: unknown };
type Rule = "plugin" | "host" | "before" | "after" | "list" | "response";
type Call = { rule: Rule; context: unknown; parsedBody: unknown; payload: unknown };

describe("server rules for combined reads", () => {
  const servers: DatafnServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function start<TContext = RulesContext>(config: Partial<DatafnServerConfig<TContext>> = {}) {
    const database = memoryAdapter();
    const server = await createDatafnServer<TContext>({ schema, database, ...config });
    servers.push(server);
    return { server, database, ...mutationRoutes(server) };
  }

  function recordRules() {
    const calls: Call[] = [];
    const record = (rule: Rule, context: unknown, payload: unknown) => calls.push({
      rule, context, payload, parsedBody: (context as RulesContext | undefined)?.parsedBody,
    });
    const plugin = {
      name: "record-rules",
      runsOn: ["server"],
      async authorize({ context, payload }) {
        await Promise.resolve();
        record("plugin", context, payload);
      },
      beforeQuery({ context }, query) {
        record("before", context, query);
        return { ...query as object, limit: 1 };
      },
      afterQuery({ context }, query, result) {
        record("after", context, query);
        if ((query as typeof taskRead).resource === "task") return { ...result as object, data: [] };
      },
      afterQueryList({ context }, queries) {
        record("list", context, queries);
      },
    } satisfies DatafnServerComposablePlugin;
    const config: Partial<DatafnServerConfig<RulesContext>> = {
      plugins: [plugin],
      async authorize(context, _action, payload) {
        await Promise.resolve();
        record("host", context, payload);
        return true;
      },
      routeHooks: {
        afterResponse({ context, payload, response }) {
          record("response", context, payload);
          return response;
        },
      },
    };
    return { calls, config };
  }

  it("runs inline list hooks declared on the app and its server", async () => {
    const calls: string[] = [];
    const app = datafn({
      schema,
      plugins: [{
        name: "app-list-hook",
        runsOn: ["server"],
        afterQueryList() {
          calls.push("app");
        },
      }],
    });
    const server = await app.createServer({
      database: memoryAdapter(),
      plugins: [{
        name: "runtime-list-hook",
        runsOn: ["server"],
        afterQueryList() {
          calls.push("runtime");
        },
      }],
    });
    servers.push(server);
    expect((await mutationRoutes(server).send("query", [taskRead])).status).toBe(200);
    expect(calls).toEqual(["app", "runtime"]);
  });

  it.each([{ input: reads }, { input: [taskRead] }, { input: [] }])(
    "runs the ordered rule passes for $input",
    async ({ input }) => {
      const { calls, config } = recordRules();
      const { database, send } = await start(config);
      await seedFixture(database, { records: { task: [task], note: [note] } });
      const response = await send("query", input);
      expect(response).toMatchObject({
        status: 200,
        body: { ok: true, rulesPerRead: true, result: input.map((read) => ({
          data: read.resource === "note" ? [note] : [],
        })) },
      });

      const transformed = input.map((read) => ({ ...read, limit: 1 }));
      const authorizationInputs = input.length === 0 ? [input] : input;
      const pass = (rule: Rule, payloads: unknown[]) => payloads.map((payload) => ({
        rule, payload, parsedBody: payload,
      }));
      expect(calls.map(({ context: _context, ...call }) => call)).toEqual([
        ...pass("plugin", authorizationInputs),
        ...pass("host", authorizationInputs),
        ...pass("before", input),
        ...pass("after", transformed),
        ...(input.length ? [{ rule: "list", payload: transformed, parsedBody: input }] : []),
        { rule: "response", payload: input, parsedBody: input },
      ]);
      expect(new Set(calls.map(({ context }) => context)).size).toBe(1);
    },
  );

  it("gives afterQuery the same context for a standalone read and a combined read", async () => {
    const { calls, config } = recordRules();
    const { send } = await start(config);
    const transformed = { ...taskRead, limit: 1 };

    for (const input of [taskRead, [taskRead]]) {
      calls.length = 0;
      const response = await send("query", input);
      expect(response.status).toBe(200);
      const after = calls.find((call) => call.rule === "after");
      const responseHook = calls.find((call) => call.rule === "response");
      expect(after).toEqual({
        rule: "after",
        context: responseHook?.context,
        payload: transformed,
        parsedBody: transformed,
      });
      expect(responseHook?.parsedBody).toEqual(input);
    }
  });

  it("runs result hooks for HTTP and executor reads without a database", async () => {
    const afterQuery = vi.fn<NonNullable<DatafnServerComposablePlugin["afterQuery"]>>(
      (_context, _query, result) => ({ ...result as object, marked: true }),
    );
    const afterQueryList = vi.fn();
    const { server, send } = await start({ database: undefined, plugins: [{
      name: "mark-empty-results",
      runsOn: ["server"],
      afterQuery,
      afterQueryList,
    }] });
    const result = { data: [], nextCursor: null, marked: true };
    for (const [input, expected] of [[taskRead, result], [[taskRead], [result]], [[], []]] as const) {
      expect(await send("query", input)).toEqual({
        status: 200,
        body: { ok: true, result: expected, rulesPerRead: true },
      });
      await expect(server.executor.query(input)).resolves.toEqual(expected);
    }
    expect(afterQuery).toHaveBeenCalledTimes(4);
    expect(afterQueryList).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("preserves REST GET result hooks (database configured: %s)", async (withDatabase) => {
    const afterQuery = vi.fn<NonNullable<DatafnServerComposablePlugin["afterQuery"]>>(() => {
      throw new Error("test result hook failure");
    });
    const afterQueryList = vi.fn();
    const logError = vi.fn();
    const { server } = await start({
      rest: true,
      database: withDatabase ? memoryAdapter() : undefined,
      context: { actorId: "test-actor" },
      observability: { logger: { error: logError } },
      plugins: [{ name: "rest-hook", runsOn: ["server"], afterQuery, afterQueryList }],
    });
    const response = await server.router.handle(new Request("http://localhost/datafn/resources/task"));
    expect(response.status).toBe(200);
    const result = { data: [], nextCursor: null };
    expect(await response.json()).toMatchObject({ ok: true, result });
    expect(afterQuery).toHaveBeenCalledTimes(withDatabase ? 1 : 0);
    if (withDatabase) {
      expect(afterQuery.mock.calls[0]?.[0]).not.toHaveProperty("context");
    }
    expect(afterQueryList).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it.each([
    { stage: "plugin", status: 403, code: "FORBIDDEN", denial: "plugin-authorize" },
    { stage: "host", status: 403, code: "FORBIDDEN", denial: "authorize-callback" },
    { stage: "before", status: 403, code: "FORBIDDEN" },
    { stage: "before", status: 400, code: "TEST_BEFORE_FAILED" },
    { stage: "before", status: 400, code: "DFQL_INVALID", replacement: [noteRead] },
    { stage: "before", status: 400, code: "DFQL_INVALID", replacement: null },
    { stage: "before", status: 400, code: "DFQL_INVALID", replacement: false },
    { stage: "before", status: 400, code: "DFQL_INVALID", replacement: 0 },
    { stage: "before", status: 400, code: "DFQL_INVALID", replacement: "" },
  ])("stops on a refusal from $stage ($code, replacement: $replacement)", async ({ stage, status, code, denial, replacement }) => {
    const calls: string[] = [];
    const events: DataFnEvent[] = [];
    const check = (rule: string, payload: unknown) => {
      const resource = (payload as typeof taskRead).resource;
      calls.push(`${rule}:${resource}`);
      return rule === stage && resource === "note";
    };
    const replaceRead = vi.fn(() => noteRead);
    const { database, send } = await start({
      plugins: [{
        name: "refuse-note",
        runsOn: ["server"],
        authorize: ({ payload }) => !check("plugin", payload),
        beforeQuery: (_ctx, payload) => {
          if (!check("before", payload)) return;
          if (code === "DFQL_INVALID") return replacement;
          throw Object.assign(new Error("Test query refusal"), { code });
        },
      }, {
        name: "replace-read",
        runsOn: ["server"],
        beforeQuery: replaceRead,
      }],
      authorize: (_ctx, _action, payload) => !check("host", payload),
      observability: { events: (event) => { events.push(event as DataFnEvent); } },
    });
    const findMany = vi.spyOn(database, "findMany");
    const findOne = vi.spyOn(database, "findOne");
    const response = await send("query", [...reads, taskRead]);
    expect(response).toMatchObject({ status, body: { ok: false, error: { code } } });
    expect(response.body).not.toHaveProperty("rulesPerRead");
    expect(findMany).not.toHaveBeenCalled();
    expect(findOne).not.toHaveBeenCalled();
    if (code === "DFQL_INVALID") {
      expect(replaceRead).toHaveBeenCalledExactlyOnceWith(expect.anything(), taskRead);
      expect(response.body.error.details).toMatchObject({ path: "[1]" });
    }
    expect(calls).toEqual([
      "plugin:task", "plugin:note",
      ...(stage === "plugin" ? [] : ["plugin:task", "host:task", "host:note"]),
      ...(stage === "before" ? ["host:task", "before:task", "before:note"] : []),
    ]);
    expect(events.filter((event) => event.type === "datafn.authorization.denied"))
      .toEqual(denial ? [expect.objectContaining({ metadata: expect.objectContaining({ reason: denial }) })] : []);
  });

  it("keeps result slots when the second database read finishes first", async () => {
    const { database, send } = await start();
    await seedFixture(database, { records: { task: [task], note: [note] } });
    const original = database.findMany.bind(database);
    const finished: string[] = [];
    let finishTask!: () => void;
    const noteFinished = new Promise<void>((resolve) => { finishTask = resolve; });
    vi.spyOn(database, "findMany").mockImplementation(async (input) => {
      if (input.model === "task") await noteFinished;
      const result = await original(input);
      if (input.model === "task" || input.model === "note") finished.push(input.model);
      if (input.model === "note") finishTask();
      return result;
    });

    const response = await send("query", reads);
    expect(finished).toEqual(["note", "task"]);
    expect(response).toMatchObject({ status: 200, body: { result: [{ data: [task] }, { data: [note] }] } });
  });

  it("keeps each result when a hook throws and lets later hooks transform the list", async () => {
    const perRead = vi.fn((_ctx, _query, result) => ({ ...result, later: true }));
    const list = vi.fn((_ctx, _queries, results) => [...results].reverse());
    const failList = vi.fn(() => { throw new Error("Test list hook error"); });
    const logError = vi.fn(() => { throw new Error("Test hook logger error"); });
    const { database, send } = await start({
      observability: { logger: { error: logError } },
      plugins: [{
        name: "throws-in-result-hooks",
        runsOn: ["server"],
        afterQuery: (_ctx, query) => {
          if ((query as typeof taskRead).resource === "task") throw new Error("Test result hook error");
          return { data: [] };
        },
        afterQueryList: failList,
      }, {
        name: "later-result-hooks",
        runsOn: ["server"],
        afterQuery: perRead,
        afterQueryList: list,
      }],
    });
    await seedFixture(database, { records: { task: [task], note: [note] } });
    const combined = await send("query", reads);
    expect(perRead).toHaveBeenNthCalledWith(1, expect.anything(), taskRead, expect.objectContaining({ data: [task] }));
    expect(perRead).toHaveBeenNthCalledWith(2, expect.anything(), noteRead, { data: [] });
    expect(failList).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledExactlyOnceWith(expect.anything(), reads, [
      expect.objectContaining({ data: [task], later: true }),
      { data: [], later: true },
    ]);
    expect(combined).toMatchObject({ status: 200, body: { result: [{ data: [] }, { data: [task] }] } });
    expect(logError).toHaveBeenCalledTimes(2);
    expect(await send("query", taskRead)).toMatchObject({
      status: 200,
      body: { result: { data: [task], later: true } },
    });
    expect(logError).toHaveBeenLastCalledWith("Plugin afterQuery error", expect.objectContaining({
      plugin: "throws-in-result-hooks",
    }));
    expect(logError).toHaveBeenCalledTimes(3);
    expect((await send("query", [])).body.result).toEqual([]);
    expect(failList).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledOnce();
  });

  it("scopes KV keys to each read and leaves unrestricted reads unrestricted", async () => {
    const kvRead = { resource: "kv", version: 1, select: ["id", "value"], sort: ["id:asc"] };
    const a = { id: kvId("a"), value: "alpha" };
    const b = { id: kvId("b"), value: "beta" };
    const { database, server, send } = await start({
      databaseSupportsExactKvIds: true,
      authorize: (context, _action, payload) => {
        const { limit } = payload as { limit?: number };
        if (limit === 1) {
          context.parsedBody = kvRead;
          return { kvKeys: { read: ["a"] } };
        }
        if (limit === 2) return { kvKeys: { read: ["b"] } };
        return true;
      },
    });
    await seedFixture(database, { records: { kv: [b, a], note: [note] } });
    const input = [{ ...kvRead, limit: 1 }, noteRead, { ...kvRead, limit: 2 }, kvRead];
    const result = [{ data: [a] }, { data: [note] }, { data: [b] }, { data: [a, b] }];
    await expect(send("query", input)).resolves.toMatchObject({ status: 200, body: { result } });
    await expect(server.executor.query(input)).resolves.toMatchObject(result);
  });

  it("applies public link rules to every resource in the request", async () => {
    type LinkContext = { actorId: string | null; publicLink: DatafnPublicLinkPrincipal | null };
    const database = memoryAdapter();
    const publicLinks = createDatafnPublicLinksPlugin<{ actorId: string }>({
      authenticateOwner: (request) => {
        const actorId = request.headers.get("x-test-owner");
        return actorId ? { actorId } : null;
      },
      getOwnerActorId: ({ actorId }) => actorId,
      getOwnerNamespace: (id) => `user:${id}`,
      directory: createMemoryIndexedDirectoryStore(),
    });
    const { server, mutation } = await start<LinkContext>({
      database,
      publicLinks,
      schema: {
        ...schema,
        resources: schema.resources.map((resource) => resource.name === "task" ? {
          ...resource,
          capabilities: ["audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } }],
        } : resource),
      },
      context: async (request) => ({
        actorId: request.headers.get("x-test-owner"),
        publicLink: await publicLinks.resolve(database, publicLinks.readToken(request)),
      }),
      authorize: ({ actorId, publicLink }) => Boolean(actorId || publicLink),
      namespaceProvider: {
        getNamespace: ({ publicLink, actorId }) => publicLink?.namespace ?? `user:${actorId}`,
        getActorId: ({ publicLink, actorId }) => publicLink?.actorId ?? actorId ?? undefined,
      },
    });
    const owner = { "x-test-owner": "test-owner" };
    const sendAs = async (route: string, payload: unknown, headers: Record<string, string>) =>
      server.router.handle(new Request(`http://localhost/datafn/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(payload),
      }));
    const inserted = await sendAs("mutation", mutation({
      resource: "task", operation: "insert", id: task.id, record: task,
    }), owner);
    expect(inserted.status).toBe(200);
    const created = await sendAs("public-links", { resource: "task", recordId: task.id, scope: "record", level: "viewer" }, owner);
    expect(created.status).toBe(200);
    const { result } = await created.json();
    const headers = { "x-datafn-public-link-token": result.token };
    const ownRead = { ...taskRead, filters: { id: task.id }, select: ["id", "title"] };
    const allowed = await sendAs("query", [ownRead, ownRead], headers);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ result: [{ data: [task] }, { data: [task] }] });
    const refused = await sendAs("query", [ownRead, noteRead], headers);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
  });

  it.each([false, true])("announces rules on successful queries (revisions enabled: %s)", async (enabled) => {
    const { send } = await start({ revisions: { enabled } });
    for (const body of [taskRead, reads]) {
      expect(await send("query", body)).toMatchObject({ status: 200, body: { ok: true, rulesPerRead: true } });
    }
  });

  it("counts a combined request once against the rate limit", async () => {
    const { send } = await start({ rateLimit: { enabled: true, maxRequests: 1, windowSeconds: 60 } });
    expect((await send("query", reads)).status).toBe(200);
    const refused = await send("query", taskRead);
    expect(refused.status).toBe(429);
    expect(refused.body).not.toHaveProperty("rulesPerRead");
  });

  it.each(["plugin", "host"])("executes reads replaced by %s authorization on both transports", async (stage) => {
    const replacement = { ...taskRead, filters: { title: "Missing task" } };
    const replaceTask = (ctx: RulesContext, payload: unknown) => {
      if ((payload as typeof taskRead).resource === "task") ctx.parsedBody = replacement;
    };
    const observe = vi.fn();
    const observeListBody = vi.fn();
    const observeResponseBody = vi.fn();
    const { database, server, send } = await start({
      authorize(context, _action, payload) {
        observe("host", payload, context.parsedBody);
        if (stage === "host") replaceTask(context, payload);
        return true;
      },
      plugins: [{
        name: "replace-task-read",
        runsOn: ["server"],
        authorize({ context, payload }) {
          if (stage === "plugin") replaceTask(context, payload);
        },
      }, {
        name: "observe-reads",
        runsOn: ["server"],
        authorize({ context, payload }) {
          observe("plugin", payload, context.parsedBody);
        },
        beforeQuery({ context }, payload) {
          const ctx = context as RulesContext;
          observe("before", payload, ctx.parsedBody);
          ctx.parsedBody = noteRead;
        },
        afterQuery({ context }) {
          (context as RulesContext).parsedBody = noteRead;
        },
        afterQueryList({ context }) {
          const ctx = context as RulesContext;
          observeListBody(ctx.parsedBody);
          ctx.parsedBody = noteRead;
        },
      }],
      routeHooks: { afterResponse({ context, response }) {
        observeResponseBody(context.parsedBody);
        return response;
      } },
    });
    await seedFixture(database, { records: { task: [task], note: [note] } });

    for (const { input, result } of [
      { input: reads, result: [{ data: [] }, { data: [note] }] },
      { input: [taskRead], result: [{ data: [] }] },
      { input: taskRead, result: { data: [] } },
    ]) {
      await expect(send("query", input)).resolves.toMatchObject({ status: 200, body: { result } });
      await expect(server.executor.query(input)).resolves.toMatchObject(result);
    }

    const pluginRead = stage === "plugin" ? replacement : taskRead;
    expect(observe.mock.calls.slice(0, 6)).toEqual([
      ["plugin", pluginRead, pluginRead], ["plugin", noteRead, noteRead],
      ["host", pluginRead, pluginRead], ["host", noteRead, noteRead],
      ["before", replacement, replacement], ["before", noteRead, noteRead],
    ]);
    expect(observeListBody).toHaveBeenNthCalledWith(1, [replacement, noteRead]);
    expect(observeResponseBody).toHaveBeenNthCalledWith(1, [replacement, noteRead]);
  });

  it.each(["plugin", "host"].flatMap((stage) => [null, [taskRead], false].map((replacement) => ({ stage, replacement }))))(
    "rejects $replacement from $stage authorization before any read on both transports",
    async ({ stage, replacement }) => {
      const { calls, config } = recordRules();
      const replace = (ctx: RulesContext, payload: unknown) => {
        if ((payload as typeof noteRead).resource === "note") ctx.parsedBody = replacement;
      };
      const { database, server, send } = await start({
        ...config,
        authorize(context, _action, payload) {
          if (stage === "host") replace(context, payload);
          return true;
        },
        plugins: [{
          name: "replace-note-read",
          runsOn: ["server"],
          authorize({ context, payload }) {
            if (stage === "plugin") replace(context, payload);
          },
        }, ...(config.plugins ?? [])],
      });
      const findMany = vi.spyOn(database, "findMany");
      const error = { code: "DFQL_INVALID", details: { path: "[1]" } };
      await expect(send("query", reads)).resolves.toMatchObject({ status: 400, body: { ok: false, error } });
      await expect(server.executor.query(reads)).rejects.toMatchObject({ status: 400, ...error });
      expect(calls.filter(({ rule }) => rule === "before")).toEqual([]);
      if (stage === "plugin") {
        expect(calls.filter(({ rule }) => rule === "plugin").map(({ payload }) => payload))
          .toEqual([taskRead, taskRead]);
      }
      expect(findMany).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 501])("limits combined reads on both transports (configured limit: %s)", async (maxBatchSize) => {
    const { calls, config } = recordRules();
    const { server, send } = await start({ ...config, limits: { maxBatchSize } });
    const limit = maxBatchSize ?? 500;
    const atLimit = Array.from({ length: limit }, () => taskRead);
    const overLimit = [...atLimit, taskRead];
    const error = { code: "LIMIT_EXCEEDED", message: `Batch size ${overLimit.length} exceeds limit ${limit}` };

    await expect(send("query", overLimit)).resolves.toMatchObject({ status: 400, body: { ok: false, error } });
    await expect(server.executor.query(overLimit)).rejects.toMatchObject({ status: 400, ...error });
    expect(calls.map(({ rule }) => rule)).toEqual(["response", "response"]);

    const response = await send("query", atLimit);
    expect(response).toMatchObject({ status: 200, body: { ok: true, rulesPerRead: true } });
    expect(response.body.result).toHaveLength(limit);
    await expect(server.executor.query(atLimit)).resolves.toHaveLength(limit);
  });

  it("uses the same rules for executor.query and for a plugin that handles both shapes", async () => {
    const beforeQuery = vi.fn((_ctx, query) => {
      const adjust = (read: typeof taskRead) => ({ ...read, filters: { title: "Test note" } });
      return Array.isArray(query) ? query.map(adjust) : adjust(query);
    });
    const database = memoryAdapter();
    const { server, send } = await start({ database, plugins: [{
      name: "filter-by-title",
      runsOn: ["server"],
      beforeQuery,
    }] });
    await seedFixture(database, { records: { task: [task], note: [note] } });
    const singleTask = await send("query", taskRead);
    const singleNote = await send("query", noteRead);
    expect(singleTask.body.result.data).toEqual([]);
    expect(singleNote.body.result.data).toEqual([note]);
    beforeQuery.mockClear();

    await expect(server.executor.query(reads)).resolves.toEqual([singleTask.body.result, singleNote.body.result]);
    expect(beforeQuery).toHaveBeenCalledTimes(2);
    expect(beforeQuery).toHaveBeenNthCalledWith(1, expect.objectContaining({
      context: expect.anything(),
    }), taskRead);
    expect(beforeQuery).toHaveBeenNthCalledWith(2, expect.anything(), noteRead);
  });
});
