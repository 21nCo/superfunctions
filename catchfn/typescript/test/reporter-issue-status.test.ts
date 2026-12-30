import { describe, expect, it, vi } from "vitest";
import { catchFn, type BrowserBugIssueStatus, type IssueStatusConfig } from "../src/reporter/index.js";
import { clientReporter, reporter } from "./reporter-helpers.js";

const pending: BrowserBugIssueStatus = { app: "test-app", reportId: "one", target: "github", state: "pending", issueId: null, issueUrl: null };
const linked: BrowserBugIssueStatus = { ...pending, state: "linked", issueId: "7", issueUrl: "https://github.com/acme/bugs/issues/7" };
const polling = (config: IssueStatusConfig) => reporter({ issueStatus: { enabled: true, intervalMs: 100, ...config } });
const never = () => new Promise<never>(() => undefined);

describe("issue status polling", () => {
  it("polls only when asked, until the issue is linked", async () => {
    const read = vi.fn<NonNullable<IssueStatusConfig["read"]>>().mockResolvedValueOnce(null).mockResolvedValueOnce(pending).mockResolvedValueOnce(linked);
    const { catcher, capture } = clientReporter({ issueStatus: { enabled: true, intervalMs: 100, read } });
    await catcher.captureBug({ title: "Accepted" });
    expect(read).not.toHaveBeenCalled();
    const onStatus = vi.fn();
    expect(await catcher.pollIssueStatus("one", { onStatus })).toEqual(linked);
    expect(onStatus.mock.calls).toEqual([[null], [pending], [linked]]);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("stops at the attempt limit with the last status, also when the caller changes its configuration", async () => {
    const read = vi.fn(async () => pending);
    const issueStatus = { enabled: true, maxAttempts: 2, intervalMs: 100, read };
    const catcher = reporter({ issueStatus });
    issueStatus.maxAttempts = 30;
    expect(await catcher.pollIssueStatus("one")).toEqual(pending);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stops at reconciliation", async () => {
    const read = vi.fn(async () => ({ ...pending, state: "reconciliation" as const }));
    expect((await polling({ read }).pollIssueStatus("one"))?.state).toBe("reconciliation");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("lets an observer change only its own copy of a status", async () => {
    const read = vi.fn(async () => linked);
    const status = await polling({ read, maxAttempts: 2 }).pollIssueStatus("one", {
      onStatus(value) {
        if (value) {
          value.state = "pending";
          value.issueUrl = "https://example.test/unverified";
        }
      },
    });
    expect(status).toEqual(linked);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops at the timeout, while reading and while waiting", async () => {
    await expect(polling({ timeoutMs: 20, read: never }).pollIssueStatus("one")).rejects.toThrow("timed out");
    const read = vi.fn(async () => pending);
    await expect(polling({ timeoutMs: 20, intervalMs: 10_000, read }).pollIssueStatus("one")).rejects.toThrow("timed out");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("returns a read error without making another attempt", async () => {
    const failure = new Error("test unavailable status service");
    const read = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(linked);
    await expect(polling({ read, maxAttempts: 2 }).pollIssueStatus("one")).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([[pending, 2], [linked, 2], [pending, 1]] as const)("ends a poll when an async observer rejects at %j with limit %i", async (status, maxAttempts) => {
    const failure = new Error("test status observer failed");
    const rejected = Promise.reject(failure);
    void rejected.catch(() => {});
    const read = vi.fn(async () => status);
    const result = polling({ read, maxAttempts }).pollIssueStatus("one", { onStatus: () => rejected });
    await expect(result).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("finishes a linked poll while a status observer is still pending", async () => {
    const read = vi.fn(async () => linked);
    await expect(polling({ read }).pollIssueStatus("one", { onStatus: never })).resolves.toEqual(linked);
  });

  it("enforces the application name limit only for WatchFn status polling", async () => {
    const endpoint = "https://example.test/ingest";
    const issueStatus = { enabled: true };
    const name = "n".repeat(201);
    expect(() => catchFn({ name, watch: { endpoint }, issueStatus })).toThrow(/200/);
    expect(() => reporter({ name: name.slice(1), watch: { endpoint }, issueStatus })).not.toThrow();
    expect(() => reporter({ name, watch: { endpoint } })).not.toThrow();
    const read = vi.fn(async () => null);
    await reporter({ name, watch: { endpoint }, issueStatus: { ...issueStatus, read, maxAttempts: 1 } }).pollIssueStatus("one");
    expect(read).toHaveBeenCalledWith({ app: name, reportId: "one" }, expect.anything());
  });

  it("stops on abort and ignores a late answer", async () => {
    let answer!: (status: BrowserBugIssueStatus) => void;
    const read = vi.fn((_reference: unknown, _options: { signal: AbortSignal }) => new Promise<BrowserBugIssueStatus>((resolve) => { answer = resolve; }));
    const onStatus = vi.fn();
    const abort = new AbortController();
    const catcher = polling({ read });
    const waiting = catcher.pollIssueStatus("one", { signal: abort.signal, onStatus });
    abort.abort();
    await expect(waiting).rejects.toThrow("canceled");
    expect(read.mock.calls[0]?.[1].signal.aborted).toBe(true);
    answer(linked);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(onStatus).not.toHaveBeenCalled();
    await expect(catcher.pollIssueStatus("one", { signal: abort.signal })).rejects.toThrow("canceled");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops with the reporter, which can poll again", async () => {
    const read = vi.fn<NonNullable<IssueStatusConfig["read"]>>().mockImplementationOnce(never).mockResolvedValue(linked);
    const catcher = polling({ read });
    const waiting = catcher.pollIssueStatus("one");
    catcher.stop();
    await expect(waiting).rejects.toThrow("canceled");
    expect(await catcher.pollIssueStatus("one")).toEqual(linked);
  });

  it.each([{ ...linked, reportId: "other" }, { ...linked, issueUrl: "javascript:alert(1)" }, { ...linked, issueUrl: "https://attacker.example/issues/7" }])("refuses the answer %j", async (answer) => {
    await expect(polling({ read: async () => answer }).pollIssueStatus("one")).rejects.toThrow();
  });

  it("does not let a reader change which report is expected", async () => {
    const read: IssueStatusConfig["read"] = async (reference) => {
      reference.reportId = "other";
      return { ...linked, reportId: "other" };
    };
    await expect(polling({ read }).pollIssueStatus("one")).rejects.toThrow("Invalid issue status response");
  });

  it("reads through the WatchFn endpoint with its key", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(linked));
    vi.stubGlobal("fetch", fetch);
    try {
      const catcher = reporter({ watch: { endpoint: "https://example.test/watch/ingest", apiKey: "test-watch-key" }, issueStatus: { enabled: true } });
      expect(await catcher.pollIssueStatus("one")).toEqual(linked);
      expect(fetch.mock.calls[0]?.[0]).toBe("https://example.test/watch/issues/status");
      expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("authorization")).toBe("Bearer test-watch-key");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([undefined, "api/issues/status"])("uses the document base for the report and status endpoint %s", async (issueStatusEndpoint) => {
    const baseURI = "https://example.test/app/";
    const fetch = vi.fn(async (url: string) => {
      const path = new URL(url, baseURI).pathname;
      if (path === "/app/api/ingest") return new Response(null, { status: 202 });
      if (path === "/app/api/issues/status") return Response.json(linked);
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("location", { href: "https://example.test/page" });
    vi.stubGlobal("document", { baseURI });
    try {
      const catcher = reporter({ watch: { endpoint: "api/ingest", issueStatusEndpoint }, issueStatus: { enabled: true, maxAttempts: 1 } });
      expect((await catcher.captureBug({ title: "Relative endpoint" })).delivery).toBe("sent");
      expect(await catcher.pollIssueStatus("one")).toEqual(linked);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks its configuration and is off by default", async () => {
    for (const issueStatus of [{ maxAttempts: 0 }, { intervalMs: 1 }, { timeoutMs: 60_001 }, { enabled: "yes" }, { read: false }, null]) {
      expect(() => catchFn({ name: "test-app", issueStatus: issueStatus as IssueStatusConfig })).toThrow();
    }
    await expect(reporter().pollIssueStatus("one")).rejects.toThrow("not enabled");
    await expect(polling({}).pollIssueStatus("one")).rejects.toThrow("unavailable");
    await expect(polling({ read: async () => null }).pollIssueStatus(" ")).rejects.toThrow("Invalid bug reference");
  });
});
