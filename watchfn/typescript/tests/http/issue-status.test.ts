import { afterEach, expect, it } from "vitest";
import { BUG_ISSUES_TABLE } from "../../src/bug-reports";
import { bug, linkedIssue, post, ref, runCleanups, setupDelivery, setupWithoutDelivery } from "../bug-report-helpers";

afterEach(runCleanups);

it("authenticates before reading a bounded strict body", async () => {
  const setup = await setupDelivery();
  const request = post("/issues/status", ref, { authorization: "Bearer wrong" });
  expect((await setup.handle(request)).status).toBe(401);
  expect(request.bodyUsed).toBe(false);
  for (const value of [null, [], {}, { ...ref, action: "reconcile" }, { ...ref, reportId: " " }]) expect((await setup.status(value)).status).toBe(400);
  expect((await setup.status({ ...ref, reportId: "x".repeat(4096) })).status).toBe(413);
});

it("returns absent, pending and verified linked state without exposing private delivery fields", async () => {
  const setup = await setupDelivery();
  expect((await setup.status(ref)).status).toBe(404);
  await setup.ingest(bug());
  const pending = await setup.status(ref);
  expect(pending.headers.get("cache-control")).toBe("no-store");
  expect(await pending.json()).toEqual({ ...ref, target: "github", state: "pending", issueId: null, issueUrl: null });
  await setup.bugReports.processBugIssues();
  expect(await (await setup.status(ref)).json()).toEqual({ ...ref, target: "github", state: "linked", ...linkedIssue });
  expect((await setup.status({ ...ref, app: "other" })).status).toBe(404);
});

it("reports missing delivery as unavailable, never as successful delivery", async () => {
  const setup = await setupWithoutDelivery();
  await setup.ingest(bug());
  expect((await setup.status(ref)).status).toBe(503);
});

it.each([
  { state: "linked", target: "linear", issueId: "", issueUrl: "https://linear.app/acme/issue/private-7" },
  { state: "linked", issueId: "7", issueUrl: "javascript:alert('private')" },
  { state: "linked", issueId: "7", issueUrl: "https://github.com/acme/private/issues/7" },
  { state: "pending", issueId: "private-7" },
  { state: "private-state" },
])("fails closed for a corrupt stored link: %j", async (data) => {
  const setup = await setupDelivery();
  await setup.ingest(bug());
  await setup.database.updateMany({ model: BUG_ISSUES_TABLE, where: [], data });
  const response = await setup.status(ref);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("private");
});
