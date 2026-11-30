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

describe("LogFn run state, local review round 7 (logfn-run-state-retention, report-diagnostic-credential-capture)", () => {
  const V = fake("logfn", "seven");
  const start = (reporter: ReturnType<typeof logfnReporter>, name: string, variables: Record<string, string>) =>
    reporter.onStart({ info: { name } } as never, { environment: { name: name.toLowerCase(), variables } } as never);
  // Positions in run A's results that echo A's environment credential without naming it.
  const echoes: Array<[string, Record<string, unknown>]> = [
    ["an error", { name: "one", method: "GET", url: "https://h.example.test/a", status: "error", error: `echo ${V}`, duration: 1 }],
    ["a plain path segment", { name: "one", method: "GET", url: `https://h.example.test/users/${V}`, status: "passed", duration: 1 }],
    ["a request name", { name: `n ${V}`, method: "GET", url: "https://h.example.test/a", status: "passed", duration: 1 }],
  ];
  const orders = ["A completes first", "B completes first"] as const;
  const cases = echoes.flatMap(([position, result]) => orders.map((order) => [position, order, result] as const));

  it.each(cases)("overlapping runs on one reporter: A's credential in %s is never logged (%s)", (_position, order, result) => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    start(reporter, "A", { apiKey: V });
    start(reporter, "B", {});
    reporter.onRequestComplete(result as never);
    const a = () => reporter.onComplete({ duration: 1, summary: { total: 1 }, results: [result] } as never);
    const b = () => reporter.onComplete({ duration: 1, summary: { total: 0 }, results: [] } as never);
    if (order === "A completes first") [a(), b()];
    else [b(), a()];
    expect(logged(logfn)).not.toContain(V);
  });

  it("guard: once every run has closed, the next run is sanitized on its own and keeps its safe text", () => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    start(reporter, "A", { apiKey: V });
    start(reporter, "B", {});
    reporter.onComplete({ duration: 1, summary: { total: 0 }, results: [] } as never);
    reporter.onComplete({ duration: 1, summary: { total: 0 }, results: [] } as never);
    start(reporter, "C", {});
    reporter.onComplete({ duration: 1, summary: { total: 1 }, results: [{ name: "safe", method: "GET", url: "https://h.example.test/safe", status: "passed", duration: 1 }] } as never);
    expect(logfn.info).toHaveBeenCalledWith("collection_request_result", expect.objectContaining({ request_name: "safe", url: "https://h.example.test/safe" }));
  });

  const unreadable: Array<[string, () => Record<string, unknown>]> = [
    ["a results getter that throws", () => ({ duration: 1, summary: { total: 1 }, metadata: { auth: `Bearer ${V}` }, get results() { throw new Error("unreadable"); } })],
    ["a revoked results proxy", () => {
      const { proxy, revoke } = Proxy.revocable([], {});
      revoke();
      return { duration: 1, summary: { total: 1 }, metadata: { auth: `Bearer ${V}` }, results: proxy };
    }],
    ["a metadata getter that throws", () => ({ duration: 1, summary: { total: 1 }, note: `Bearer ${V}`, get metadata() { throw new Error("unreadable"); } })],
  ];
  it.each(unreadable)("a report with %s: the buffered results are withheld and its readable counts kept", (_label, build) => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    start(reporter, "A", {});
    reporter.onRequestComplete({ name: "b", method: "GET", url: "https://h.example.test/", status: "error", error: `echo ${V}`, duration: 1 } as never);
    reporter.onComplete(build() as never);
    expect(logged(logfn)).not.toContain(V);
    expect(logfn.info).toHaveBeenCalledWith("collection_run_complete", expect.objectContaining({ duration_ms: 1, summary: expect.objectContaining({ total: 1 }) }));
  });

  it.each([
    ["method", { method: V }],
    ["status", { status: V }],
    ["duration", { duration: V }],
  ])("a streamed %s echoing a value a later request reveals is never streamed", (_field, field) => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    start(reporter, "A", {});
    reporter.onRequestComplete({ name: "a", method: "GET", url: "https://h.example.test/a", status: "passed", duration: 1, assertions: [], ...field } as never);
    reporter.onRequestComplete({ name: "login", method: "POST", url: "https://h.example.test/login", status: "passed", duration: 1, assertions: [], request: { method: "POST", url: "https://h.example.test/login", headers: { authorization: `Bearer ${V}` } } } as never);
    reporter.onComplete({ duration: 1, summary: { total: 2 } } as never);
    expect(logged(logfn)).not.toContain(V);
  });
});

describe("LogFn run state, local review round 8 (logfn-run-state-retention)", () => {
  const H = fake("logfn", "header", "eight");
  type Reporter = ReturnType<typeof logfnReporter>;
  const start = (reporter: Reporter, name: string, redactHeaders: string[]) => reporter.onStart({ info: { name } } as never, { environment: "e", redactHeaders } as never);
  // Run B's item sends H in x-src and echoes it in its name, path and error; only x-src's configuration makes H a credential.
  const item = { name: `echo ${H}`, path: `p/${H}`, request: { http: { method: "GET", url: "https://h.example.test/", headers: [{ name: "x-src", value: H }] } } };
  const result = { name: `echo ${H}`, method: "GET", url: "https://h.example.test/a", status: "error", error: `echo ${H}`, duration: 1, request: { method: "GET", url: "https://h.example.test/a", headers: { "x-src": H } } };
  const runB = (reporter: Reporter) => [reporter.onRequestStart(item as never), reporter.onRequestComplete(result as never)];
  const complete = (reporter: Reporter, results: unknown[]) => reporter.onComplete({ duration: 1, summary: { total: results.length }, results } as never);
  const lifecycles: Array<[string, (reporter: Reporter, a: string[], b: string[]) => void]> = [
    ["sequential", (r, a, b) => [start(r, "A", a), complete(r, []), start(r, "B", b), runB(r), complete(r, [result])]],
    ["concurrent, A completes first", (r, a, b) => [start(r, "A", a), start(r, "B", b), runB(r), complete(r, []), complete(r, [result])]],
    ["concurrent, B completes first", (r, a, b) => [start(r, "A", a), start(r, "B", b), runB(r), complete(r, [result]), complete(r, [])]],
    ["A abandoned", (r, a, b) => [start(r, "A", a), start(r, "B", b), runB(r), complete(r, [result])]],
  ];
  const configs: Array<[string, string[], string[]]> = [["A only", ["x-src"], []], ["B only", [], ["x-src"]], ["both", ["x-src"], ["x-src"]]];
  const cases = lifecycles.flatMap(([lifecycle, run]) => configs.map(([config, a, b]) => [lifecycle, config, run, a, b] as const));

  it.each(cases)("%s, redactHeaders on %s: B's credential is masked wherever an open run configures it", (lifecycle, config, run, a, b) => {
    const logfn = mockLogFn();
    run(logfnReporter(logfn as unknown as LogFnClient), a, b);
    // Sequential runs keep their own configuration: B's H is a credential only when B configures x-src.
    if (lifecycle === "sequential" && config === "A only") expect(logfn.debug).toHaveBeenCalledWith("collection_request_start", { name: `echo ${H}`, path: `p/${H}` });
    else {
      expect(logged(logfn)).not.toContain(H);
      expect(logfn.debug).toHaveBeenCalledWith("collection_request_start", { name: `echo ${REDACTED}`, path: `p/${REDACTED}` });
      expect(logfn.error).toHaveBeenCalledWith("collection_request_diagnostics", `echo ${REDACTED}`, expect.objectContaining({ request_name: `echo ${REDACTED}` }));
    }
  });

  it("an abandoned run withholds nothing from the runs after it", () => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    start(reporter, "A", []);
    for (const name of ["B", "C", "D"]) {
      start(reporter, name, []);
      const safe = { name: `safe ${name}`, method: "GET", url: "https://h.example.test/ok", status: "error", error: `safe error ${name}`, duration: 1 };
      reporter.onRequestComplete(safe as never);
      complete(reporter, [safe]);
      expect(logfn.error).toHaveBeenCalledWith("collection_request_diagnostics", `safe error ${name}`, expect.objectContaining({ request_name: `safe ${name}` }));
    }
  });

  it("guard: a report without its own results while runs overlap does not log the mixed streamed results", () => {
    const logfn = mockLogFn();
    const reporter = logfnReporter(logfn as unknown as LogFnClient);
    start(reporter, "A", []);
    start(reporter, "B", []);
    reporter.onRequestComplete({ name: "b", method: "GET", url: "https://h.example.test/", status: "error", error: "safe error b", duration: 1 } as never);
    reporter.onComplete({ duration: 1, summary: { total: 1 } } as never);
    expect(logged(logfn)).not.toContain("safe error b");
  });
});
