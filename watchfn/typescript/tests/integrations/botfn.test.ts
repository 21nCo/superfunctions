import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { BUG_ISSUES_TABLE, BUG_REPORTS_TABLE, BugIssueValidationError, createBugReports, type BotFnIssueRoute } from "../../src/bug-reports";
import { createBotFnIssue, issueBody, verifyBotFnIssue } from "../../src/integrations/botfn/provider";
import { bug, cleanup, gate, githubRoute, linkedIssue, ref, runCleanups, setupDelivery, stored, track } from "../bug-report-helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await runCleanups();
});

const github = (request: any, project = "acme/bugs"): BotFnIssueRoute[] => [githubRoute(request, project)];
const signal = () => new AbortController().signal;
const ids = async (rows: Promise<Array<{ id?: string; reportId?: string }>>, key: "id" | "reportId" = "id") => (await rows).map((row) => row[key]).sort();

/** A provider that holds its create until released. */
function heldGitHub() {
  const { opened, release } = gate();
  const request = vi.fn(async (_path: string, options?: RequestInit) => {
    await opened;
    return { number: 7, html_url: linkedIssue.issueUrl, body: JSON.parse(options!.body as string).body };
  });
  return { request, release };
}

/** A provider that commits the issue and then loses the response to the create. */
function lossyGitHub(url: string) {
  let body = "";
  return vi.fn(async (_path: string, options?: RequestInit): Promise<any> => {
    if (options?.method !== "POST") return { number: 9, html_url: url, body };
    body = JSON.parse(options.body as string).body;
    throw new Error("connection lost after remote commit");
  });
}

describe("bug issue outbox", () => {
  it("requires a transactional adapter and valid routes", () => {
    const valid = { database: memoryAdapter(), namespace: "tenant-1", routes: github(vi.fn()) };
    expect(() => createBugReports({ delivery: valid })).not.toThrow();
    for (const change of [
      { database: { ...memoryAdapter(), capabilities: { transactions: { supported: false } } } },
      { database: undefined },
      { namespace: " " },
      { routes: [] },
      { routes: [...valid.routes, ...valid.routes] },
      { routes: github(vi.fn(), "not-a-repository") },
      { routes: [{ ...valid.routes[0], target: "discord" }] },
      { timeoutMs: 1 },
      { leaseMs: 10_000 },
    ]) {
      expect(() => createBugReports({ delivery: { ...valid, ...change } as any })).toThrow(TypeError);
    }
  });

  it("checks every route before writing and rejects client-supplied linkage", async () => {
    const setup = await setupDelivery();
    for (const patch of [
      { integration: { target: "github", project: "attacker/repo" } },
      { integration: linkedIssue },
      { integration: { target: "discord" } },
      { app: { name: "unrouted" } },
      { report: { title: "x".repeat(256), severity: "high" } },
    ]) {
      expect((await setup.ingest([track, bug("valid"), { ...bug(), ...patch }])).status).toBe(400);
    }
    expect([await setup.envelopes(), await setup.events()]).toEqual([[], []]);
  });

  it("refuses an oversized rendered GitHub body before storing any member of the batch", async () => {
    const setup = await setupDelivery();
    const report = bug();
    report.report.description = `@someone ${"`".repeat(23_000)}`;
    expect((await setup.ingest([track, bug("valid"), report])).status).toBe(400);
    expect([await setup.envelopes(), await setup.events()]).toEqual([[], []]);
  });

  it("deduplicates reports, stores the provider's link and never forwards context or saves credentials", async () => {
    const setup = await setupDelivery();
    const report = { ...bug(), user: { name: "Test Reporter" }, sessionId: "test-checkout-session" };
    expect((await setup.ingest(report)).status).toBe(202);
    expect((await setup.ingest(report)).status).toBe(202);
    expect(await setup.envelopes()).toHaveLength(1);
    expect(await setup.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "pending", attempts: 0 });
    await setup.bugReports.processBugIssues();
    expect(setup.client.request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(setup.client.request.mock.calls)).not.toContain("not for provider");
    const [, request] = setup.client.request.mock.calls[0];
    const { title, body } = JSON.parse(request!.body as string);
    expect(title).toBe("Broken checkout");
    expect(body.replace(/\n\n<!-- watchfn-bug:[^>]+ -->$/, "")).toBe(
      ["Details", "Steps:", "1. Open", "2. Pay", "Severity: high", "Tags: checkout"].join("\n\n"),
    );
    expect(await setup.envelopes()).toEqual([{ ...report, integration: { target: "github", project: "acme/bugs", ...linkedIssue } }]);
    expect((await setup.ingest(report)).status).toBe(202);
    expect((await setup.ingest({ ...report, context: { changed: true } })).status).toBe(409);
    const rows = JSON.stringify(await setup.issues(), (_key, value) => (typeof value === "bigint" ? value.toString() : value));
    expect(rows).not.toMatch(/test-ingest-key|client/);
  });

  it("rolls back the envelope when the outbox write fails", async () => {
    const database = memoryAdapter();
    const transaction = database.transaction.bind(database);
    vi.spyOn(database, "transaction").mockImplementation(((callback: any) =>
      transaction(async (tx) =>
        callback({
          ...tx,
          create: async (params: any) => {
            if (params.model === BUG_ISSUES_TABLE) throw new Error("private SQL detail");
            return tx.create(params);
          },
        }),
      )) as typeof database.transaction);
    const setup = await setupDelivery({ database });
    const response = await setup.ingest([track, bug()]);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private");
    expect([await setup.envelopes(), await setup.issues(), await setup.events()]).toEqual([[], [], []]);
  });

  it("stores nothing from a batch it refuses with 409, so the client can resend the rest once", async () => {
    const setup = await setupDelivery();
    await setup.ingest(bug());
    for (const batch of [
      [track, bug("earlier"), { ...bug(), context: {} }, bug("later")],
      [track, bug("twin"), { ...bug("twin"), context: {} }],
    ]) {
      expect((await setup.ingest(batch)).status).toBe(409);
      expect([await ids(setup.envelopes()), await setup.events()]).toEqual([["report-1"], []]);
    }
    expect((await setup.ingest([track, bug("earlier"), bug("later")])).status).toBe(202);
    expect(await ids(setup.envelopes())).toEqual(["earlier", "later", "report-1"]);
    expect(await setup.events()).toHaveLength(1);
  });

  it("stores a report once when the other events fail and the request is resent", async () => {
    const setup = await setupDelivery();
    vi.spyOn(setup.watch, "ingestBatch").mockResolvedValueOnce({ ok: false, error: { code: "storage_failed", message: "disk full" } });
    expect((await setup.ingest([track, bug()])).status).toBe(503);
    expect((await setup.ingest([track, bug()])).status).toBe(202);
    expect([(await setup.envelopes()).length, (await setup.events()).length]).toEqual([1, 1]);
  });

  it.each([
    { name: "an identical resend", body: bug(), status: 202, checks: 0 },
    { name: "a changed resend", body: { ...bug(), context: {} }, status: 409, checks: 0 },
    { name: "an identical resend with a new report", body: [track, bug(), bug("new")], status: 503, checks: 1 },
    { name: "a new report with a changed resend", body: [track, bug("new"), { ...bug(), context: {} }], status: 409, checks: 0 },
  ])("handles $name when GitHub is unreachable", async ({ body, status, checks }) => {
    const initial = await setupDelivery();
    expect((await initial.ingest(bug())).status).toBe(202);
    const request = vi.fn(async () => { throw new Error("GitHub unreachable"); });
    const intake = await setupDelivery({
      database: initial.database,
      routes: [{ ...githubRoute(initial.client.request), client: { request } }],
    });
    expect((await intake.ingest(body)).status).toBe(status);
    expect(request).toHaveBeenCalledTimes(checks);
    expect(await intake.envelopes()).toEqual([bug()]);
    expect(await ids(intake.issues(), "reportId")).toEqual(["report-1"]);
    expect(await intake.events()).toEqual([]);
  });

  it("keeps stored report identity after its route is replaced", async () => {
    const initial = await setupDelivery();
    const report = { ...bug(), integration: { target: "github", project: "acme/bugs" } };
    expect((await initial.ingest(report)).status).toBe(202);
    const intake = await setupDelivery({
      database: initial.database,
      routes: github(initial.client.request, "acme/new-bugs"),
    });
    const rows = await initial.issues();

    expect.soft((await intake.ingest(report)).status).toBe(202);
    expect.soft((await intake.ingest({ ...report, context: {} })).status).toBe(409);
    const newReport = { ...report, id: "new-report" };
    expect((await intake.ingest([track, report, bug("routed-report"), newReport])).status).toBe(400);
    expect(await intake.issues()).toEqual(rows);
    expect(await intake.envelopes()).toEqual([report]);
    expect(await intake.events()).toEqual([]);
  });

  it.each([
    ["a conflicting write", { rival: true }, 409, ["b"], true],
    ["an identical write", undefined, 202, ["a", "b"], true],
    ["a conflict committed before the transaction", { rival: true }, 409, ["b"], false],
  ])("settles a race with %s from another writer", async (_kind, context, status, expected, losesWrite) => {
    const database = memoryAdapter();
    const setup = await setupDelivery({ database });
    const rival = await setupDelivery({ database });
    const transaction = database.transaction.bind(database);
    let raced = false;
    vi.spyOn(database, "transaction").mockImplementation((async (callback: any) => {
      if (raced) return transaction(callback);
      raced = true;
      // Another writer commits "b" after this batch's preflight.
      await rival.ingest({ ...bug("b"), ...(context ? { context } : {}) });
      if (losesWrite) throw new Error("unique constraint");
      return transaction(callback);
    }) as typeof database.transaction);
    expect((await setup.ingest([track, bug("a"), bug("b")])).status).toBe(status);
    expect(await ids(setup.envelopes())).toEqual(expected);
    expect(await ids(setup.issues(), "reportId")).toEqual(expected);
    expect(await setup.events()).toHaveLength(status === 202 ? 1 : 0);
  });

  it("returns 409 when a different report wins during the retry", async () => {
    const database = memoryAdapter();
    const rival = await setupDelivery({ database });
    const winners = [bug("a"), { ...bug("b"), context: { rival: true } }];
    const setup = await setupDelivery({ database: {
      ...database,
      async transaction() {
        await rival.ingest(winners.shift());
        throw new Error("unique constraint");
      },
    } });
    expect((await setup.ingest([track, bug("a"), bug("b"), bug("c")])).status).toBe(409);
    expect(await ids(rival.envelopes())).toEqual(["a", "b"]);
    expect(await setup.events()).toEqual([]);
  });

  it("claims a report once across workers and keeps namespaces independent", async () => {
    const database = memoryAdapter();
    const { request, release } = heldGitHub();
    const first = await setupDelivery({ database, routes: github(request) });
    const second = await setupDelivery({ database, routes: github(request) });
    cleanup(release);
    await first.ingest(bug());
    const processing = first.bugReports.processBugIssues();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(await second.bugReports.processBugIssues()).toEqual({ processed: 0 });
    release();
    await processing;
    const other = await setupDelivery({ database, namespace: "tenant-2" });
    expect(await other.bugReports.getBugIssueStatus(ref)).toBeNull();
    await other.ingest(bug());
    expect(await other.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "pending" });
  });

  it("leaves a pending report untouched for a worker that has its route", async () => {
    const routed = await setupDelivery();
    const unrouted = await setupDelivery({
      database: routed.database,
      routes: github(routed.client.request, "acme/new-bugs"),
    });
    expect((await routed.ingest(bug())).status).toBe(202);
    const rows = await routed.issues();
    expect(rows).toMatchObject([{ state: "pending", revision: 0, attempts: 0 }]);

    expect.soft(await unrouted.bugReports.processBugIssues()).toEqual({ processed: 0 });
    expect.soft(await routed.issues()).toEqual(rows);
    expect.soft(await routed.bugReports.processBugIssues()).toEqual({ processed: 1 });
    expect(routed.client.request).toHaveBeenCalledTimes(1);
    expect(await routed.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "linked", ...linkedIssue });
  });

  it("parks unknown outcomes and verifies marker, repository and URL before reconciliation", async () => {
    const request = lossyGitHub("https://github.com/acme/bugs/issues/9");
    const { bugReports, ingest } = await setupDelivery({ routes: github(request) });
    await ingest(bug());
    await bugReports.processBugIssues();
    await bugReports.processBugIssues();
    expect(request).toHaveBeenCalledTimes(1);
    expect(await bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "reconciliation", failure: "provider_outcome_unknown" });
    request.mockResolvedValueOnce({ number: 9, body: "", html_url: "https://github.com/acme/bugs/issues/9" });
    await expect(bugReports.reconcileBugIssue(ref, "9")).rejects.toThrow("Invalid issue receipt");
    await expect(bugReports.reconcileBugIssue({ ...ref, app: "" }, "9")).rejects.toThrow(BugIssueValidationError);
    expect(await bugReports.reconcileBugIssue(ref, "9")).toBe(true);
    expect(await bugReports.reconcileBugIssue(ref, "9")).toBe(false);
    expect(await bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "linked", issueId: "9" });
  });

  it("treats GitHub owner and repository casing as the same destination", async () => {
    const created = await setupDelivery({ routes: github((await setupDelivery()).client.request, "Acme/Bugs") });
    await created.ingest(bug());
    await created.bugReports.processBugIssues();
    expect(await (await created.status(ref)).json()).toMatchObject({ state: "linked", ...linkedIssue });

    const parked = await setupDelivery({ routes: github(lossyGitHub("https://github.com/ACME/BUGS/issues/9")) });
    await parked.ingest(bug());
    await parked.bugReports.processBugIssues();
    expect(await parked.bugReports.reconcileBugIssue(ref, "9")).toBe(true);
    expect(await (await parked.status(ref)).json()).toMatchObject({ state: "linked", issueUrl: "https://github.com/ACME/BUGS/issues/9" });
  });

  it("parks expired claims without creating an issue", async () => {
    const setup = await setupDelivery();
    await setup.ingest(bug());
    await setup.database.updateMany({ model: BUG_ISSUES_TABLE, where: [], data: { state: "processing", leaseExpiresAt: 1, leaseToken: "old", revision: 3 } });
    await setup.bugReports.processBugIssues();
    expect(setup.client.request).not.toHaveBeenCalled();
    expect(await setup.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "reconciliation", failure: "lease_expired" });
  });

  it("skips a corrupt envelope and processes the next row on the page", async () => {
    const setup = await setupDelivery();
    await setup.ingest([bug(), bug("next")]);
    const [first] = await setup.database.findMany<{ id: string; eventId: string }>({
      model: BUG_ISSUES_TABLE, where: [], orderBy: [{ field: "id", direction: "asc" }],
    });
    await setup.database.updateMany({
      model: BUG_REPORTS_TABLE, where: [{ field: "id", operator: "eq", value: first.eventId }], data: { payload: "broken" },
    });
    expect(await setup.bugReports.processBugIssues()).toEqual({ processed: 2 });
    expect((await setup.issues()).find((issue) => issue.id === first.id)).toMatchObject({ state: "reconciliation", failure: "event_unavailable" });
    expect(setup.client.request).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch a create when another worker parks the claim during the envelope read", async () => {
    const worker = await setupDelivery();
    const entered = gate();
    const resume = gate();
    const database = { ...worker.database, findOne: (async (params: Parameters<typeof worker.database.findOne>[0]) => {
      if (params.model === BUG_REPORTS_TABLE) {
        entered.release();
        await resume.opened;
      }
      return worker.database.findOne(params);
    }) as typeof worker.database.findOne };
    const setup = await setupDelivery({ database });
    cleanup(resume.release);
    await setup.ingest(bug());
    const processing = setup.bugReports.processBugIssues();
    await entered.opened;
    await database.updateMany({ model: BUG_ISSUES_TABLE, where: [], data: { leaseExpiresAt: 1 } });
    await worker.bugReports.processBugIssues();
    resume.release();
    await processing;
    expect(setup.client.request).not.toHaveBeenCalled();
    expect(await worker.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "reconciliation", failure: "lease_expired" });
  });

  it("fences a late successful create after another worker expired its lease", async () => {
    const database = memoryAdapter();
    const { request, release } = heldGitHub();
    const first = await setupDelivery({ database, routes: github(request) });
    const second = await setupDelivery({ database, routes: github(request) });
    cleanup(release);
    await first.ingest(bug());
    const pending = first.bugReports.processBugIssues();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await database.updateMany({ model: BUG_ISSUES_TABLE, where: [], data: { leaseExpiresAt: 1 } });
    await second.bugReports.processBugIssues();
    release();
    await pending;
    expect(await first.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "reconciliation", failure: "lease_expired", issueId: null });
    expect(await stored(database).envelopes()).toEqual([bug()]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("waits for work in progress during stop and refuses new work afterwards", async () => {
    const { request, release } = heldGitHub();
    const setup = await setupDelivery({ routes: github(request) });
    cleanup(release);
    await setup.ingest(bug());
    const processing = setup.bugReports.processBugIssues();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const stopped = vi.fn();
    const stop = setup.bugReports.stop().then(stopped);
    await expect(setup.bugReports.processBugIssues()).rejects.toThrow("stopped");
    expect((await setup.ingest(bug("late"))).status).toBe(503);
    expect(stopped).not.toHaveBeenCalled();
    release();
    await Promise.all([processing, stop]);
    expect(await setup.issues()).toMatchObject([{ state: "linked" }]);
    await expect(setup.bugReports.getBugIssueStatus(ref)).rejects.toThrow("stopped");
    expect((await setup.status(ref)).status).toBe(503);
  });

  it("waits for an admitted HTTP status read before stopping delivery", async () => {
    const database = memoryAdapter();
    const setup = await setupDelivery({ database });
    await setup.ingest(bug());
    const entered = gate();
    const resume = gate();
    cleanup(resume.release);
    const read = database.findOne.bind(database);
    vi.spyOn(database, "findOne").mockImplementationOnce(async (params) => {
      entered.release();
      await resume.opened;
      return read(params);
    });
    const status = setup.status(ref);
    await entered.opened;
    const stopped = vi.fn();
    const stopping = setup.bugReports.stop().then(stopped);
    expect((await setup.status(ref)).status).toBe(503);
    expect(stopped).not.toHaveBeenCalled();
    resume.release();
    expect((await status).status).toBe(200);
    await stopping;
  });

  it("bounds a hanging client and never retries it", async () => {
    const request = vi.fn(() => new Promise(() => {}));
    const setup = await setupDelivery({ routes: github(request), timeoutMs: 10, leaseMs: 200 });
    await setup.ingest(bug());
    await setup.bugReports.processBugIssues();
    await setup.bugReports.processBugIssues();
    expect(request).toHaveBeenCalledTimes(1);
    expect(await setup.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "reconciliation" });
  });
});

describe("a repository name in other case", () => {
  it("keeps the persisted key that an older delivery worker claims", async () => {
    const setup = await setupDelivery({ routes: github(vi.fn(), "Acme/Bugs") });
    const key = createHash("sha256").update(JSON.stringify(["tenant-1", "web", "github", "Acme/Bugs"])).digest("hex");
    await setup.ingest(bug());
    expect(await setup.issues()).toMatchObject([{ routeKey: key }]);
  });

  it("still sends a report stored under the earlier spelling, once", async () => {
    const before = await setupDelivery({ routes: github(vi.fn(), "Acme/Bugs") });
    await before.ingest(bug());
    // Rows from an earlier version carry a route key of the exact spelling.
    await before.database.updateMany({ model: BUG_ISSUES_TABLE, where: [], data: { routeKey: "key-of-the-exact-spelling" } });
    const after = await setupDelivery({ database: before.database });
    await after.bugReports.processBugIssues();
    await after.bugReports.processBugIssues();
    expect(after.client.request).toHaveBeenCalledTimes(1);
    expect(await after.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "linked", ...linkedIssue });
  });

  it("matches a report's hint, and two spellings of one route are a duplicate", async () => {
    const setup = await setupDelivery();
    expect((await setup.ingest({ ...bug(), integration: { target: "github", project: "ACME/Bugs" } })).status).toBe(202);
    const delivery = { database: memoryAdapter(), namespace: "tenant-1", routes: [...github(vi.fn()), ...github(vi.fn(), "Acme/Bugs")] };
    expect(() => createBugReports({ delivery })).toThrow("Duplicate BotFn issue route");
  });

  it("distinguishes apps that share a repository when routes use inherited getters", () => {
    class GitHubRoute {
      readonly project = "Acme/Bugs";
      readonly client = { request: vi.fn() };

      constructor(private readonly appName: string) {}

      get app() { return this.appName; }
      get target() { return "github" as const; }
    }
    const delivery = { database: memoryAdapter(), namespace: "tenant-1" };
    const web = new GitHubRoute("web");
    expect(() => createBugReports({ delivery: { ...delivery, routes: [web, new GitHubRoute("mobile")] } })).not.toThrow();
    expect(() => createBugReports({ delivery: { ...delivery, routes: [web, githubRoute(vi.fn())] } }))
      .toThrow("Duplicate BotFn issue route");
  });

  it("keeps Linear team IDs exact", async () => {
    const linear = (project: string): BotFnIssueRoute[] => [{ app: "web", target: "linear", project, client: { request: vi.fn() } }];
    const before = await setupDelivery({ routes: linear("Team-A") });
    await before.ingest(bug());
    const after = await setupDelivery({ database: before.database, routes: linear("team-a") });
    expect(await after.bugReports.processBugIssues()).toEqual({ processed: 0 });
    expect((await after.ingest({ ...bug("hinted"), integration: { target: "linear", project: "Team-A" } })).status).toBe(400);
  });
});

describe("batch intake", () => {
  it("asks the database once for the stored reports of a batch of 100 before its transaction", async () => {
    const database = memoryAdapter();
    const reads: string[] = [];
    let before: string[] | undefined;
    const counted = {
      ...database,
      findOne: (params: any) => (reads.push("findOne"), database.findOne(params)),
      findMany: (params: any) => (reads.push("findMany"), database.findMany(params)),
      transaction: (callback: any) => ((before ??= [...reads]), database.transaction(callback)),
    } as typeof database;
    const setup = await setupDelivery({ database: counted });
    expect((await setup.ingest(Array.from({ length: 100 }, (_, index) => bug(`report-${index}`)))).status).toBe(202);
    expect(before).toEqual(["findMany"]);
    expect(await setup.envelopes()).toHaveLength(100);
  });

  /** Before each of the first writes another writer stores one of `winners`, and that write fails. */
  async function losing(winners: unknown[]) {
    const database = memoryAdapter();
    const rival = await setupDelivery({ database });
    const transaction = vi.fn(async (callback: any) => {
      const winner = winners.shift();
      if (!winner) return database.transaction(callback);
      await rival.ingest(winner);
      throw new Error("unique constraint");
    });
    return { transaction, setup: await setupDelivery({ database: { ...database, transaction: transaction as typeof database.transaction } }) };
  }

  it("stores the rest when others store two of its reports during the first and the second try", async () => {
    const { setup, transaction } = await losing([bug("a"), bug("b")]);
    expect((await setup.ingest([track, bug("a"), bug("b"), bug("c")])).status).toBe(202);
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(await ids(setup.envelopes())).toEqual(["a", "b", "c"]);
    expect(await setup.events()).toHaveLength(1);
  });

  it("stops when a failed try shows no newly stored report", async () => {
    const { setup, transaction } = await losing([bug("a"), bug("a"), bug("a")]);
    expect((await setup.ingest([bug("a"), bug("b")])).status).toBe(503);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(await ids(setup.envelopes())).toEqual(["a"]);
  });
});

describe("provider receipts", () => {
  const marker = "<!-- watchfn-bug:report -->";
  const receipt = { number: 9, html_url: "https://github.com/acme/bugs/issues/9", body: marker };
  const verify = (value: unknown) => verifyBotFnIssue(github(async () => value)[0], "9", "report", signal());

  it("accepts the matching GitHub issue", async () => {
    await expect(verify(receipt)).resolves.toEqual({ issueId: "9", issueUrl: receipt.html_url });
  });

  it.each([
    { body: "wrong marker" },
    { number: 8, html_url: "https://github.com/acme/bugs/issues/8" },
    { pull_request: {} },
    { html_url: "https://github.com/acme/bugs/issues/9?query=1" },
    { html_url: "https://github.com/acme/other/issues/9" },
    { html_url: "https://github.com/acme/bugs/Issues/9" },
    { html_url: "https://github.com/acme/bugs/issues/10" },
    { html_url: "https://github.com/acme/bugs/extra/issues/9" },
    { html_url: "https://gist.github.com/acme/bugs/issues/9" },
  ])("rejects a GitHub issue that does not match: %j", async (patch) => {
    await expect(verify({ ...receipt, ...patch })).rejects.toThrow();
  });

  const issue = { id: "one", identifier: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", description: marker, team: { id: "trusted-team" } };
  const createLinear = (issueCreate: unknown) =>
    createBotFnIssue({ app: "web", target: "linear", project: "trusted-team", client: { request: async () => ({ issueCreate }) as any } }, bug(), "report", signal());

  it("accepts the matching Linear issue", async () => {
    await expect(createLinear({ success: true, issue })).resolves.toEqual({ issueId: "one", issueUrl: issue.url });
  });

  it("rejects a Linear link that exceeds the public URL limit after normalization", async () => {
    const url = `${issue.url}/${"é".repeat(700)}`;
    await expect(createLinear({ success: true, issue: { ...issue, url } })).rejects.toThrow("Invalid issue URL");
  });

  it.each([
    { success: false },
    { success: true, issue: { ...issue, team: { id: "other-team" } } },
    { success: true, issue: { ...issue, url: "https://evil.test/acme/issue/ENG-1" } },
    { success: true, issue: { ...issue, url: `${issue.url}/slug/extra` } },
    { success: true, issue: { ...issue, description: "wrong marker" } },
  ])("does not link an invalid Linear creation response", async (response) => {
    await expect(createLinear(response)).rejects.toThrow();
  });

  it("removes markers forged in report text", () => {
    const forged = { ...bug(), report: { ...bug().report, description: "<!-- watchfn-bug:forged -->" } };
    expect(issueBody("github", forged, "own")).not.toContain("watchfn-bug:forged");
  });
});
