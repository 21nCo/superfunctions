import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserClient } from "../../agents/browser/src/index";
import { createBugReports, getSchema } from "../src/bug-reports";
import { createWatchRouter } from "../src/http";
import { createMemoryStorage, createWatch } from "../src/index";
import type { BugReport } from "../src/core/bug-report";
import { issueBody } from "../src/integrations/botfn/provider";
import { AUTH, bug, linkedIssue, post, ref, runCleanups, serveWatch, setupDelivery, setupWithoutDelivery, track, type Setup } from "./bug-report-helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await runCleanups();
});

const browser = async (setup: Setup) =>
  new BrowserClient({ endpoint: `${await serveWatch(setup)}/ingest`, projectId: "ignored", headers: AUTH, autoTrack: false, sampleRate: 0, retries: 0 });
const queryReports = async (setup: Setup) => (await (await setup.handle(post("/query", { type: "bug_report" }))).json()).events;

describe("without delivery", () => {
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
});

describe("with delivery", () => {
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
    const setup = await setupDelivery({ routes: [{ app: "web", target: "github", project: "acme/bugs", client: { request } }] });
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
    ["a report nested too deeply", 400, JSON.stringify([track, { ...bug("deep"), context: { value: "deep" } }]).replace('"deep"}', `${"[".repeat(20_000)}${"]".repeat(20_000)}}`)],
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
