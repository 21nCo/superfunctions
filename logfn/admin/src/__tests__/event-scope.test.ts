import { describe, expect, it } from "vitest";
import { Logger, MAX_EVENT_SIZE, validateAndSerialize, type LogEvent } from "@logfn/core";
import { createLogFnAdminAdapter, createLogFnAdminService } from "../index.js";

type Fields = Record<string, unknown>;

const scope = { organizationId: "org_1", workspaceId: "workspace_1", projectId: "project_1", environmentId: "env_1" };
const qualifiers = { namespace: "tenant_1", region: "region_1" };
const facts = {
  adminActorId: "operator_1",
  adminRequestId: "request_1",
  adminCorrelationId: "correlation_1",
  installationId: "org_1",
  organizationId: "org_1",
  workspaceId: "workspace_1",
  projectId: "project_1",
  environmentId: "env_1",
};
const allFacts = { region: "region_1", namespace: "tenant_1", ...facts };
const claims = Object.fromEntries(Object.keys(allFacts).map((name) => [name, "claimed"]));

function setup(bound: { namespace?: string; region?: string }, trustedContext?: Fields) {
  const events: LogEvent[] = [];
  const logger = new Logger({ name: "admin", trustedContext, sinks: [(batch) => { events.push(...batch); }] });
  const boundScope = { ...scope, ...bound };
  const adapter = createLogFnAdminAdapter(createLogFnAdminService(logger, boundScope));
  const emit = async (context?: Fields, requested: { namespace?: string; region?: string } = {}): Promise<LogEvent> => {
    await adapter.invoke("logfn.events.emit", { level: "info", message: "rotation due", context }, {
      scope: { ...boundScope, ...requested }, actor: { id: "operator_1" }, requestId: "request_1", correlationId: "correlation_1", source: "console",
    });
    return events.at(-1)!;
  };
  return { emit, events, logger };
}

describe("checked facts of an emitted event", () => {
  it("has the bound namespace and region when the caller sends others", async () => {
    const event = await setup(qualifiers).emit({ namespace: "other", region: "other" });
    expect(event.trusted).toMatchObject(qualifiers);
    expect(event.ctx).toEqual({});
  });

  it("has no namespace or region when the scope has none and the caller sends both", async () => {
    const event = await setup({}).emit({ namespace: "other", region: "other" });
    expect(event.trusted).toStrictEqual(facts);
    expect(event.ctx).toEqual({});
  });

  it("has only the bound region when the scope has no namespace", async () => {
    const event = await setup({ region: "region_1" }).emit({ namespace: "other", region: "other" });
    expect(event.trusted).toStrictEqual({ region: "region_1", ...facts });
    expect(event.ctx).toEqual({});
  });

  it("keeps the caller's other fields and leaves the caller's object unchanged", async () => {
    const context = { ...claims, attempt: 2, nested: { region: "nested" } };
    const before = structuredClone(context);
    const event = await setup(qualifiers).emit(context);
    expect(event.ctx).toStrictEqual({ attempt: 2, nested: { region: "nested" } });
    expect(context).toStrictEqual(before);
  });

  it("puts every checked fact into trusted, in order, and none of their names into ctx", async () => {
    const event = await setup(qualifiers).emit({ ...claims, attempt: 2 });
    expect(event.trusted).toStrictEqual(allFacts);
    expect(Object.keys(event.trusted as Fields)).toEqual(Object.keys(allFacts));
    expect(event.ctx).toStrictEqual({ attempt: 2 });
  });

  it("does not let the caller's adminActorId or trusted change the trusted field", async () => {
    const event = await setup(qualifiers).emit({ adminActorId: "other", trusted: { adminActorId: "other", extra: true } });
    expect(event.trusted).toStrictEqual(allFacts);
    expect(event.ctx).toStrictEqual({ trusted: { adminActorId: "other", extra: true } });
  });

  it("lets the checked region win over the logger's own for this event only", async () => {
    const { emit, events, logger } = setup(qualifiers, { region: "logger_region", service: "billing" });
    expect((await emit()).trusted).toStrictEqual({ ...allFacts, service: "billing" });
    logger.info("own event");
    expect(events.at(-1)!.trusted).toStrictEqual({ region: "logger_region", service: "billing" });
  });

  it("leaves out a region the scope does not have even when the logger has one", async () => {
    const { emit } = setup({}, { region: "logger_region", service: "billing" });
    expect((await emit()).trusted).toStrictEqual({ ...facts, service: "billing" });
  });

  it.each(["namespace", "region"])("writes no event when the request has another %s", async (qualifier) => {
    const { emit, events } = setup(qualifiers);
    await expect(emit({}, { [qualifier]: "other" })).rejects.toMatchObject({ code: "forbidden" });
    expect(events).toEqual([]);
  });

  it("keeps every checked fact when the caller's context is over the event size limit", async () => {
    const event = await setup(qualifiers).emit({ attempt: 2, blob: "x".repeat(MAX_EVENT_SIZE) });
    const { event: bounded, truncated } = validateAndSerialize(event);
    expect(truncated).toBe(true);
    expect(bounded.ctx).toMatchObject({ _truncated: true, _reason: "size_limit" });
    expect(bounded.ctx).not.toHaveProperty("attempt");
    expect(bounded.trusted).toStrictEqual(allFacts);
  });
});
