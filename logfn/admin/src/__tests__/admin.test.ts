import { describe, expect, it, vi } from "vitest";
import { Logger, type LogEvent, type Sink } from "@logfn/core";
import type { AdminClient } from "@superfunctions/admin";
import { createLogFnAdminAdapter, createLogFnAdminClient, createLogFnAdminService, logFnAdminCapability } from "../index.js";

const scopeHierarchy = { workspaceId: "workspace_1", projectId: "project_1", environmentId: "env_1" };
const scope = { organizationId: "org_1", ...scopeHierarchy };
const context = { scope, actor: { id: "operator_1" }, requestId: "request_1", source: "console" as const };

describe("@logfn/admin", () => {
  it("preserves the uniform capability client alongside named methods", () => {
    const client = createLogFnAdminClient({} as AdminClient);
    expect(Object.keys(client.operations)).toHaveLength(logFnAdminCapability.operations.length);
    for (const method of [client.availability, client.invoke, client.raw, client.pages, client.emit]) expect(typeof method).toBe("function");
  });
  it.each([
    { description: "matching namespace and region", qualifiers: { namespace: "tenant_1", region: "region_1" } },
    { description: "no namespace or region", qualifiers: {} },
  ])("emits and flushes through the configured logger and sink with $description", async ({ qualifiers }) => {
    const events: LogEvent[] = [];
    const flush = vi.fn(async () => undefined);
    const sink: Sink = Object.assign((batch: LogEvent[]) => { events.push(...batch); }, { flush });
    const boundScope = { ...scope, ...qualifiers };
    const requestContext = { ...context, scope: { ...boundScope } };
    const adapter = createLogFnAdminAdapter(createLogFnAdminService(new Logger({ name: "admin", sinks: [sink] }), boundScope));
    await adapter.invoke("logfn.events.emit", { level: "warn", message: "rotation due", tags: ["operator"] }, requestContext);
    expect(events).toMatchObject([{ level: "warn", msg: "rotation due", trusted: { adminActorId: "operator_1", environmentId: "env_1" } }]);
    await adapter.invoke("logfn.sinks.flush", {}, requestContext);
    expect(flush).toHaveBeenCalledOnce();
  });

  describe.each(["namespace", "region"] as const)("%s binding", (qualifier) => {
    it.each([
      { description: "the request omits the bound qualifier", bound: "configured", requested: undefined },
      { description: "the request supplies an unbound qualifier", bound: undefined, requested: "other" },
      { description: "the request supplies a different qualifier", bound: "configured", requested: "other" },
    ])("rejects emit and flush before touching the logger when $description", async ({ bound, requested }) => {
      const logger = new Logger({ name: "admin", sinks: [() => undefined] });
      const loggerMethods = ["trace", "debug", "info", "warn", "error", "fatal", "flush"] as const;
      const loggerCalls = loggerMethods.map((method) => vi.spyOn(logger, method));
      const adapter = createLogFnAdminAdapter(createLogFnAdminService(logger, { ...scope, [qualifier]: bound }));
      const requestContext = { ...context, scope: { ...scope, [qualifier]: requested } };

      await expect(adapter.invoke("logfn.events.emit", { level: "warn", message: "rotation due" }, requestContext))
        .rejects.toMatchObject({ code: "forbidden" });
      await expect(adapter.invoke("logfn.sinks.flush", {}, requestContext)).rejects.toMatchObject({ code: "forbidden" });
      for (const call of loggerCalls) expect(call).not.toHaveBeenCalled();
    });
  });

  it("is a typed nested WatchFn capability and rejects cross-scope use", async () => {
    expect(logFnAdminCapability.owner).toEqual({ moduleId: "watchfn", mountPath: "/modules/watchfn/logs" });
    const adapter = createLogFnAdminAdapter(createLogFnAdminService(new Logger({ name: "admin", sinks: [() => undefined] }), scope));
    await expect(adapter.invoke("logfn.sinks.flush", {}, { ...context, scope: { ...scope, workspaceId: "other" } })).rejects.toMatchObject({ code: "forbidden" });
    await expect(adapter.invoke("logfn.sinks.flush", {}, {
      ...context,
      scope: { installationId: "org_1", ...scopeHierarchy },
    })).resolves.toMatchObject({ data: { flushed: true } });
  });
});
