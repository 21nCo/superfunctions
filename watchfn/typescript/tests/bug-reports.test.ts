import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import { Kysely, SqliteDialect } from "kysely";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserClient } from "../../agents/browser/src/index";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { BUG_ISSUES_TABLE, BUG_REPORTS_TABLE, createBugReports, getSchema } from "../src/bug-reports";
import { createWatchRouter } from "../src/http";
import { createMemoryStorage, createWatch, type StorageAdapter } from "../src/index";
import { createSqliteStorage } from "../src/sqlite";
import type { BugReport } from "../src/core/bug-report";
import { issueBody } from "../src/integrations/botfn/provider";
import { AUTH, bug, cleanup, gate, githubClient, githubRoute, linkedIssue, post, ref, runCleanups, serveWatch, setupDelivery, setupWithoutDelivery, track, type Setup } from "./bug-report-helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await runCleanups();
});

const browser = async (setup: Setup) =>
  new BrowserClient({ endpoint: `${await serveWatch(setup)}/ingest`, projectId: "ignored", headers: AUTH, autoTrack: false, sampleRate: 0, retries: 0 });
const queryReports = async (setup: Setup) => (await (await setup.handle(post("/query", { type: "bug_report" }))).json()).events;

async function deliveryMigration(dialect: "postgres" | "mysql"): Promise<string[]> {
  // The repository's own migration generator. Loaded by path, because it is no dependency of this package.
  const load = (file: string) => import(new URL(`../../../packages/cli/src/utils/${file}`, import.meta.url).href);
  const { generateMigrationStatements } = await load("generators.ts");
  const { createMigrationPlan, diffTables } = await load("schema-diff.ts");
  const { schemas } = getSchema();
  return generateMigrationStatements(createMigrationPlan("watchfn", 0, 1, diffTables(schemas, [], "watchfn")), schemas, dialect);
}

describe("without delivery", () => {
  it("ignores ordinary events that copy a report key when checking identity", async () => {
    const setup = await setupWithoutDelivery();
    const key = createHash("sha256").update(JSON.stringify([ref.app, ref.reportId])).digest("hex");
    const ordinary = () => setup.watch.ingest({ type: "bug_report", attributes: { bugReportKey: key }, data: { ordinary: true } });
    expect((await ordinary()).ok).toBe(true);
    expect((await setup.ingest(bug())).status).toBe(202);
    expect((await ordinary()).ok).toBe(true);
    expect((await setup.ingest(bug())).status).toBe(202);
    expect((await setup.ingest({ ...bug(), context: {} })).status).toBe(409);
    expect(await queryReports(setup)).toHaveLength(3);
  });

  it("stores the browser client's report as an event and answers 503 for its issue", async () => {
    const setup = await setupWithoutDelivery();
    const client = await browser(setup);
    await client.capture(bug());
    expect(await queryReports(setup)).toMatchObject([{ type: "bug_report", timestamp: "2026-10-20T00:00:00.000Z", data: bug() }]);
    await expect(client.readBugIssueStatus(ref)).rejects.toMatchObject({ status: 503 });
    await client.close();
  });

  it("accepts the same report once and refuses changed content", async () => {
    const setup = await setupWithoutDelivery();
    const responses = await Promise.all([setup.ingest(bug()), setup.ingest(bug()), setup.ingest([bug(), bug()])]);
    expect(responses.map((response) => response.status)).toEqual([202, 202, 202]);
    expect((await setup.ingest([track, { ...bug(), context: {} }])).status).toBe(409);
    expect((await setup.ingest([track, bug("twin"), { ...bug("twin"), context: {} }])).status).toBe(409);
    expect((await setup.events()).map((event) => event.data)).toEqual([bug()]);
  });

  it("refuses an envelope above the runtime's nesting limit before writing co-batched events", async () => {
    const setup = await setupWithoutDelivery();
    let value: unknown = "deep";
    for (let depth = 0; depth < 40; depth += 1) value = [value];
    expect((await setup.ingest([track, { ...bug(), context: { value } }])).status).toBe(400);
    expect(await setup.events()).toEqual([]);
  });
});

describe("the lookup of a stored report", () => {
  const key = createHash("sha256").update(JSON.stringify([ref.app, ref.reportId])).digest("hex");

  /** Counts the events each storage query returns; `ignoreId` models an adapter that predates the ID filter. */
  function counting(storage: StorageAdapter, ignoreId = false) {
    const returned: number[] = [];
    const counted: StorageAdapter = {
      kind: storage.kind,
      durable: storage.durable,
      rejectsDuplicateIds: storage.rejectsDuplicateIds,
      open: async () => storage.open?.(),
      close: async () => storage.close?.(),
      write: (events) => storage.write(events),
      query: async ({ id, ...query }) => {
        const events = await storage.query(ignoreId ? query : { id, ...query });
        returned.push(events.length);
        return events;
      },
    };
    return { returned, storage: counted };
  }
  async function crowded(storage: StorageAdapter) {
    const setup = await setupWithoutDelivery(storage);
    const copies = () => setup.watch.ingestBatch(Array.from({ length: 50 }, () => ({ type: "bug_report", attributes: { bugReportKey: key }, data: { ordinary: true } })));
    await copies();
    expect((await setup.ingest(bug())).status).toBe(202);
    await copies();
    return setup;
  }
  const sqliteStorage = () => {
    const native = new Database(":memory:");
    cleanup(() => native.close());
    return createSqliteStorage({ adapter: drizzleAdapter({ db: drizzle(native), dialect: "sqlite" }) });
  };

  it.each([
    ["memory", createMemoryStorage],
    ["SQLite", sqliteStorage],
  ])("reads one event on %s among many with the same report key", async (_name, create) => {
    const { returned, storage } = counting(create());
    const setup = await crowded(storage);
    returned.length = 0;
    expect((await setup.ingest(bug())).status).toBe(202);
    expect((await setup.ingest({ ...bug(), context: {} })).status).toBe(409);
    expect(returned).toEqual([1, 1]);
  });

  it("still finds the report in a storage that ignores the ID filter", async () => {
    const setup = await crowded(counting(createMemoryStorage(), true).storage);
    expect((await setup.ingest(bug())).status).toBe(202);
    expect((await setup.ingest({ ...bug(), context: {} })).status).toBe(409);
    expect(await queryReports(setup)).toHaveLength(100);
  });

  it.each(["rejects", "returns no matches for"] as const)("still finds the report in a storage that %s the ID filter", async (behavior) => {
    const memory = createMemoryStorage();
    const setup = await crowded({
      ...memory,
      query: async (query) => {
        if (!Object.hasOwn(query, "id")) return memory.query(query);
        if (behavior === "rejects") throw new TypeError("Unknown storage query field");
        return [];
      },
    });
    expect((await setup.ingest(bug())).status).toBe(202);
    expect((await setup.ingest({ ...bug(), context: {} })).status).toBe(409);
  });
});

describe("routers that share a store without delivery", () => {
  /** Two views of one store. Their first lookups both finish before either request writes, and then one writes after the other. */
  function racing(views: [StorageAdapter, StorageAdapter]): StorageAdapter[] {
    let waiting = 2;
    let open!: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    let writes: Promise<unknown> = Promise.resolve();
    return views.map((storage) => {
      let first = true;
      return {
        kind: storage.kind,
        durable: storage.durable,
        rejectsDuplicateIds: storage.rejectsDuplicateIds,
        open: async () => storage.open?.(),
        close: async () => storage.close?.(),
        write: (events) => {
          const run = writes.then(() => storage.write(events));
          writes = run.catch(() => undefined);
          return run;
        },
        query: async (query) => {
          const found = await storage.query(query);
          if (first) {
            first = false;
            if (--waiting === 0) open();
            await both;
          }
          return found;
        },
      };
    });
  }
  const memory = async (): Promise<[StorageAdapter, StorageAdapter]> => {
    const storage = createMemoryStorage();
    return [storage, storage];
  };
  /** Two connections to one file, as two server processes have. */
  const sqlite = async (): Promise<[StorageAdapter, StorageAdapter]> => {
    const directory = await mkdtemp(join(tmpdir(), "watchfn-reports-"));
    cleanup(() => rm(directory, { recursive: true, force: true }));
    const connect = () => {
      const native = new Database(join(directory, "events.sqlite"));
      cleanup(() => native.close());
      return createSqliteStorage({ adapter: drizzleAdapter({ db: drizzle(native), dialect: "sqlite" }) });
    };
    return [connect(), connect()];
  };

  it.each([
    ["memory", memory],
    ["SQLite", sqlite],
  ])("store an identical report once and refuse different content on %s", async (_name, create) => {
    for (const [second, statuses] of [
      [bug(), [202, 202]],
      [{ ...bug(), context: { rival: true } }, [202, 409]],
    ] as const) {
      const [left, right] = racing(await create());
      const setups = [await setupWithoutDelivery(left), await setupWithoutDelivery(right)];
      const responses = await Promise.all([setups[0].ingest([track, bug()]), setups[1].ingest([track, second])]);
      expect(responses.map((response) => response.status).sort()).toEqual(statuses);
      const events = await setups[0].events();
      expect(events.filter((event) => event.type === "bug_report")).toHaveLength(1);
      // A refused request leaves none of its other events either.
      expect(events.filter((event) => event.type === track.type)).toHaveLength(statuses.filter((status) => status === 202).length);
    }
  });

  it("refuses report writes through an upsert store that did not opt in, while ordinary events still work", async () => {
    const rows = new Map<string, Parameters<StorageAdapter["write"]>[0][number]>();
    const storage: StorageAdapter = {
      kind: "custom",
      durable: true,
      write: async (events) => {
        for (const event of events) rows.set(event.id, event);
      },
      query: async () => [...rows.values()].filter((event) => event.type === "bug_report"),
    };
    const [left, right] = racing([storage, storage]);
    const setups = [await setupWithoutDelivery(left), await setupWithoutDelivery(right)];
    const responses = await Promise.all([setups[0].ingest([track, bug()]), setups[1].ingest([track, { ...bug(), context: { rival: true } }])]);
    expect(responses.map((response) => response.status)).toEqual([503, 503]);
    expect(rows.size).toBe(0);
    expect((await setups[0].ingest(track)).status).toBe(201);
    expect([...rows.values()]).toMatchObject([track]);
  });

  it("answers 503 when the write fails for another reason", async () => {
    const storage = createMemoryStorage();
    const setup = await setupWithoutDelivery(storage);
    vi.spyOn(storage, "write").mockRejectedValueOnce(new Error("disk full"));
    expect((await setup.ingest(bug())).status).toBe(503);
    expect((await setup.ingest(bug())).status).toBe(202);
    expect(await setup.events()).toHaveLength(1);
  });
});

describe("with delivery", () => {
  it("stores, deduplicates and links an envelope nested 20000 levels deep", async () => {
    const setup = await setupDelivery();
    const depth = 20_000;
    const deep = JSON.stringify({ ...bug(), context: { value: "deep" } }).replace('"deep"', "[".repeat(depth) + '"leaf"' + "]".repeat(depth));
    expect((await setup.ingest(deep)).status).toBe(202);
    expect((await setup.ingest(deep)).status).toBe(202);
    expect((await setup.ingest(deep.replace('"leaf"', '"other"'))).status).toBe(409);
    expect(await setup.issues()).toHaveLength(1);
    const [envelope] = await setup.envelopes();
    let leaf: unknown = envelope.context.value;
    for (let index = 0; index < depth; index += 1) leaf = (leaf as unknown[])[0];
    expect(leaf).toBe("leaf");
    await setup.bugReports.processBugIssues();
    expect(await setup.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "linked" });
  });

  it.each(["postgres", "mysql"] as const)("publishes a schema whose %s migration can hold and index every value", async (dialect) => {
    const sql = (await deliveryMigration(dialect)).join("\n");
    for (const column of ["receivedAt", "leaseExpiresAt", "createdAt", "updatedAt"]) expect(sql).toMatch(new RegExp(`\\b${column}["\`]? BIGINT`));
    if (dialect === "mysql") for (const column of ["id", "namespace", "state"]) expect(sql).toMatch(new RegExp(`\\b${column}["\`]? VARCHAR`));
  });

  it.each([
    { size: 65_535, charset: "utf8mb4" },
    { size: 65_536, charset: "utf8mb4" },
    { size: 40 * 1024, charset: "utf16" },
    { size: 65_536, charset: "utf32" },
    { size: 65_536, charset: "ascii" },
  ])("preserves a $size-byte report and its verified link under MySQL $charset TEXT limits", async ({ size, charset }) => {
    const native = new Database(":memory:");
    const db = new Kysely<any>({ dialect: new SqliteDialect({ database: native }) });
    cleanup(() => db.destroy());
    // Count the bytes after MySQL converts to the column character set.
    native.function("mysql_text_bytes", (value: string | null) => {
      if (value === null) return null;
      if (charset === "utf16") return Buffer.byteLength(value, "utf16le");
      if (charset === "utf32") return [...value].length * 4;
      if (charset === "ascii" && /[^\u0000-\u007f]/u.test(value)) return 65_536;
      return Buffer.byteLength(value);
    });
    const statements = await deliveryMigration("mysql");
    native.exec(statements.join("\n").replace(/^([ \t]+)(`?\w+`?) TEXT([^,\n]*)/gm, "$1$2 TEXT$3 CHECK (mysql_text_bytes($2) <= 65535)"));
    const database = kyselyAdapter({ db, dialect: "sqlite", schema: { [BUG_REPORTS_TABLE]: BUG_REPORTS_TABLE, [BUG_ISSUES_TABLE]: BUG_ISSUES_TABLE } });
    const integration = { target: "github", project: "acme/bugs", ...linkedIssue };
    const app = charset === "ascii" ? "web🎉" : ref.app;
    const reportId = charset === "ascii" ? "report-é" : ref.reportId;
    const setup = await setupDelivery({ database, routes: [githubRoute(githubClient().request, "acme/bugs", app)] });
    const report = { integration: { target: "github" }, ...bug(reportId, app), context: { text: "" } };
    const remaining = size - Buffer.byteLength(JSON.stringify(report));
    // For UTF-8, keep the four-byte character across the old TEXT split after linking.
    const linkGrowth = Buffer.byteLength(JSON.stringify(integration)) - Buffer.byteLength(JSON.stringify(report.integration));
    const suffixBytes = charset === "utf8mb4" ? linkGrowth + size - 65_535 : 4;
    const prefixBytes = charset === "utf16" || charset === "utf32" ? 0 : remaining - suffixBytes;
    const prefix = "é".repeat(Math.floor(prefixBytes / 2)) + "x".repeat(prefixBytes % 2);
    report.context.text = prefix + "🎉" + "x".repeat(remaining - prefixBytes - 4);
    expect(Buffer.byteLength(JSON.stringify(report))).toBe(size);
    expect((await setup.ingest(report)).status).toBe(202);
    expect(await setup.envelopes()).toEqual([report]);
    expect(await setup.bugReports.processBugIssues()).toEqual({ processed: 1 });
    expect(await setup.bugReports.getBugIssueStatus({ app, reportId })).toMatchObject({ app, reportId, state: "linked", ...linkedIssue });
    expect(await setup.envelopes()).toEqual([{ ...report, integration }]);
  });

  it("works with a driver that returns 64-bit integers as text", async () => {
    const database = memoryAdapter();
    const times = ["leaseExpiresAt", "createdAt", "updatedAt", "receivedAt"];
    const asText = (row: any) => row && Object.fromEntries(Object.entries(row).map(([key, value]) => [key, times.includes(key) ? String(value) : value]));
    const reads = (adapter: any) => ({
      create: async (params: any) => asText(await adapter.create(params)),
      findOne: async (params: any) => asText(await adapter.findOne(params)),
      findMany: async (params: any) => (await adapter.findMany(params)).map(asText),
    });
    const driver = {
      ...database,
      capabilities: database.capabilities,
      ...reads(database),
      transaction: (callback: any) => database.transaction((tx) => callback({ ...tx, ...reads(tx) })),
    } as typeof database;
    const setup = await setupDelivery({ database: driver });
    expect((await setup.ingest(bug())).status).toBe(202);
    await setup.bugReports.processBugIssues();
    expect(await setup.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "linked", ...linkedIssue });
  });

  it("keeps a report another request stored while a refused request was open", async () => {
    const database = memoryAdapter();
    const { opened, release } = gate();
    const started = gate();
    const other = await setupDelivery({ database });
    // Let the competing writer commit after preflight and before the held request opens its transaction.
    const held = {
      ...database,
      async transaction(callback) {
        started.release();
        await opened;
        return database.transaction(callback);
      },
    } as typeof database;
    const setup = await setupDelivery({ database: held });
    cleanup(release);
    const refused = setup.ingest([bug("refused"), { ...bug(), context: {} }]);
    await started.opened;
    const accepted = await other.ingest([bug("accepted"), bug()]);
    release();
    expect([(await refused).status, accepted.status]).toEqual([409, 202]);
    expect((await other.envelopes()).map((envelope) => envelope.id).sort()).toEqual(["accepted", "report-1"]);
    expect(await other.issues()).toHaveLength(2);
  });

  it("creates one issue per report and serves its verified link to the browser client", async () => {
    const setup = await setupDelivery();
    const client = await browser(setup);
    expect(await client.readBugIssueStatus(ref)).toBeNull();
    await client.capture(bug());
    expect(await client.readBugIssueStatus(ref)).toEqual({ ...ref, target: "github", state: "pending", issueId: null, issueUrl: null });
    expect(await setup.bugReports.processBugIssues()).toEqual({ processed: 1 });
    await client.capture(bug());
    expect(await setup.bugReports.processBugIssues()).toEqual({ processed: 0 });
    expect(setup.client.request).toHaveBeenCalledTimes(1);
    expect(await client.readBugIssueStatus(ref)).toEqual({ ...ref, target: "github", state: "linked", ...linkedIssue });
    expect(await queryReports(setup)).toEqual([]);
    await client.close();
  });

  it("moves an unknown outcome to reconciliation without a second create", async () => {
    const request = vi.fn(async () => {
      throw new Error("connection lost after the remote commit");
    });
    const setup = await setupDelivery({ routes: [githubRoute(request)] });
    await setup.ingest(bug());
    await setup.bugReports.processBugIssues();
    await setup.ingest(bug());
    await setup.bugReports.processBugIssues();
    expect(request).toHaveBeenCalledTimes(1);
    expect(await (await setup.status(ref)).json()).toMatchObject({ state: "reconciliation", issueId: null });
  });

  it("publishes the tables it needs", () => {
    expect(getSchema()).toMatchObject({ version: 1, schemas: [{ modelName: "watchfn_bug_reports" }, { modelName: "watchfn_bug_issues" }] });
  });
});

describe.each([
  ["without delivery", setupWithoutDelivery],
  ["with delivery", setupDelivery],
] as const)("the ingest request %s", (_name, create) => {
  const reports = async (setup: Setup) => ("envelopes" in setup ? (setup as Awaited<ReturnType<typeof setupDelivery>>).envelopes() : (await queryReports(setup)).map((event: { data: unknown }) => event.data));

  it("keeps both the report and the other events of a mixed batch", async () => {
    const setup = await create();
    const response = await setup.ingest([track, bug()]);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: 2 });
    expect(await reports(setup)).toEqual([bug()]);
    expect((await setup.events()).filter((event) => event.type !== "bug_report")).toMatchObject([track]);
  });

  it("stores a mixed batch as it was sent when the caller changes its object while the reports are stored", async () => {
    const send = async (change: boolean) => {
      const setup = await create();
      const event = { type: "checkout", timestamp: new Date("2026-10-20T01:00:00Z"), attributes: { step: "pay" }, data: { items: [1] } };
      const answer = setup.bugReports.ingest(setup.watch, [event, bug()]);
      if (change) {
        event.type = "not a valid type";
        event.timestamp.setTime(0);
        event.attributes.step = "changed";
        event.data.items.push(2);
      }
      const answered = await answer;
      return { answered, reports: await reports(setup), events: (await setup.events()).map((item) => ({ ...item, id: "", receivedAt: "" })) };
    };
    const unchanged = await send(false);
    expect(unchanged.answered).toEqual({ ok: true, accepted: 2 });
    expect(await send(true)).toEqual(unchanged);
  });

  it("answers a request without a report as before", async () => {
    const setup = await create();
    expect((await setup.ingest(track)).status).toBe(201);
    expect((await setup.ingest([track])).status).toBe(201);
    expect((await setup.ingest([])).status).toBe(400);
  });

  it.each([
    ["an invalid report", 400, [track, bug("good"), { ...bug("bad"), sessionId: " " }]],
    ["an invalid other event", 400, [bug("good"), { name: "no type" }]],
    ["conflicting content", 409, [track, bug("good"), { ...bug(), context: { changed: true } }]],
    ["a report above 64 KiB", 413, [track, bug("good"), { ...bug("huge"), context: { text: "é".repeat(33_000) } }]],
    ["more than 100 events", 400, [...Array(100).fill(track), bug("good")]],
    ["a body above 1 MiB", 413, [track, { ...bug("huge"), context: { text: "x".repeat(1024 * 1024) } }]],
  ])("stores nothing of a request refused for %s", async (_reason, status, body) => {
    const setup = await create();
    await setup.ingest(bug());
    const before = [await reports(setup), await setup.events()];
    expect((await setup.ingest(body)).status).toBe(status);
    expect([await reports(setup), await setup.events()]).toEqual(before);
  });

  it("answers 401 and stores nothing when authorize denies or throws", async () => {
    const setup = await create();
    const throwing = createWatchRouter(setup.watch, {
      bugReports: setup.bugReports,
      authorize: () => {
        throw new Error("auth backend down");
      },
    });
    for (const path of ["/ingest", "/issues/status"]) {
      const body = path === "/ingest" ? bug() : ref;
      expect((await setup.handle(post(path, body, { authorization: "Bearer wrong" }))).status).toBe(401);
      expect((await throwing.handle(post(path, body))).status).toBe(401);
    }
    expect([await reports(setup), await setup.events()]).toEqual([[], []]);
  });

  it("answers 503 while the runtime is stopped", async () => {
    const setup = await create();
    await setup.watch.stop();
    expect((await setup.ingest(bug())).status).toBe(503);
    await setup.watch.start();
    expect(await reports(setup)).toEqual([]);
  });
});

it("leaves the router as it was without the option", async () => {
  const watch = createWatch({ storage: createMemoryStorage() });
  await watch.start();
  const router = createWatchRouter(watch, { authorize: () => true });
  expect((await router.handle(post("/ingest", { type: "bug_report", attributes: { any: true } }))).status).toBe(201);
  expect((await router.handle(post("/issues/status", ref))).status).toBe(404);
  expect(() => createWatchRouter(watch, { authorize: () => true, bugReports: {} as never })).toThrow(/createBugReports/);
  await watch.stop();
});

describe("an @ name in a report", () => {
  const body = (report: Partial<BugReport["report"]>, target: "github" | "linear" = "github") =>
    issueBody(target, { ...bug(), report: { ...bug().report, severity: "high", ...report } }, "own");

  it("appears as code in the GitHub issue body that is sent", async () => {
    const setup = await setupDelivery();
    await setup.ingest({ ...bug(), report: { title: "Hi", severity: "low", description: "Ask @octocat" } });
    await setup.bugReports.processBugIssues();
    const sent = JSON.parse(setup.client.request.mock.calls[0][1]!.body as string).body;
    expect(sent).toMatch(/^```\nAsk @octocat\n\nSeverity: low\n```\n\n<!-- watchfn-bug:\w+ -->$/);
  });

  it.each([
    { description: "@octocat" },
    { description: "&#64;octocat" },
    { description: "&#x00040;octocat" },
    { description: "&commat;octocat" },
    { description: "```", steps: ["@octocat"] },
    { description: "`````\n@octocat\n`````" },
    { description: "<!-- open", tags: ["@octocat"] },
  ])("cannot leave the code block: %j", (report) => {
    const lines = body(report).split("\n");
    const fence = lines[0];
    expect(fence).toMatch(/^`{3,}$/);
    // CommonMark closes the block at the first line of at least as many backticks: only our own.
    const closing = lines.findIndex((line, index) => index > 0 && line.trim().startsWith(fence));
    expect(lines.slice(closing)).toEqual([fence, "", "<!-- watchfn-bug:own -->"]);
  });

  it("changes neither other text nor a Linear issue", () => {
    expect(body({ description: "**Bold** &amp; plain" })).toMatch(/^\*\*Bold\*\* &amp; plain\n\nSteps:/);
    expect(body({ description: "@octocat" }, "linear")).toMatch(/^@octocat\n\nSteps:/);
  });
});

it("refuses delivery calls when delivery is not configured", async () => {
  const bugReports = createBugReports();
  await expect(bugReports.processBugIssues()).rejects.toThrow("not configured");
  await expect(bugReports.reconcileBugIssue(ref, "7")).rejects.toThrow("not configured");
  await expect(bugReports.getBugIssueStatus(ref)).rejects.toThrow("not configured");
});
