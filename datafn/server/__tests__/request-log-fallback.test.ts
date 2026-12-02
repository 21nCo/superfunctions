/**
 * DATA-54: when the host logger fails to record a request, the console
 * report names the endpoint and only a known operation name. A /mutation
 * body's raw `operation` is client-controlled and may be any JSON value, so
 * an unknown one never reaches the console (it would bypass the logger's
 * redaction), and the response stays the same as with a working logger.
 */
import { memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatafnServer } from "../src/server.js";

type Json = Record<string, any>;

const MARKER = "test-client-marker";

const schema = { resources: [{ name: "note", version: 1, fields: [] }] };

type Level = (message: string, context?: Record<string, unknown>) => unknown;

async function serve(info: Level, options: { debug?: Level; plugins?: unknown[] } = {}) {
  const server = await createDatafnServer({
    schema,
    db: memoryAdapter() as Adapter,
    authorize: async () => true,
    allowUnknownResources: true,
    ...(options.plugins ? { plugins: options.plugins } : {}),
    observability: {
      logger: { info, error: () => {}, warn: () => {}, debug: options.debug ?? (() => {}) },
      ...(options.debug ? { timing: true } : {}),
    },
  } as any);
  return async (body: unknown) => {
    const res = await server.router.handle(
      new Request("http://localhost/datafn/mutation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };
}

const failingInfo: Array<[string, () => unknown]> = [
  ["an info that throws", () => {
    throw new Error("test-logger-failure");
  }],
  ["an info whose transport rejects", async () => {
    throw new Error("test-logger-transport-failure");
  }],
];

const requestReports = (consoleError: ReturnType<typeof vi.spyOn>) =>
  consoleError.mock.calls
    .map((args) => args.map((arg) => String(arg)).join(" "))
    .filter((entry) => entry.includes("DataFn logger failed to record a request"));

describe("Request log fallback with a failing logger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(failingInfo)("with %s", (_name, fail) => {
    it.each<[string, unknown]>([
      ["a non-string operation", { marker: MARKER, nested: [MARKER] }],
      ["an unknown operation name", `${MARKER}-operation`],
    ])("keeps %s off the console and the response unchanged", async (_case, operation) => {
      const body = { version: 1, clientId: "c", mutationId: "m1", resource: "note", operation, id: "n1" };
      const expected = await (await serve(() => undefined))(body);

      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await (await serve(fail))(body);
      // Let a failed asynchronous transport settle.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(res).toEqual(expected);
      expect(res.status).toBe(400);
      const reports = requestReports(consoleError);
      expect(reports).toHaveLength(1);
      expect(JSON.parse(reports[0]!)).toMatchObject({ level: "error", endpoint: "/datafn/mutation" });
      expect(JSON.parse(reports[0]!)).not.toHaveProperty("operation");
      for (const call of consoleError.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(MARKER);
      }
    });

    it("still names a valid operation", async () => {
      const body = { version: 1, clientId: "c", mutationId: "m1", resource: "note", operation: "insert", id: "n1", record: {} };
      const expected = await (await serve(() => undefined))(body);

      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await (await serve(fail))(body);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(res).toEqual(expected);
      expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      const reports = requestReports(consoleError);
      expect(reports).toHaveLength(1);
      expect(JSON.parse(reports[0]!)).toMatchObject({ endpoint: "/datafn/mutation", operation: "insert" });
    });

    it("keeps the body's operation off the console when a hook rewrites it and timing's logger fails", async () => {
      // The timing event names the request body's operation, which a
      // beforeMutation hook may have replaced with a valid one.
      const rewrite = {
        name: "test-rewrite",
        runsOn: ["server"],
        beforeMutation: async (_ctx: unknown, mutation: any) => ({ ...mutation, operation: "insert", record: {} }),
      };
      const body = { version: 1, clientId: "c", mutationId: "m1", resource: "note", operation: { marker: MARKER }, id: "n1" };
      const expected = await (await serve(() => undefined, { debug: () => undefined, plugins: [rewrite] }))(body);

      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await (await serve(fail, { debug: fail, plugins: [rewrite] }))(body);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(res).toEqual(expected);
      expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      const timingReports = consoleError.mock.calls
        .map((args) => args.map((arg) => String(arg)).join(" "))
        .filter((entry) => entry.includes("DataFn logger failed to record timing"));
      expect(timingReports).toHaveLength(1);
      expect(JSON.parse(timingReports[0]!)).toMatchObject({ endpoint: "/datafn/mutation" });
      expect(JSON.parse(timingReports[0]!)).not.toHaveProperty("operation");
      for (const call of consoleError.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(MARKER);
      }
    });
  });
});
