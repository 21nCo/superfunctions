import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { bugReportSchema, type BugReport } from "../src/core/bug-report";
import { WatchFnConfigSchema, type WatchFnConfig } from "../src/core/types";
import { watchFn } from "../src/core/watch-fn";
import { LIMITS } from "../src/validation";
import { bug, runCleanups, setupWithoutDelivery } from "./bug-report-helpers";

afterEach(runCleanups);

const fixture = bug();
const minimal = {
  ...fixture,
  app: { name: fixture.app.name },
  report: { title: fixture.report.title, severity: fixture.report.severity },
};

it.each([
  ["required fields", {}],
  ["app version", { app: fixture.app }],
  ["description", { report: { ...minimal.report, description: fixture.report.description } }],
  ["steps", { report: { ...minimal.report, steps: fixture.report.steps } }],
  ["tags", { report: { ...minimal.report, tags: fixture.report.tags } }],
  ["attachments", { attachments: [{ name: "example.txt" }] }],
  ["user", { user: { id: "example-user" } }],
  ["integration", { integration: { issueId: "example-issue" } }],
  ["replay ID", { replayId: "example-replay" }],
  ["extra app metadata", { app: { ...minimal.app, channel: "dev" } }],
  ["offset without seconds or colon", { timestamp: "2026-10-20T05:30+0530" }],
] as const)("accepts and retains %s", async (_label, patch) => {
  const setup = await setupWithoutDelivery();
  const report = { ...minimal, ...patch };
  expect((await setup.ingest(report)).status).toBe(202);
  expect(await setup.events()).toEqual([expect.objectContaining({
    data: report,
    timestamp: fixture.timestamp.replace("Z", ".000Z"),
  })]);
});

it.each([
  ["id", { id: [] }],
  ["app.name", { app: { name: [] } }],
  ["report.severity", { report: { ...minimal.report, severity: "urgent" } }],
  ["timestamp", { timestamp: "2026-02-30T00:00:00Z" }],
  ["report.steps.1", { report: { ...minimal.report, steps: ["Open", 2] } }],
] as const)("rejects invalid %s at its original path", async (path, patch) => {
  const setup = await setupWithoutDelivery();
  const response = await setup.ingest({ ...minimal, ...patch });
  expect(response.status).toBe(400);
  const { error } = await response.json();
  expect(error.issues.map((issue: string) => issue.split(": ")[0])).toEqual([`event.${path}`]);
  expect(await setup.events()).toEqual([]);
});

it("rejects a report over the byte limit before schema validation", async () => {
  const setup = await setupWithoutDelivery();
  const parse = vi.spyOn(bugReportSchema, "safeParse");
  const steps = Array.from({ length: 16 }, () => "x".repeat(LIMITS.maxDataBytes / 16));
  try {
    const response = await setup.ingest({ ...minimal, report: { ...minimal.report, steps } });
    expect(response.status).toBe(413);
    expect((await response.json()).error.code).toBe("bug_report_too_large");
    expect(parse).not.toHaveBeenCalled();
    expect(await setup.events()).toEqual([]);
  } finally {
    parse.mockRestore();
  }
});

it.each([
  ["Date", () => new Date(0)],
  ["Map", () => new Map()],
  ["Set", () => new Set()],
  ["Promise", () => Promise.resolve()],
] as const)("refuses a %s as the legacy configuration or its auth", (_label, create) => {
  const decorated = Object.assign(create(), { name: "example" });
  const config = { name: "example", auth: create() } as WatchFnConfig;
  expect(() => watchFn(decorated)).toThrow();
  expect(() => watchFn(config)).toThrow();
  expect(WatchFnConfigSchema.safeParse(decorated).error?.issues).toMatchObject([{ code: "invalid_type", path: [] }]);
  expect(WatchFnConfigSchema.safeParse(config).error?.issues).toMatchObject([{ code: "invalid_type", path: ["auth"] }]);
});

it("accepts the legacy configuration as 0.0.5 did", () => {
  const config = { name: "example", projectId: "example-project", storage: "memory", auth: { enabled: true, apiKey: "example-api-key" } };
  expect(WatchFnConfigSchema.parse({ ...config, extra: true })).toEqual(config);
  expect(WatchFnConfigSchema.parse({ name: "example" })).toEqual({ name: "example" });
  expect(WatchFnConfigSchema.safeParse({ name: "example", auth: { apiKey: 1 } }).error?.issues)
    .toMatchObject([{ code: "invalid_type", path: ["auth", "apiKey"] }]);
});

it("keeps the 0.0.5 types assignable in both directions", () => {
  type BugReport005 = Record<string, unknown> & {
    id: string;
    type: "bug_report";
    timestamp: string;
    app: Record<string, unknown> & { name: string; version?: string | undefined };
    sessionId: string;
    report: Record<string, unknown> & {
      title: string;
      description?: string | undefined;
      steps?: string[] | undefined;
      severity: "low" | "medium" | "high" | "critical";
      tags?: string[] | undefined;
    };
    context: Record<string, unknown>;
    attachments?: Record<string, unknown>[] | undefined;
    user?: Record<string, unknown> | undefined;
    integration?: Record<string, unknown> | undefined;
    replayId?: string | undefined;
  };
  type WatchFnConfig005 = {
    name: string;
    projectId?: string | undefined;
    storage?: "memory" | undefined;
    auth?: { enabled?: boolean | undefined; apiKey?: string | undefined } | undefined;
  };
  expectTypeOf<BugReport>().toExtend<BugReport005>();
  expectTypeOf<BugReport005>().toExtend<BugReport>();
  expectTypeOf<WatchFnConfig>().toExtend<WatchFnConfig005>();
  expectTypeOf<WatchFnConfig005>().toExtend<WatchFnConfig>();
});
