import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { CatchFnDeliveryError, UnknownDeliveryOutcomeError, catchFn, type AttachmentReference, type CatchFn, type CatchFnConfig } from "../src/reporter/index.js";
import { clientReporter, fakeWatch, reporter } from "./reporter-helpers.js";

const failed = async (delivery: Promise<unknown>): Promise<CatchFnDeliveryError> => {
  const error = await delivery.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(CatchFnDeliveryError);
  return error as CatchFnDeliveryError;
};
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const file = (id: string, dataUrl: string, more: Partial<AttachmentReference> = {}): AttachmentReference => ({ id, name: id, type: "text/plain", size: 0, dataUrl, ...more });
const base64 = (size: number, fill = 1) => `data:text/plain;base64,${Buffer.alloc(size, fill).toString("base64")}`;

describe("delivery to a WatchFn endpoint", () => {
  const quiet = { retries: 0, onError: () => undefined };

  it("documents a same-origin quickstart for the WatchFn bug report route", () => {
    const catchDocs = readFileSync(new URL("../front-door.template.md", import.meta.url), "utf8");
    const watchDocs = readFileSync(new URL("../../../watchfn/typescript/README.md", import.meta.url), "utf8");
    expect(watchDocs).toContain("`POST /ingest`");
    expect(catchDocs).toContain('watch: { endpoint: "/ingest", apiKey: () => currentWatchKey }');
    expect(catchDocs).toContain("watchfn/typescript/README.md#bug-reports-and-issue-delivery");
    expect(catchDocs).toContain("`bugReports`");
  });

  it("records only parseable POST batches at the ingest path", async () => {
    const watch = await fakeWatch(202);
    const batch = [{ report: { title: "Café" } }];
    const body = JSON.stringify(batch);
    expect((await fetch(watch.url)).status).toBe(404);
    expect((await fetch(new URL("/elsewhere", watch.url), { method: "POST", body })).status).toBe(404);
    expect((await fetch(watch.url, { method: "POST", body: "{" })).status).toBe(400);
    expect((await fetch(watch.url, { method: "POST", body })).status).toBe(202);
    expect(watch.batches).toEqual([batch]);
  });

  it("sends one bug_report envelope and reports it as sent", async () => {
    const watch = await fakeWatch(202);
    const catcher = reporter({
      appVersion: "1.2.3", sessionId: "test-session", environment: "staging", release: "r1", featureFlags: { beta: true },
      watch: { endpoint: watch.url, apiKey: "test-watch-key" },
    });
    catcher.addBreadcrumb({ type: "user", message: "clicked save" });
    const report = await catcher.captureBug({ title: "Broken", description: "Nothing happens", steps: ["Click"], severity: "high", tags: ["ui"], user: { id: "u1" }, metadata: { step: 3 } });
    expect(report.delivery).toBe("sent");
    expect(watch.authorization).toEqual(["Bearer test-watch-key"]);
    expect(watch.batches).toHaveLength(1);
    expect(watch.batches[0]).toEqual([{
      id: report.id,
      type: "bug_report",
      timestamp: new Date(report.timestamp).toISOString(),
      app: { name: "test-app", version: "1.2.3" },
      user: { id: "u1" },
      sessionId: "test-session",
      context: expect.objectContaining({
        env: "staging", release: "r1", featureFlags: { beta: true }, custom: { step: 3 },
        device: expect.objectContaining({ nodeVersion: process.version }),
        breadcrumbs: [{ type: "user", message: "clicked save", timestamp: expect.any(Number) }],
      }),
      report: { title: "Broken", description: "Nothing happens", steps: ["Click"], severity: "high", tags: ["ui"] },
    }]);
  });

  it("retries a transient failure with the same report ID and content", async () => {
    const watch = await fakeWatch(503);
    const beforeSend = vi.fn((event) => event);
    const catcher = reporter({ watch: { endpoint: watch.url, ...quiet }, beforeSend });
    const failure = await failed(catcher.captureBug({ title: "Original" }));
    expect(failure).toMatchObject({ status: 503, retryable: true });
    watch.status = 429;
    await expect(failure.retry()).rejects.toBe(failure);
    expect(failure).toMatchObject({ status: 429, message: expect.stringContaining("429"), retryable: true });
    watch.status = 202;
    const [first, second] = await Promise.all([failure.retry(), failure.retry()]);
    expect(first).toMatchObject({ id: failure.reportId, delivery: "sent" });
    expect(second).toBe(first);
    await failure.retry();
    await catcher.flush();
    expect(watch.batches).toHaveLength(3);
    expect(new Set(watch.batches.map((batch) => JSON.stringify(batch))).size).toBe(1);
    expect(beforeSend).toHaveBeenCalledTimes(1);
  });

  it.each([400, 409, 413, 422])("does not retry a report refused with HTTP %i", async (status) => {
    const watch = await fakeWatch(status);
    const onError = vi.fn();
    const failure = await failed(reporter({ watch: { endpoint: watch.url, retries: 1, retryDelayMs: 0, onError } }).captureBug({ title: "Refused" }));
    expect(failure).toMatchObject({ status, retryable: false });
    watch.status = 202;
    await expect(failure.retry()).rejects.toBe(failure);
    await expect(failure.retry()).rejects.toBe(failure);
    expect(watch.batches).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ status }));
  });

  it("reports an unknown outcome when a queued report is refused during a retry", async () => {
    const watch = await fakeWatch(503);
    const failure = await failed(reporter({ watch: { endpoint: watch.url, ...quiet } }).captureBug({ title: "Queued" }));
    watch.status = 422;
    await expect(failure.retry()).rejects.toBe(failure);
    expect(failure.retryable).toBe(false);
    expect(failure.cause).toBeInstanceOf(UnknownDeliveryOutcomeError);
    expect(failure.status).toBeUndefined();
    expect(failure.message).toBe((failure.cause as Error).message);
  });

  it("does not take the flush of an older report for the delivery of one the full queue refused", async () => {
    const watch = await fakeWatch(503);
    const catcher = reporter({ watch: { endpoint: watch.url, ...quiet, maxQueueSize: 1 } });
    const first = await failed(catcher.captureBug({ title: "First" }));
    const second = await failed(catcher.captureBug({ title: "Second" }));
    watch.status = 202;
    expect((await second.retry()).id).toBe(second.reportId);
    expect((await first.retry()).id).toBe(first.reportId);
    expect(watch.batches.map((batch) => batch.map(({ id }) => id))).toEqual([[first.reportId], [first.reportId], [second.reportId]]);
  });

  it.each([undefined, "custom-status?format=json"])("keeps WatchFn traffic (status endpoint %s) out of the evidence buffer", async (issueStatusEndpoint) => {
    const origin = "https://watch.example";
    const endpoint = "api/ingest";
    vi.stubGlobal("location", { href: `${origin}/page` });
    const requests = vi.fn(async (url: string) => new Response(null, { status: url === endpoint ? 202 : 404 }));
    vi.stubGlobal("fetch", requests);
    const catcher = reporter({
      watch: { endpoint, issueStatusEndpoint, ...quiet }, issueStatus: { enabled: true, maxAttempts: 1 },
      enableNetworkCapture: true, maxNetworkRequests: 1, network: { blockUrls: ["/ignore"] },
    });
    try {
      await fetch("/api/ingest-preview");
      await fetch("/ignore");
      const first = await catcher.captureBug({ title: "First" });
      vi.stubGlobal("location", { href: `${origin}/after/page` });
      expect(await catcher.pollIssueStatus(first.id)).toBeNull();
      const second = await catcher.captureBug({ title: "Second" });
      expect(second.networkRequests?.map(({ url }) => url)).toEqual(["/api/ingest-preview"]);
      expect(requests.mock.calls.map(([url]) => url)).toContain(`${origin}/after/${issueStatusEndpoint ?? "api/issues/status"}`);
    } finally {
      catcher.stop();
      vi.unstubAllGlobals();
    }
  });

  it("allows at most WatchFn's 64 KiB per event", () => {
    const watch = { endpoint: "https://watch.example/ingest" };
    expect(reporter({ watch }).getConfig().maxPayloadSize).toBe(65_536);
    expect(() => catchFn({ name: "test-app", maxPayloadSize: 65_537, watch })).toThrow("64 KiB");
  });

  it("keeps both canceled status requests out of evidence until their fetches settle", async () => {
    const endpoint = "https://watch.example/ingest";
    const pending: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => url.endsWith("/issues/status")
      ? new Promise<Response>((resolve) => pending.push(resolve))
      : Promise.resolve(new Response(null, { status: 202 }))));
    const catcher = reporter({ watch: { endpoint, ...quiet }, issueStatus: { enabled: true }, enableNetworkCapture: true });
    try {
      const cancel = new AbortController();
      const polls = ["one", "two"].map((id) => catcher.pollIssueStatus(id, { signal: cancel.signal }));
      expect(pending).toHaveLength(2);
      cancel.abort();
      for (const poll of polls) await expect(poll).rejects.toThrow("canceled");
      pending.shift()!(new Response(null, { status: 404 }));
      await fetch("https://watch.example/normal");
      pending.shift()!(new Response(null, { status: 404 }));
      await fetch("https://watch.example/normal-again");
      const report = await catcher.captureBug({ title: "After cancellation" });
      expect(report.networkRequests?.map(({ url }) => url)).toEqual(["https://watch.example/normal", "https://watch.example/normal-again"]);
    } finally {
      catcher.stop();
      vi.unstubAllGlobals();
    }
  });
});

describe("delivery through an injected client", () => {
  it("shares a retry with an injected client that reenters synchronously", async () => {
    let failure: CatchFnDeliveryError;
    let reentered: Promise<unknown> | undefined;
    const capture = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => {
        reentered = failure.retry();
      });
    const catcher = reporter({ watch: { client: { capture } } });
    failure = await failed(catcher.captureBug({ title: "Reentrant client" }));

    const retry = failure.retry();
    await expect(retry).resolves.toMatchObject({ delivery: "sent" });
    expect(reentered).toBe(retry);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("retries with an unchanged copy and merges the issue it returns", async () => {
    const events: unknown[] = [];
    let online = false;
    const catcher = reporter({
      watch: {
        client: {
          async capture(event) {
            events.push(structuredClone(event));
            event.report.title = "changed by the client";
            if (!online) throw new Error("offline");
            return { integration: { issueId: "one" } };
          },
        },
      },
    });
    const failure = await failed(catcher.captureBug({ title: "Injected" }));
    expect(failure.message).toBe("offline");
    online = true;
    expect(await failure.retry()).toMatchObject({ title: "Injected", integration: { issueId: "one" }, delivery: "sent" });
    expect(events[1]).toEqual(events[0]);
  });

  it("keeps a report local without a transport", async () => {
    const catcher = reporter();
    expect(catcher.hasTransport()).toBe(false);
    expect(await catcher.captureBug({ title: "Local" })).toMatchObject({ severity: "medium", delivery: "local" });
  });

  it("does not present a preparation error as a delivery failure", async () => {
    const catcher = reporter({ beforeSend: () => { throw new Error("hook failed"); } });
    const error = await catcher.captureBug({ title: "Hook" }).catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(CatchFnDeliveryError);
    expect(error).toMatchObject({ message: "hook failed" });
  });
});

describe("what is not sent", () => {
  const card = "4111 1111 1111 1111";
  const cases: Array<[string, Partial<CatchFnConfig>, string]> = [
    ["a hook drops", { beforeSend: () => null }, "Broken"],
    ["a string pattern ignores", { ignorePatterns: ["ResizeObserver"] }, "ResizeObserver loop"],
    ["a stateful regular expression ignores", { ignorePatterns: [/broken/gi] }, "Broken"],
    ["a pattern ignores by a value redaction hides", { ignorePatterns: [card] }, `Card ${card}`],
    ["a hook makes match a pattern", { ignorePatterns: [card], beforeSend: (event) => ({ ...event, description: card }) }, "Broken"],
  ];
  it.each(cases)("a report that %s, nor its attachments", async (_name, config, title) => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/f" }));
    const { catcher, capture } = clientReporter({ ...config, reporter: { maxInlineBytes: 1 }, uploadAttachment });
    const later = vi.fn((event) => event);
    catcher.beforeSend(later);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await catcher.captureBug({ title, attachments: [file("f", base64(3))] })).delivery).toBe("dropped");
    }
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(later).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("an invalid report or hook result", async () => {
    const { catcher, capture } = clientReporter({ beforeSend: (event) => ({ ...event, title: " " }) });
    await expect(catcher.captureBug({ title: " " })).rejects.toThrow("title");
    await expect(catcher.captureBug({ title: "x", severity: "urgent" as "high" })).rejects.toThrow("severity");
    await expect(catcher.captureBug({ title: "x" })).rejects.toThrow("beforeSend returned an invalid bug report");
    expect(capture).not.toHaveBeenCalled();
  });
});

describe("hooks and context", () => {
  it("runs hooks in order and honours the include options and clear()", async () => {
    const { catcher, sent } = clientReporter({ enableConsoleCapture: true, enableNetworkCapture: true, beforeSend: (event) => ({ ...event, tags: ["one"] }) });
    catcher.beforeSend((event) => ({ ...event, tags: [...(event.tags ?? []), "two"] }));
    catcher.addBreadcrumb({ type: "custom", message: "old" });
    catcher.clear();
    await catcher.captureBug({ title: "Hooks", includeConsoleLogs: false, includeNetworkLogs: false });
    expect(sent().report.tags).toEqual(["one", "two"]);
    expect(sent().context).toMatchObject({ breadcrumbs: [] });
    expect(sent().context).not.toHaveProperty("console");
    expect(sent().context).not.toHaveProperty("networkLogs");
  });

  it("restores the console and fetch on stop()", () => {
    const before = [console.info, globalThis.fetch];
    const catcher: CatchFn = reporter({ enableConsoleCapture: true, enableNetworkCapture: true });
    expect(console.info).not.toBe(before[0]);
    catcher.stop();
    expect([console.info, globalThis.fetch]).toEqual(before);
  });

  it("leaves nothing patched when the configuration is invalid", () => {
    const before = console.info;
    expect(() => catchFn({ name: "test-app", enableConsoleCapture: true, enableNetworkCapture: true, maxNetworkRequests: -1 })).toThrow(RangeError);
    expect(console.info).toBe(before);
    expect(() => catchFn({ name: " " })).toThrow("name");
  });

  it("restores console, fetch and XHR open when XHR send cannot be patched", () => {
    const consoleInfo = console.info;
    const fetch = globalThis.fetch;
    class StubXhr {
      open() {}
      send() {}
    }
    const open = StubXhr.prototype.open;
    Object.defineProperty(StubXhr.prototype, "send", { writable: false });
    vi.stubGlobal("XMLHttpRequest", StubXhr);
    try {
      expect(() => catchFn({ name: "test-app", enableConsoleCapture: true, enableNetworkCapture: true })).toThrow(TypeError);
      expect([console.info, globalThis.fetch, StubXhr.prototype.open]).toEqual([consoleInfo, fetch, open]);
    } finally {
      console.info = consoleInfo;
      globalThis.fetch = fetch;
      vi.unstubAllGlobals();
    }
  });

  it("restores fetch when its setter installs the wrapper and throws", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
    const original = globalThis.fetch;
    const failure = new Error("test fetch setter failed");
    let installed = original;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      get: () => installed,
      set(value: typeof fetch) {
        installed = value;
        if (value !== original) throw failure;
      },
    });
    try {
      expect(() => catchFn({ name: "test-app", enableNetworkCapture: true })).toThrow(failure);
      expect(globalThis.fetch).toBe(original);
    } finally {
      Object.defineProperty(globalThis, "fetch", descriptor);
    }
  });

  it("removes the oldest context first until the envelope fits", async () => {
    const { catcher, sent } = clientReporter({ maxPayloadSize: 8000, maxBreadcrumbs: 200, featureFlags: { padding: "p".repeat(3000) } });
    const messages = Array.from({ length: 200 }, (_, index) => `crumb ${index} ${"é".repeat(40)}`);
    for (const message of messages) catcher.addBreadcrumb({ type: "custom", message });
    await catcher.captureBug({ title: "Trim" });
    expect(bytes(sent())).toBeLessThanOrEqual(8000);
    const crumbs = sent().context.breadcrumbs as Array<{ message: string }>;
    expect(crumbs.length).toBeGreaterThan(0);
    expect(crumbs.length).toBeLessThan(messages.length);
    expect(crumbs.map(({ message }) => message)).toEqual(messages.slice(-crumbs.length));
  });

  it("keeps a long report whole, and refuses one that cannot fit instead of cutting it", async () => {
    const { catcher, sent, capture } = clientReporter({ maxPayloadSize: 50_000 });
    const description = "d".repeat(30_000);
    await catcher.captureBug({ title: "Long", description });
    expect(sent().report.description).toBe(description);
    await expect(catcher.captureBug({ title: "Too long", description: description.repeat(2) })).rejects.toThrow("maxPayloadSize");
    expect(capture).toHaveBeenCalledTimes(1);
  });
});

describe("issue destination", () => {
  it("sends the default or the report's own hint", async () => {
    const { catcher, sent } = clientReporter({ integration: { target: "github", project: "acme/bugs" } });
    await catcher.captureBug({ title: "Default" });
    await catcher.captureBug({ title: "Own", integration: { target: "linear", project: "team-one" } });
    expect([sent(0).integration, sent(1).integration]).toEqual([{ target: "github", project: "acme/bugs" }, { target: "linear", project: "team-one" }]);
  });

  it.each([
    { target: "discord" }, { project: " " }, { target: "github", token: "test-provider-token" }, { issueId: "forged" }, null,
    { target: "github", project: "acme/bugs " }, { target: "github", project: "team-one" }, { target: "linear", project: "acme/bugs" },
  ])("refuses %j", async (hint) => {
    const integration = hint as CatchFnConfig["integration"];
    expect(() => catchFn({ name: "test-app", integration })).toThrow("integration hint");
    const { catcher, capture } = clientReporter();
    await expect(catcher.captureBug({ title: "Invalid", integration })).rejects.toThrow("integration hint");
    expect(capture).not.toHaveBeenCalled();
  });

  it.each([
    { target: "github", project: "acme/bugs", issueId: "forged" },
    { target: "github", project: "acme/bugs " },
    null,
  ] as const)("refuses an invalid integration hint %j from a hook before upload or delivery", async (integration) => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/f" }));
    const { catcher, capture } = clientReporter({
      beforeSend: (event) => ({ ...event, integration: integration as CatchFnConfig["integration"] }),
      reporter: { maxInlineBytes: 1 }, uploadAttachment,
    });
    await expect(catcher.captureBug({ title: "Invalid hint", attachments: [file("a", "data:,one")] })).rejects.toThrow("integration hint");
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it.each([
    { target: "linear", project: "00000000-0000-4000-8000-000000000001" },
    { target: "linear", project: "1111111111111111" },
    { target: "github", project: "acme/1111-1111-1111-1111" },
  ] as const)("sends %j unchanged, configured, given or set by a hook", async (integration) => {
    const seen = vi.fn((event) => event);
    const configured = clientReporter({ integration, beforeSend: seen });
    await configured.catcher.captureBug({ title: "Configured" });
    const plain = clientReporter();
    await plain.catcher.captureBug({ title: "Given", integration });
    const hooked = clientReporter({ beforeSend: (event) => ({ ...event, integration }) });
    hooked.catcher.beforeSend(seen);
    await hooked.catcher.captureBug({ title: "Hook" });
    for (const { sent } of [configured, plain, hooked]) expect(sent().integration).toEqual(integration);
    expect(seen.mock.calls.map(([event]) => event.integration)).toEqual([integration, integration]);
  });

  const target = "linear" as const;
  it.each([
    ["a non-enumerable project", Object.defineProperty({ target }, "project", { value: "private-team" }), { target }],
    ["an inherited project", Object.assign(Object.create({ project: "private-team" }), { target }), { target }],
    ["an inherited target", Object.assign(Object.create({ target }), { project: "team-one" }), { project: "team-one" }],
    ["an extra undefined key", { target, issueId: undefined }, { target }],
  ])("sends only the own fields that hold something from a hook's hint with %s", async (_case, integration, expected) => {
    const { catcher, sent } = clientReporter({ beforeSend: (event) => ({ ...event, integration }) });
    await catcher.captureBug({ title: "Own fields" });
    expect(sent().integration).toStrictEqual(expected);
  });

  it.each<{
    source: string;
    config?: Partial<CatchFnConfig>;
    integration?: CatchFnConfig["integration"];
  }>([
    { source: "a prototype-free hook hint", config: { beforeSend: (event) => ({ ...event, integration: { __proto__: null, target } }) } },
    { source: "an ordinary hook hint", config: { beforeSend: (event) => ({ ...event, integration: { target } }) } },
    { source: "a configured hint", config: { integration: { target } } },
    { source: "a per-report hint", integration: { target } },
  ])("omits a page's project on Object.prototype when sending $source", async ({ config, integration }) => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "project");
    Object.defineProperty(Object.prototype, "project", { value: "page-project", configurable: true, writable: true });
    let sentHint: CatchFnConfig["integration"];
    try {
      const { catcher, sent } = clientReporter(config);
      await catcher.captureBug({ title: "Target-only hint", integration });
      sentHint = sent().integration;
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "project", previous);
      else Reflect.deleteProperty(Object.prototype, "project");
    }
    expect(sentHint).toStrictEqual({ target });
  });

  it("refuses a hook's invalid hint that masking would make valid, before the next hook or an upload", async () => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/f" }));
    const later = vi.fn((event) => event);
    const { catcher, capture } = clientReporter({
      beforeSend: (event) => ({ ...event, integration: { target: "github", project: "acme/1111 1111 1111 1111" } }),
      reporter: { maxInlineBytes: 1 }, uploadAttachment,
    });
    catcher.beforeSend(later);
    await expect(catcher.captureBug({ title: "Masked hint", attachments: [file("a", "data:,one")] })).rejects.toThrow("integration hint");
    for (const call of [later, uploadAttachment, capture]) expect(call).not.toHaveBeenCalled();
  });

  it.each(["target", "project", "integration"])("refuses a sensitive routing field (%s) without changing the destination", async (field) => {
    const { catcher, capture } = clientReporter({
      integration: { target: "github", project: "acme/bugs" }, sensitiveFields: [`^${field}$`],
    });
    await expect(catcher.captureBug({ title: "Private issue routing" })).rejects.toThrow("sensitive routing field");
    expect(capture).not.toHaveBeenCalled();
  });
});

describe("attachments", () => {
  it.each([
    ["data:application/octet-stream,%FF#preview", 1],
    ["data:text/plain;base64,YWJj#top", 3],
    ["data:application/octet-stream;base64,%2Bw%3D%3D", 1],
    ["data:text/plain;charset=utf-8;base64,aGVsbG8=", 5],
    ["data:text/plain,a\nb", 2],
    ["data:text/plain;\u00a0base64,YQ==", 4],
    ["data:text/plain;  BASE64,YQ==", 1],
    ["data:text/plain,100%", 4],
    [`\u0000 data:,${" ".repeat(12_000)}a \u001f`, 12_001],
  ])("decodes %j as a browser does", async (dataUrl, size) => {
    const { catcher, sent } = clientReporter();
    await catcher.captureBug({ title: "Inline", attachments: [file("a", dataUrl)] });
    expect(sent().attachments).toEqual([file("a", dataUrl, { size })]);
  });

  it("uploads data over the inline limit and sends its URL instead", async () => {
    const uploadAttachment = vi.fn(async (blob: Blob) => ({ url: `https://files.example/${blob.size}/${blob.type}` }));
    const { catcher, sent } = clientReporter({ reporter: { maxInlineBytes: 1 }, uploadAttachment });
    await catcher.captureBug({ title: "Upload", attachments: [file("a", base64(3))] });
    expect(sent().attachments).toEqual([{ id: "a", name: "a", type: "text/plain", size: 3, url: "https://files.example/3/text/plain" }]);
  });

  it("uploads data whose encoded form does not fit the payload", async () => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/f" }));
    const { catcher, sent } = clientReporter({ maxPayloadSize: 65_536, uploadAttachment });
    await catcher.captureBug({ title: "Large", attachments: [file("a", base64(50 * 1024))] });
    expect(sent().attachments?.[0]).not.toHaveProperty("dataUrl");
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("budgets multibyte inline data by its UTF-8 length", async () => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/f" }));
    const { catcher, sent } = clientReporter({ maxPayloadSize: 4000, uploadAttachment });
    await catcher.captureBug({ title: "UTF-8 budget", attachments: [file("a", `data:,${"é".repeat(2300)}`)] });
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    expect(sent().attachments?.[0]).toMatchObject({ size: 4600, url: "https://files.example/f" });
  });

  it("uploads inline data that exceeds the budget after JSON escaping", async () => {
    const url = "https://files.example/f";
    const uploadAttachment = vi.fn(async () => ({ url }));
    const { catcher, sent } = clientReporter({ maxPayloadSize: 4000, uploadAttachment });
    const large = file("large", `data:text/plain,${"\\".repeat(2000)}`);
    const small = file("small", `data:,${"a".repeat(500)}`);
    const report = await catcher.captureBug({ title: "JSON budget", attachments: [large, small] });

    expect(report.delivery).toBe("sent");
    expect(uploadAttachment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ size: 2000 }), expect.objectContaining({ id: "large" }));
    expect(sent().attachments).toEqual([
      { id: "large", name: "large", type: "text/plain", size: 2000, url },
      { ...small, size: 500 },
    ]);
  });

  it("makes room for a long upload URL, keeping the submitted order", async () => {
    const uploadAttachment = vi.fn(async (_blob: Blob, { id }: Pick<AttachmentReference, "id">) => ({ url: `https://files.example/${id === "large" ? "l".repeat(9000) : "s"}` }));
    const { catcher, sent } = clientReporter({ maxPayloadSize: 12_000, reporter: { maxInlineBytes: 3000 }, uploadAttachment });
    await catcher.captureBug({ title: "Order", attachments: [file("small", base64(2900)), file("large", base64(3100))] });
    expect(sent().attachments?.map(({ id, dataUrl }) => [id, dataUrl])).toEqual([["small", undefined], ["large", undefined]]);
    expect(bytes(sent())).toBeLessThanOrEqual(12_000);
  });

  it("includes all serialized upload fields in the attachment budget", async () => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/a" }));
    const config = { reporter: { maxInlineBytes: 100 }, uploadAttachment };
    const attachments = [
      ...Array.from({ length: 60 }, (_, index) => file(`forced-${index}`, base64(101))),
      file("candidate", base64(100)),
    ];
    const report = { title: "Many uploads", attachments };
    const roomy = clientReporter(config);
    await roomy.catcher.captureBug(report);
    const maxPayloadSize = bytes(roomy.sent()) - 64;
    uploadAttachment.mockClear();

    const { catcher, sent } = clientReporter({ ...config, maxPayloadSize });
    await catcher.captureBug(report);
    expect(uploadAttachment).toHaveBeenCalledTimes(attachments.length);
    expect(sent().attachments?.at(-1)).not.toHaveProperty("dataUrl");
    expect(bytes(sent())).toBeLessThanOrEqual(maxPayloadSize);
  });

  it("refuses a report whose title alone exceeds the limit before uploading", async () => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/a" }));
    const { catcher, capture } = clientReporter({ maxPayloadSize: 2000, reporter: { maxInlineBytes: 1 }, uploadAttachment });
    await expect(catcher.captureBug({ title: "t".repeat(2000), attachments: [file("a", base64(3))] })).rejects.toThrow("maxPayloadSize");
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it.each([{}, { url: "" }, { url: "   " }, { url: null }, { url: "ftp://files.example/f" }, { url: `https://${["user", "test-value"].join(":")}@files.example/f` }])(
    "stops at an unusable upload answer: %j", async (answer) => {
      const uploadAttachment = vi.fn(async () => answer as { url: string });
      const { catcher, capture } = clientReporter({ reporter: { maxInlineBytes: 1 }, uploadAttachment });
      await expect(catcher.captureBug({ title: "Upload", attachments: [file("a", base64(3)), file("b", base64(3))] })).rejects.toThrow(/URL/);
      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(capture).not.toHaveBeenCalled();
    });

  it("checks existing references and data before the first upload", async () => {
    const uploadAttachment = vi.fn(async () => ({ url: "https://files.example/f" }));
    const { catcher } = clientReporter({ uploadAttachment });
    const large = file("large", base64(70_000));
    await expect(catcher.captureBug({ title: "Ref", attachments: [large, { ...file("r", "data:text/plain,x"), url: "ftp://files.example/r" }] })).rejects.toThrow("HTTP(S)");
    for (const dataUrl of ["https://files.example/f", "data:text/plain", "data:text/plain;base64,*", "data:text/plain;base64,%EF%BB%BFYQ=="]) {
      await expect(catcher.captureBug({ title: "Data", attachments: [large, file("d", dataUrl)] })).rejects.toThrow("Invalid attachment data URL");
    }
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it("refuses large data without an uploader", async () => {
    await expect(clientReporter().catcher.captureBug({ title: "Large", attachments: [file("a", base64(70_000))] })).rejects.toThrow("configure uploadAttachment");
  });
});
