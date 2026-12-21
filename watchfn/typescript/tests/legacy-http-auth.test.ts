import { describe, expect, it, vi } from "vitest";
import { WatchFn } from "../src/core/watch-fn";
import { HttpHandlers } from "../src/http/handlers";
import { LIMITS } from "../src/validation";

const apiKey = "test-watch-key";

describe.each(["router", "handler"])("legacy HTTP ingestion authorization through the %s", (entry) => {
  const ingest = (watch: WatchFn, request: Request) => entry === "router"
    ? watch.httpRouter.handle(request)
    : new HttpHandlers(watch).ingest(request);

  it.each([
    { scenario: "no authorization configuration", enabled: undefined, configuredKey: undefined, header: undefined, status: 401 },
    { scenario: "missing credentials", enabled: true, configuredKey: apiKey, header: undefined, status: 401 },
    { scenario: "an incorrect key", enabled: true, configuredKey: apiKey, header: "Bearer test-wrong-key", status: 401 },
    { scenario: "a different authorization scheme", enabled: true, configuredKey: apiKey, header: `Basic ${apiKey}`, status: 401 },
    { scenario: "a missing configured key", enabled: true, configuredKey: undefined, header: "Bearer undefined", status: 401 },
    { scenario: "an empty configured key", enabled: true, configuredKey: "", header: undefined, status: 401 },
    { scenario: "the configured key", enabled: true, configuredKey: apiKey, header: `bearer ${apiKey}`, status: 200 },
    { scenario: "disabled ingest", enabled: false, configuredKey: apiKey, header: `Bearer ${apiKey}`, status: 401 },
  ])("returns $status for $scenario", async ({ enabled, configuredKey, header, status }) => {
    const auth = enabled === undefined ? undefined : { enabled, apiKey: configuredKey };
    const watch = new WatchFn({ name: "test-watch", storage: "memory", auth });
    watch.start();
    const track = vi.spyOn(watch, "track");
    const headers = new Headers({ "Content-Type": "application/json" });
    if (header) headers.set("Authorization", header);
    const request = new Request("http://watch.test/ingest", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "test.event", properties: { value: 1 } }),
    });
    const response = await ingest(watch, request);

    expect(response.status).toBe(status);
    if (status === 200) {
      expect(await watch.query({ metric: "test.event" })).toEqual([
        expect.objectContaining({ properties: { value: 1 } }),
      ]);
    } else {
      expect(request.bodyUsed).toBe(false);
      expect(track).not.toHaveBeenCalled();
    }
  });

  it.each([
    { scenario: "an oversized body", started: true, body: { name: "test.event", properties: { data: "x".repeat(1024 * 1024) } }, status: 413 },
    { scenario: "a batch over the event limit", started: true, body: Array.from({ length: 101 }, () => ({ name: "test.event" })), status: 400 },
    { scenario: "a mixed valid and invalid batch", started: true, body: [{ name: "test.event" }, null], status: 400 },
    { scenario: "a batch with properties over the per-event budget", started: true, body: [{ name: "test.event" }, { name: "test.large", properties: { data: "x".repeat(LIMITS.maxDataBytes) } }], status: 400 },
    { scenario: "a stopped store", started: false, body: { name: "test.event" }, status: 503 },
  ])("does not write on $scenario", async ({ started, body, status }) => {
    const watch = new WatchFn({ name: "test-watch", auth: { apiKey } });
    if (started) watch.start();
    const response = await ingest(watch, new Request("http://watch.test/ingest", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    }));

    expect(response.status).toBe(status);
    expect(await watch.query({})).toEqual([]);
  });
});
