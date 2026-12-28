import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserClient } from "../../../agents/browser/src/index";
import { createMemoryStorage } from "../../src/index";
import { instrument } from "../../test/helpers";
import { AUTH, bug, cleanup, gate, runCleanups, serveWatch, setupWithoutDelivery, track } from "../bug-report-helpers";

afterEach(runCleanups);

const report = () => ({
  ...bug("bug-one"),
  attachments: [{ id: "attachment", url: "https://example.test/image" }],
  user: { id: "user-one" },
  integration: { issueId: "issue-one" },
  replayId: "replay-one",
});
const data = async (setup: Awaited<ReturnType<typeof setupWithoutDelivery>>) => (await setup.events()).map((event) => event.data);

describe("canonical bug report ingestion", () => {
  it("retains short timestamp forms and literal metadata", async () => {
    const setup = await setupWithoutDelivery();
    const events = ["2026-10-25T12:00Z", "2026-10-25T12:00:00+0530"].map((timestamp, index) => ({
      ...report(),
      id: `bug-${index}`,
      timestamp,
      context: { "literal.key": { retained: true } },
      report: { ...report().report, title: "  Original title  " },
    }));
    expect((await setup.ingest(events)).status).toBe(202);
    const stored = (await setup.watch.query({ type: "bug_report" })).events;
    expect(stored.map((event) => event.timestamp)).toEqual(["2026-10-25T12:00:00.000Z", "2026-10-25T06:30:00.000Z"]);
    expect(stored.map((event) => event.data)).toEqual(events);
  });

  it("stores a valid report whose clock is outside the runtime's range under its arrival time", async () => {
    const setup = await setupWithoutDelivery();
    const event = { ...report(), timestamp: "1960-01-01T00:00:00Z" };
    expect((await setup.ingest(event)).status).toBe(202);
    expect(await data(setup)).toEqual([event]);
  });

  it("keeps the client's report through authentication and storage failures until it is stored", async () => {
    const memory = createMemoryStorage();
    const { storage, calls, control } = instrument(memory);
    const setup = await setupWithoutDelivery({ ...storage, rejectsDuplicateIds: memory.rejectsDuplicateIds });
    let key = "Bearer wrong";
    const client = new BrowserClient({ endpoint: `${await serveWatch(setup)}/ingest`, projectId: "project", headers: () => ({ authorization: key }), autoTrack: false, retries: 0 });
    await expect(client.capture(report())).rejects.toMatchObject({ status: 401 });
    key = AUTH.authorization;
    control.failWrites = new Error("private database error");
    await expect(client.flush()).rejects.toMatchObject({ status: 503 });
    expect(client.pendingCount).toBe(1);
    expect(await data(setup)).toEqual([]);
    control.failWrites = undefined;
    const { opened, release } = gate();
    cleanup(release);
    control.gate = opened;
    const writesBeforeFlush = calls.write;
    const done = vi.fn();
    const pending = client.flush().then(done);
    await vi.waitFor(() => expect(calls.write).toBe(writesBeforeFlush + 1));
    expect(done).not.toHaveBeenCalled();
    release();
    await pending;
    expect(await data(setup)).toEqual([report()]);
    await client.close();
  });

  it.each([
    { id: "" },
    { timestamp: "not-a-date" },
    { timestamp: "2026-02-30T00:00:00Z" },
    { timestamp: "2026-02-20T00:00:00+99:00" },
    { timestamp: 123 },
    { app: {} },
    { sessionId: " " },
    { report: { title: "Title", severity: "unknown" } },
    { report: { severity: "high" } },
    { report: { title: "Title", severity: "high", steps: "click" } },
    { context: [] },
    { context: null },
  ])("validates a report before any persistence: %j", async (patch) => {
    const setup = await setupWithoutDelivery();
    const response = await setup.ingest([track, { ...report(), ...patch }]);
    expect(response.status).toBe(400);
    expect((await response.json()).error.issues[0]).toMatch(/^events\.?\[?1/);
    expect(await setup.events()).toEqual([]);
  });
});
