import { describe, expect, it } from "vitest";

import {
  McpFnError,
  McpFnRegistry,
  McpFnValidationError,
  createLocalRequestExtra,
  createMcpFnServer,
  structuredResult,
} from "../src/index.js";

describe("createLocalRequestExtra", () => {
  function registry() {
    return new McpFnRegistry<{ workspace: string }>()
      .register({
        name: "describe_call",
        description: "Report what the handler received.",
        inputSchema: {
          type: "object",
          properties: { label: { type: "string" } },
          required: ["label"],
          additionalProperties: false,
        },
        handler: async ({ label }, context, extra) =>
          structuredResult({
            label,
            workspace: context.workspace,
            requestId: extra.requestId,
            sessionId: extra.sessionId ?? null,
            aborted: extra.signal.aborted,
          }),
      })
      .register({
        name: "wait_for_cancel",
        description: "Resolve when the call is cancelled.",
        inputSchema: { type: "object", additionalProperties: false },
        handler: (_args, _context, extra) =>
          new Promise<ReturnType<typeof structuredResult>>((resolve) => {
            extra.signal.addEventListener("abort", () => resolve(structuredResult({ cancelled: true })));
          }),
      })
      .register({
        name: "notify_client",
        description: "Send a progress notification.",
        inputSchema: { type: "object", additionalProperties: false },
        handler: async (_args, _context, extra) => {
          await extra.sendNotification({
            method: "notifications/message",
            params: { level: "info", data: "working" },
          });
          return structuredResult({ notified: true });
        },
      });
  }

  it("lets a registry tool run in process", async () => {
    const tools = registry();
    const context = { workspace: "local-workspace" };

    const first = await tools.callTool("describe_call", { label: "one" }, context, createLocalRequestExtra());
    const second = await tools.callTool(
      "describe_call",
      { label: "two" },
      context,
      createLocalRequestExtra({ sessionId: "local-session" }),
    );

    expect(first.structuredContent).toMatchObject({
      label: "one",
      workspace: "local-workspace",
      sessionId: null,
      aborted: false,
    });
    expect(second.structuredContent).toMatchObject({ label: "two", sessionId: "local-session" });
    expect(first.structuredContent?.requestId).not.toBe(second.structuredContent?.requestId);
  });

  it("still validates arguments", async () => {
    await expect(
      registry().callTool("describe_call", { label: 1 }, { workspace: "w" }, createLocalRequestExtra()),
    ).rejects.toBeInstanceOf(McpFnValidationError);
  });

  it("passes the caller's signal to the handler", async () => {
    const controller = new AbortController();
    const pending = registry().callTool(
      "wait_for_cancel",
      {},
      { workspace: "w" },
      createLocalRequestExtra({ signal: controller.signal }),
    );

    controller.abort();

    expect((await pending).structuredContent).toEqual({ cancelled: true });
  });

  it("has no optional connection fields unless they were asked for", () => {
    const extra = createLocalRequestExtra();

    expect(Object.keys(extra).sort()).toEqual(["requestId", "sendNotification", "sendRequest", "signal"]);
    expect(extra.signal.aborted).toBe(false);
  });

  it("rejects client notifications and requests with a clear error", async () => {
    const extra = createLocalRequestExtra();
    const server = createMcpFnServer({
      info: { name: "local", version: "1.0.0" },
      registry: registry(),
      context: () => ({ workspace: "w" }),
    });

    await expect(
      registry().callTool("notify_client", {}, { workspace: "w" }, extra),
    ).rejects.toThrow("extra.sendNotification is not available outside an MCP connection");
    const failure = await server.listRootsForRequest(extra).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(McpFnError);
    expect(failure).toMatchObject({
      code: "MCPFN_NO_MCP_CONNECTION",
      message: "extra.sendRequest is not available outside an MCP connection",
    });
  });
});
