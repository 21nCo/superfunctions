/**
 * The LogFn sink's reporting boundary (API-60): collection and environment names, item paths and results are
 * sanitized at every callback, including direct calls; a streamed record withholds what a later request may reveal,
 * and each failed or errored request logs exactly one error-level event. Fake values are assembled at runtime.
 */
import { describe, expect, it, vi } from "vitest";
import { REDACTED, logfnReporter } from "../src/index.js";
import type { LogFnClient } from "../src/types.js";

const fake = (...parts: string[]) => ["test", ...parts, "value"].join("-");

function mockLogFn() {
  const logfn = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), child: vi.fn() };
  logfn.child.mockReturnValue(logfn);
  return logfn;
}

/** Everything the sink handed to LogFn, as one text. */
const logged = (logfn: ReturnType<typeof mockLogFn>): string =>
  JSON.stringify([logfn.info.mock.calls, logfn.error.mock.calls, logfn.warn.mock.calls, logfn.debug.mock.calls, logfn.child.mock.calls]);

const failed = (name: string, url: string, error: string) => ({
  name,
  method: "GET",
  url,
  status: "failed" as const,
  duration: 5,
  assertions: [{ name: "status", passed: false, actual: error, error }],
});

describe("LogFn metadata", () => {
  const V = fake("logfn", "env");

  it.each([
    ["an inline environment", (variables: Record<string, string>) => ({ environment: { name: `env ${V}`, variables } })],
    ["a named environment", (_variables: Record<string, string>) => ({ environment: "staging" })],
  ])("sanitizes collection, environment and item names and paths seeded from %s", (_label, options) => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    const variables = { apiKey: V };
    reporter.onStart?.(
      { info: { name: `Collection ${V}` }, environments: { staging: { name: "staging", variables } } } as never,
      { ...options(variables), overrides: { sessionToken: fake("override") } } as never,
    );
    reporter.onRequestStart?.({ name: `Item ${fake("override")}`, path: `auth/${V}/token=${fake("path")}.yml` } as never);
    const text = logged(logfn);
    for (const value of [V, fake("override"), fake("path")]) expect(text).not.toContain(value);
    expect(logfn.info).toHaveBeenCalledWith("collection_run_start", expect.objectContaining({ collection: `Collection ${REDACTED}` }));
    expect(logfn.debug).toHaveBeenCalledWith("collection_request_start", { name: `Item ${REDACTED}`, path: `auth/${REDACTED}/token=${REDACTED}` });
  });

  it("keeps benign names unchanged", () => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    reporter.onStart?.({ info: { name: "Users API" } } as never, { environment: { name: "staging", variables: { region: "eu" } } } as never);
    reporter.onRequestStart?.({ name: "List users", path: "users/list.yml" } as never);
    expect(logfn.info).toHaveBeenCalledWith("collection_run_start", { collection: "Users API", environment: "staging" });
    expect(logfn.debug).toHaveBeenCalledWith("collection_request_start", { name: "List users", path: "users/list.yml" });
  });
});

describe("LogFn request records", () => {
  it("logs one error-level event per failed or errored request, with its diagnostics", () => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    const results = [
      failed("one", "https://h.example.test/a", "expected 200"),
      { name: "two", method: "GET", url: "https://h.example.test/b", status: "error" as const, duration: 1, assertions: [], error: "connection reset" },
      { name: "three", method: "GET", url: "https://h.example.test/c", status: "passed" as const, duration: 1, assertions: [] },
    ];
    for (const result of results) reporter.onRequestComplete?.(result as never);
    reporter.onComplete?.({ duration: 7, summary: { total: 3, passed: 1 }, results } as never);
    expect(logfn.error).toHaveBeenCalledTimes(2);
    expect(logfn.error.mock.calls.map((call) => call[0])).toEqual(["collection_request_diagnostics", "collection_request_diagnostics"]);
    expect(logfn.error).toHaveBeenCalledWith("collection_request_diagnostics", "connection reset", expect.objectContaining({ request_name: "two", url: "https://h.example.test/b" }));
    expect(logfn.warn).toHaveBeenCalledTimes(2);
  });

  it("logs no raw credential from a direct onRequestComplete without onStart", () => {
    const V = fake("direct");
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    const result = { ...failed(`call ${V}`, `https://h.example.test/a?access_token=${V}`, `got ${V}`), error: `rejected ${V}` };
    reporter.onRequestComplete?.(result as never);
    reporter.onComplete?.({ duration: 1, summary: { total: 1, passed: 0 } } as never);
    expect(logged(logfn)).not.toContain(V);
    // A report with no results list still gets the streamed request's diagnostics, sanitized.
    expect(logfn.error).toHaveBeenCalledTimes(1);
  });

  it("never logs a value a later request reveals as a credential", () => {
    const W = fake("revealed", "later");
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    const first = failed(`echo ${W}`, `https://h.example.test/echo/${W}`, `body was ${W}`);
    const second = {
      name: "login",
      method: "POST",
      url: "https://h.example.test/login",
      status: "passed" as const,
      duration: 1,
      assertions: [],
      request: { method: "POST", url: "https://h.example.test/login", headers: { authorization: `Bearer ${W}` } },
    };
    reporter.onRequestComplete?.(first as never);
    reporter.onRequestComplete?.(second as never);
    reporter.onComplete?.({ duration: 2, summary: { total: 2, passed: 1 }, results: [first, second] } as never);
    expect(logged(logfn)).not.toContain(W);
    expect(logfn.error).toHaveBeenCalledTimes(1);
  });
});

describe("LogFn run state (logfn-run-state-retention)", () => {
  const V = fake("logfn", "reuse");

  it("never replays an earlier run's raw results in a reused reporter", () => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    reporter.onStart({ info: { name: "A" } } as never, { environment: { name: "a", variables: { apiKey: V } } } as never);
    reporter.onRequestComplete({ name: "one", method: "GET", url: "https://h.example.test/a", status: "error", error: `echo ${V}`, duration: 1 } as never);
    reporter.onStart({ info: { name: "B" } } as never, { environment: { name: "b", variables: {} } } as never);
    reporter.onComplete({ duration: 1, summary: {} } as never);
    expect(logged(logfn)).not.toContain(V);
    expect(logfn.error).not.toHaveBeenCalled();
  });

  it("releases a run's raw results even when its onComplete throws (logfn-run-state-retention)", () => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    reporter.onStart({ info: { name: "A" } } as never, { environment: { name: "a", variables: {} } } as never);
    reporter.onRequestComplete({ name: "one", method: "GET", url: "https://h.example.test/a", status: "error", error: `echo ${V}`, duration: 1 } as never);
    // The LogFn client throws while the run's diagnostics are logged: a later report without results must not replay them.
    logfn.error.mockImplementationOnce(() => {
      throw new Error("logfn unavailable");
    });
    expect(() => reporter.onComplete({ duration: 1, summary: {} } as never)).toThrow("logfn unavailable");
    reporter.onComplete({ duration: 1, summary: {} } as never);
    expect(logfn.error).toHaveBeenCalledTimes(1);
  });
});
