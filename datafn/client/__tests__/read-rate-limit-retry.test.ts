/**
 * DATA-216: remote reads refused with a rate limit wait and are sent again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import { createDatafnClient, type DatafnSyncConfig } from "../src/index.js";

const schema: DatafnSchema = {
  resources: [
    {
      name: "notes",
      version: 1,
      fields: [{ name: "title", type: "string", required: false }],
    },
  ],
  relations: [],
};

const refusal = (retryAfterMs?: number, code = "RATE_LIMITED") => ({
  ok: false,
  error: { code, message: "Too many requests", details: { path: "$", retryAfterMs } },
});
const page = (title = "first") => ({
  ok: true,
  result: { data: [{ id: "n1", title }], nextCursor: null },
});

/** A client whose remote answers with `answers` in order, then with a page. */
function setup(answers: unknown[], sync: Partial<DatafnSyncConfig> = {}) {
  const sentAt: number[] = [];
  const answer = async () => {
    sentAt.push(performance.now());
    return answers.length > 0 ? answers.shift() : page();
  };
  const query = vi.fn(answer);
  const search = vi.fn(answer);
  const unused = async () => ({ ok: true, result: {} });
  const mutation = async () => ({ ok: true, result: { ok: true } });
  const client = createDatafnClient({
    schema,
    clientId: "test-client",
    sync: {
      mode: "sync",
      remoteAdapter: {
        query, search, mutation, transact: unused, seed: unused,
        clone: unused, pull: unused, push: unused, reconcile: unused,
      },
      ...sync,
    },
  });
  return { client, query, search, sentAt };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** The signal coalesces the changes of one such window into one re-read. */
const REFRESH_WINDOW_MS = 16;
const notes = { resource: "notes", version: 1 };

function watch(signal: { subscribe(fn: (value: any) => void): () => void; error: unknown }) {
  const errors: unknown[] = [];
  const values: unknown[] = [];
  signal.subscribe((value) => {
    values.push(value);
    if (signal.error) errors.push(signal.error);
  });
  return { errors, values };
}

describe("rate-limited reads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["RATE_LIMITED", "DATAFN_ROUTE_RATE_LIMITED"])(
    "keeps a first read loading after %s until its retry returns data",
    async (code) => {
      const { client, query } = setup([refusal(60_000, code)]);
      const signal = client.table("notes").signal({});
      const { errors, values } = watch(signal);

      await advance(59_999);
      expect(query).toHaveBeenCalledTimes(1);
      expect(signal.loading).toBe(true);
      expect(signal.error).toBeNull();
      expect(values).toEqual([]);

      await advance(1);
      expect(query).toHaveBeenCalledTimes(2);
      expect(signal.loading).toBe(false);
      expect(signal.get()).toEqual([{ id: "n1", title: "first" }]);
      expect(errors).toEqual([]);
    },
  );

  it("keeps a re-read refreshing and its value in place while it waits", async () => {
    const { client } = setup([page(), refusal(2_000), page("second")]);
    const signal = client.table("notes").signal({});
    watch(signal);
    await advance(0);

    await client.mutate({
      resource: "notes", version: 1, operation: "insert", id: "n2", record: { title: "new" },
    });
    await advance(REFRESH_WINDOW_MS);
    await advance(1_999);
    expect(signal.refreshing).toBe(true);
    expect(signal.loading).toBe(false);
    expect(signal.error).toBeNull();
    expect(signal.get()).toEqual([{ id: "n1", title: "first" }]);

    await advance(1);
    expect(signal.refreshing).toBe(false);
    expect(signal.get()).toEqual([{ id: "n1", title: "second" }]);
  });

  it("reports the refusal with its code after three retries", async () => {
    const { client, sentAt } = setup(Array.from({ length: 9 }, () => refusal()));
    const signal = client.table("notes").signal({});
    watch(signal);
    const start = performance.now();

    await advance(6_999);
    expect(signal.loading).toBe(true);
    expect(signal.error).toBeNull();
    await advance(60_000);

    expect(sentAt.map((at) => at - start)).toEqual([0, 1_000, 3_000, 7_000]);
    expect(signal.loading).toBe(false);
    expect(signal.error).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("uses the configured number of retries", async () => {
    const { client, query } = setup([refusal(), refusal()], {
      readRateLimitRetry: { maxRetries: 0 },
    });
    await expect(client.query(notes)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("does not wait more than 65 seconds in total", async () => {
    const { client, query } = setup([refusal(60_000), refusal(60_000)]);
    const read = expect(client.query(notes)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await advance(60_000);
    await read;
    expect(query).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry a validation error", async () => {
    const { client, query } = setup([refusal(1_000, "DFQL_INVALID")]);
    await expect(client.query(notes)).rejects.toMatchObject({ code: "DFQL_INVALID" });
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("shares the latest wake-up time and spreads the reads with jitter", async () => {
    const { client, sentAt } = setup([refusal(1_000), refusal(3_000)]);
    vi.mocked(Math.random).mockReturnValueOnce(0.2).mockReturnValueOnce(0.8);
    const start = performance.now();
    const reads = Promise.all([client.query(notes), client.query({ ...notes, limit: 1 })]);

    await advance(4_000);
    await reads;
    expect(sentAt.map((at) => at - start)).toEqual([0, 0, 3_100, 3_400]);
  });

  it("retries a refused search and leaves its wake-up time to searches", async () => {
    const { client, query, search } = setup([refusal(5_000), refusal(1_000)]);
    const searching = client.search({ query: "first", source: "remote" });
    await advance(0);
    const reading = client.query(notes);

    await advance(1_000);
    await reading;
    expect(query).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenCalledTimes(1);

    await advance(4_000);
    await expect(searching).resolves.toEqual(page());
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("sends nothing more once a waiting signal is disposed", async () => {
    const { client, query } = setup([refusal(1_000)]);
    const signal = client.table("notes").signal({});
    const { errors, values } = watch(signal);
    await advance(500);
    expect(query).toHaveBeenCalledTimes(1);

    signal.dispose();
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
    expect(values).toEqual([]);
    expect(errors).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a waiting signal without an error when the client is destroyed", async () => {
    const { client, query } = setup([refusal(1_000)]);
    const signal = client.resourceCountsSignal({ resources: ["notes"] });
    const { errors } = watch(signal);
    await advance(500);
    expect(query).toHaveBeenCalledTimes(1);
    await client.destroy();
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    expect(signal.error).toBeNull();
  });

  it("cancels the wait when the client is destroyed", async () => {
    const { client, query } = setup([refusal(1_000)]);
    const read = expect(client.query(notes)).rejects.toMatchObject({ code: "DFQL_ABORTED" });
    await advance(500);
    await client.destroy();
    await read;
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each(["query", "search"] as const)("cancels a waiting %s when its caller aborts", async (kind) => {
    const { client, ...remote } = setup([refusal(1_000)]);
    const controller = new AbortController();
    const { signal } = controller;
    const read = (
      kind === "query"
        ? client.query({ ...notes, signal })
        : client.search({ query: "first", source: "remote", signal })
    ).catch((error: unknown) => ({ error }));
    await advance(500);
    controller.abort();
    expect(await read).toMatchObject({ error: { code: "DFQL_ABORTED" } });
    await advance(65_000);
    expect(remote[kind]).toHaveBeenCalledTimes(1);
  });
});
