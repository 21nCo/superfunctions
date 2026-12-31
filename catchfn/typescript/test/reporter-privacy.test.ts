import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { clientReporter } from "./reporter-helpers.js";
import type { AttachmentReference, BugReportEvent, ReportedAttachmentReference } from "../src/reporter/index.js";

const HIDDEN = "test-private-value";
const withUser = (start: string, host: string) => [start, "//user:", HIDDEN, "@", host].join("");

/** The envelope sent for a report with this metadata. */
async function custom(metadata: Record<string, unknown>, sensitiveFields: string[] = []) {
  const { catcher, sent } = clientReporter({ sensitiveFields });
  await catcher.captureBug({ title: "Privacy", metadata });
  return sent().context.custom as Record<string, any>;
}

describe("reporter privacy", () => {
  it("never sends a console argument, whether captured or added by a hook", async () => {
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { catcher, sent } = clientReporter({
        enableConsoleCapture: true,
        beforeSend: (event) => ({ ...event, consoleLogs: [...(event.consoleLogs ?? []), { level: "info", argumentCount: 1, timestamp: 5, args: [HIDDEN] } as never] }),
      });
      console.warn(HIDDEN, { nested: HIDDEN });
      const report = await catcher.captureBug({ title: "Console" });
      expect(sent().context.console).toEqual([{ level: "warn", argumentCount: 2, ts: expect.any(Number) }, { level: "info", argumentCount: 1, ts: 5 }]);
      expect(JSON.stringify([sent(), report])).not.toContain(HIDDEN);
    } finally {
      quiet.mockRestore();
    }
  });

  it("redacts report fields, before and after hooks", async () => {
    const card = "4111 1111 1111 1111";
    const seen: string[] = [];
    const { catcher, sent } = clientReporter({
      beforeSend: (event) => {
        seen.push(JSON.stringify(event));
        return { ...event, metadata: { ...event.metadata, password: HIDDEN }, tags: [card] };
      },
    });
    catcher.addBreadcrumb({ type: "custom", message: card, data: { apiKey: HIDDEN } });
    await catcher.captureBug({ title: card, description: card, steps: [card], user: { id: "u1", authToken: HIDDEN }, metadata: { secret: HIDDEN, kept: true } });
    for (const text of [...seen, JSON.stringify(sent())]) {
      expect(text).not.toContain(HIDDEN);
      expect(text).not.toContain("4111");
    }
    expect(sent()).toMatchObject({ user: { id: "u1", authToken: "[REDACTED]" }, context: { custom: { password: "[REDACTED]", kept: true } } });
  });

  it("redacts one hook's output before passing it to the next", async () => {
    const { catcher } = clientReporter({ beforeSend: (event) => ({ ...event, metadata: { authorization: HIDDEN } }) });
    const read = vi.fn((event) => event);
    catcher.beforeSend(read);
    await catcher.captureBug({ title: "Chained hooks" });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ metadata: { authorization: "[REDACTED]" } }));
  });

  it("uses the generated report ID even when a hook supplies another one", async () => {
    let id: string | undefined;
    const { catcher, sent } = clientReporter({
      beforeSend: (event) => {
        id = event.id;
        return { ...event, id: [4111, 1111, 1111, 1111].join("") };
      },
    });
    const report = await catcher.captureBug({ title: "Report identity" });
    expect(id).toMatch(/^bug_/);
    expect(report.id).toBe(id);
    expect(sent().id).toBe(id);
  });

  it("redacts hook-provided array entries even if the array supplies its own map", async () => {
    const entries = [{ url: "/injected", method: "GET", timestamp: 1, requestHeaders: { Authorization: HIDDEN } }];
    const networkRequests = Object.assign(entries, { map: () => entries });
    const { catcher, sent } = clientReporter({ beforeSend: (event) => ({ ...event, networkRequests }) });
    await catcher.captureBug({ title: "Custom array" });
    expect(sent().context.networkLogs).toMatchObject([{ requestHeaders: { Authorization: "[REDACTED]" } }]);
    expect(JSON.stringify(sent())).not.toContain(HIDDEN);
  });

  it("copies a hook's lists by index when they supply their own iterator", async () => {
    const list = <T,>(...entries: T[]): T[] => Object.assign(entries, { [Symbol.iterator]: () => [][Symbol.iterator]() });
    const { catcher, sent } = clientReporter({
      beforeSend: (event) => ({ ...event, tags: list("one", "two"), steps: list("open"), networkRequests: list({ url: "/a", method: "GET", timestamp: 1, requestHeaders: { Authorization: HIDDEN } }) }),
    });
    await catcher.captureBug({ title: "Own iterator" });
    expect(sent().report).toMatchObject({ tags: ["one", "two"], steps: ["open"] });
    expect(sent().context.networkLogs).toMatchObject([{ url: "/a", requestHeaders: { Authorization: "[REDACTED]" } }]);
  });

  it.each([
    `/api?TOKEN=${HIDDEN}&ok=1`,
    `../api?token=${HIDDEN}`,
    `?%74oken=${HIDDEN}`,
    withUser("", `example.test/api?key=${HIDDEN}`),
    `/api#access_token=${HIDDEN}`,
    `/api#%74oken=${HIDDEN}`,
    `/api#token%=${HIDDEN}`,
    withUser("https:", `[invalid/?token=${HIDDEN}`),
    `https://example.test/cb?refresh_token=${HIDDEN}&ok=1`,
    `https://example.test/cb?privateFlag=${HIDDEN}`,
    `/page#privateFlag=${HIDDEN}`,
    `https://example.test/#/callback?privateFlag=${HIDDEN}`,
    withUser("\u0000https:", "example.test/path"),
    withUser("ht\ttps:", "example.test/path"),
    withUser(" \nhttps:", "example.test/path?token=x"),
  ])("redacts the URL %j wherever it is reported", async (url) => {
    const { catcher, sent } = clientReporter({
      sensitiveFields: ["privateFlag"],
      beforeSend: (event) => ({ ...event, networkRequests: [{ url, method: "GET", timestamp: 1 }] }),
    });
    await catcher.captureBug({ title: "URL", metadata: { pageUrl: url, nested: { links: [{ href: url }] }, urls: [url] } });
    expect(sent().context).toMatchObject({ networkLogs: [{ method: "GET" }], custom: { nested: { links: [{ href: expect.any(String) }] } } });
    expect(JSON.stringify(sent())).not.toContain(HIDDEN);
    expect(JSON.stringify(sent())).not.toContain("catchfn.invalid");
  });

  it("keeps URLs with nothing to hide", async () => {
    for (const url of ["https://example.test/page?debug", "/path?x=a%20b", "/page#section-2", "[UNREAD_URL]"]) expect((await custom({ url })).url).toBe(url);
  });

  it("masks card numbers in page, metadata and network URLs", async () => {
    const card = [4111, 1111, 1111, 1111].join("");
    const url = `https://example.test/${card}?tab=1`;
    vi.stubGlobal("location", { href: url });
    try {
      const { catcher, sent } = clientReporter({
        beforeSend: (event) => ({ ...event, networkRequests: [{ url, method: "GET", timestamp: 1 }] }),
      });
      await catcher.captureBug({ title: "Card URLs", metadata: { pageUrl: url, nested: { href: url } } });
      const masked = "https://example.test/XXXX-XXXX-XXXX-XXXX?tab=1";
      expect(sent().context).toMatchObject({ url: masked, networkLogs: [{ url: masked }], custom: { pageUrl: masked, nested: { href: masked } } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe.each(["+", "%20", "%2D", "%2d"])("card groups in a URL separated by %s", (separator) => {
    const card = Array(4).fill("1111").join(separator);
    const mask = "XXXX-XXXX-XXXX-XXXX";

    it.each([
      [`https://example.test/pay/${card}/done`, `https://example.test/pay/${mask}/done`],
      [`https://example.test/pay?q=${card}&tab=1`, `https://example.test/pay?q=${mask}&tab=1`],
      [`https://example.test/pay?q=card%20${card}`, `https://example.test/pay?q=card%20${mask}`],
      [`https://example.test/pay#${card}`, `https://example.test/pay#${mask}`],
      [`/pay/${card}?q=${card}#${card}`, `/pay/${mask}?q=${mask}#${mask}`],
    ])("masks %s wherever it is reported", async (url, masked) => {
      vi.stubGlobal("location", { href: url });
      try {
        const later = vi.fn((event) => event);
        const { catcher, sent } = clientReporter({
          beforeSend: (event) => {
            expect(event.url).toBe(masked);
            return { ...event, url, networkRequests: [{ url, method: "GET", timestamp: 1 }] };
          },
        });
        catcher.beforeSend(later);
        await catcher.captureBug({ title: "Card URLs", metadata: { pageUrl: url, nested: { href: url } } });
        expect(later).toHaveBeenCalledWith(expect.objectContaining({ url: masked }));
        expect(sent().context).toMatchObject({ url: masked, networkLogs: [{ url: masked }], custom: { pageUrl: masked, nested: { href: masked } } });
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it.each([
    ["%31%31%31%31", "%2D"],
    ["11%311", "%2D"],
    ["11%311", "%09"],
    ["%31%31%31%31", "%0d"],
    ["11%311", "%C2%A0"],
  ])(
    "masks encoded card digits while leaving other escapes in place (%s, %s)", async (group, separator) => {
      const card = Array(4).fill(group).join(separator);
      const url = `/pay/${card}?q=card%20${card}&safe=%31%2F#${card}`;
      const masked = url.replaceAll(card, "XXXX-XXXX-XXXX-XXXX");
      const { catcher, sent } = clientReporter();
      await catcher.captureBug({ title: "Encoded card", metadata: { pageUrl: url } });
      expect(sent().context.custom).toEqual({ pageUrl: masked });
    },
  );

  it.each([["^ts$", "^durationMs$"], ["^timestamp$", "^duration$"]])(
    "omits timing evidence when privacy rules name %s and %s", async (consoleField, networkField) => {
      const { catcher, sent } = clientReporter({
        sensitiveFields: [consoleField, networkField],
        beforeSend: (event) => ({
          ...event,
          consoleLogs: [{ level: "info", argumentCount: 1, timestamp: 123 }],
          networkRequests: [{ url: "/request", method: "GET", timestamp: 456, duration: 789 }],
        }),
      });
      const received = vi.fn((event: BugReportEvent) => event);
      catcher.beforeSend(received);
      const report = await catcher.captureBug({ title: "Timing" });
      for (const redacted of [received.mock.calls[0]![0], report]) {
        expect(redacted.consoleLogs).toEqual([{ level: "info", argumentCount: 1 }]);
        expect(redacted.networkRequests?.[0]).not.toHaveProperty("duration");
        if (consoleField === "^timestamp$") expect(redacted.networkRequests?.[0]).not.toHaveProperty("timestamp");
      }
      expect(sent().timestamp).toMatch(/^\d{4}-/);
      expect(sent().context.console).toEqual([{ level: "info", argumentCount: 1 }]);
      expect(sent().context.networkLogs).toEqual([expect.objectContaining({ method: "GET" })]);
      const [request] = sent().context.networkLogs as object[];
      expect(request).not.toHaveProperty("duration");
      expect(request).not.toHaveProperty("durationMs");
    },
  );

  it.each(["/safe", undefined])("lets an async hook set the captured page URL to %s", async (url) => {
    vi.stubGlobal("location", { href: "https://example.test/original" });
    vi.stubGlobal("navigator", { language: "en" });
    vi.stubGlobal("window", { innerWidth: 640, innerHeight: 480, devicePixelRatio: 1 });
    try {
      const featureFlags = { preview: false };
      const { catcher, sent } = clientReporter({
        featureFlags,
        beforeSend: async (event) => {
          await Promise.resolve();
          expect(event).toHaveProperty("url", "https://example.test/original");
          vi.stubGlobal("location", { href: `https://example.test/${HIDDEN}` });
          vi.stubGlobal("navigator", { language: "fr" });
          vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768, devicePixelRatio: 2 });
          featureFlags.preview = true;
          return { ...event, url };
        },
      });
      await catcher.captureBug({ title: "Page snapshot" });
      expect(sent().context).toMatchObject({ locale: "en", viewport: { width: 640, height: 480, dpr: 1 }, featureFlags: { preview: false } });
      expect(sent().context.url).toBe(url);
      expect(JSON.stringify(sent())).not.toContain(HIDDEN);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("masks configured app version and session ID when their field names match", async () => {
    const { catcher, sent } = clientReporter({ appVersion: HIDDEN, sessionId: HIDDEN, sensitiveFields: ["^appVersion$", "^sessionId$"] });
    await catcher.captureBug({ title: "Identifiers" });
    expect(sent()).toMatchObject({ app: { name: "test-app", version: "[REDACTED]" }, sessionId: "[REDACTED]" });
    expect(JSON.stringify(sent())).not.toContain(HIDDEN);
  });

  it.each(["", " \t"])("generates an accepted session ID when configured with %j", async (sessionId) => {
    const { catcher, sent } = clientReporter({ sessionId });
    await catcher.captureBug({ title: "Session fallback" });
    expect(sent().sessionId).toMatch(/^session_/);
  });

  it("redacts the page URL", async () => {
    vi.stubGlobal("location", { href: ["https://example.test/", `?token=${HIDDEN}&tab=1#privateFlag=${HIDDEN}`].join("") });
    try {
      const { catcher, sent } = clientReporter({ sensitiveFields: ["privateFlag"], featureFlags: { privateFlag: HIDDEN, open: true } });
      await catcher.captureBug({ title: "Page" });
      expect(sent().context.url).toContain("tab=1");
      expect(sent().context.featureFlags).toEqual({ privateFlag: "[REDACTED]", open: true });
      expect(JSON.stringify(sent())).not.toContain(HIDDEN);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("redacts and filters captured request headers and those a hook adds", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("ok", { headers: { "x-auth-token": HIDDEN } })) as typeof fetch;
    try {
      const headers = { Cookie: HIDDEN, Authorization: HIDDEN, "x-csrf-token": HIDDEN, "x-blocked": HIDDEN, accept: "*/*", Referer: `https://example.test/?privateFlag=${HIDDEN}&open=1` };
      const { catcher, sent } = clientReporter({
        enableNetworkCapture: true,
        sensitiveFields: ["^privateFlag$"],
        network: { blockedHeaders: ["X-Blocked"] },
        beforeSend: (event) => ({ ...event, networkRequests: [...(event.networkRequests ?? []), { url: "/hook", method: "GET", timestamp: 1, requestHeaders: headers, responseHeaders: { "Set-Cookie": HIDDEN } }] }),
      });
      await fetch(`/api?token=${HIDDEN}&safe=1`, { headers });
      await catcher.captureBug({ title: "Headers" });
      expect(JSON.stringify(sent())).not.toContain(HIDDEN);
      const logs = sent().context.networkLogs as Array<{ url: string; requestHeaders: Record<string, string>; durationMs?: number }>;
      expect(logs.map(({ requestHeaders }) => requestHeaders.accept)).toEqual(["*/*", "*/*"]);
      expect(logs.map(({ requestHeaders }) => Object.entries(requestHeaders).find(([name]) => name.toLowerCase() === "referer")?.[1])).toEqual([
        expect.stringContaining("open=1"), expect.stringContaining("open=1"),
      ]);
      expect(logs[0]).toMatchObject({ status: 200, durationMs: expect.any(Number) });
      expect(logs[0]?.url).toContain("safe=1");
      expect(JSON.stringify(logs)).not.toMatch(/x-blocked/i);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("sends attachment URLs and data unchanged, but redacts their other fields and URLs elsewhere", async () => {
    const url = ["https://files.example/a.png", `?X-Amz-Security-Token=${HIDDEN}`].join("");
    const dataUrl = "data:text/plain;base64,4111111111111111";
    const attachment = { id: "a", name: "4111111111111111", type: "text/plain", size: 12, url, dataUrl, annotationScene: { password: HIDDEN } };
    const { catcher, sent } = clientReporter();
    await catcher.captureBug({ title: "Attachment", attachments: [attachment], metadata: { attachments: [{ url }] } });
    expect(sent().attachments).toEqual([{ ...attachment, name: "XXXX-XXXX-XXXX-XXXX", annotationScene: { password: "[REDACTED]" } }]);
    expect(JSON.stringify(sent().context)).not.toContain(HIDDEN);
  });

  it.each([false, true])("isolates uploader metadata and applies the URL rule (sensitive: %s)", async (sensitive) => {
    const url = `https://files.example/${HIDDEN}`;
    const annotationScene = { shape: { label: "safe" } };
    const { catcher, sent } = clientReporter({
      sensitiveFields: sensitive ? ["^url$"] : [],
      reporter: { maxInlineBytes: 1 },
      uploadAttachment: async (_blob, attachment) => {
        (attachment.annotationScene as typeof annotationScene).shape.label = HIDDEN;
        return { url };
      },
    });
    const attachment: AttachmentReference = { id: "a", name: "n", type: "text/plain", size: 2, dataUrl: "data:,ok", annotationScene };
    await catcher.captureBug({ title: "Upload", attachments: [attachment] });
    expect(sent().attachments?.[0]?.url).toBe(sensitive ? undefined : url);
    expect(sent().attachments?.[0]?.annotationScene).toEqual(annotationScene);
    expect(sent().attachments?.[0]).not.toHaveProperty("dataUrl");
  });

  it("omits sensitive sizes from both attachment callbacks", async () => {
    const { catcher } = clientReporter({
      sensitiveFields: ["^size$"],
      reporter: { maxInlineBytes: 1 },
      beforeSend: (event) => {
        const attachment = event.attachments![0]!;
        expectTypeOf(attachment.size).toEqualTypeOf<number | undefined>();
        expect(attachment).not.toHaveProperty("size");
        return event;
      },
      uploadAttachment: async (_blob, attachment) => {
        expectTypeOf(attachment.size).toEqualTypeOf<number | undefined>();
        expect(attachment).not.toHaveProperty("size");
        return { url: "https://files.example/f" };
      },
    });
    await catcher.captureBug({ title: "Upload", attachments: [{ id: "a", name: "n", type: "text/plain", size: 2, dataUrl: "data:,ok" }] });
  });

  it.each([false, true])("refuses credentialed attachment URLs before the next hook (added by hook: %s)", async (fromHook) => {
    const attachments = [{ id: "a", name: "a", type: "text/plain", size: 1, url: withUser("https:", "files.example/a") }];
    const later = vi.fn((event) => event);
    const { catcher, capture } = clientReporter();
    if (fromHook) catcher.beforeSend((event) => ({ ...event, attachments }));
    catcher.beforeSend(later);
    await expect(catcher.captureBug({ title: "Attachment URL", attachments: fromHook ? undefined : attachments })).rejects.toThrow("without credentials");
    expect(later).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the decoded size private (uploaded: %s)", async (uploaded) => {
    const uploadAttachment = vi.fn(async (_blob: Blob, _metadata: ReportedAttachmentReference) => ({ url: "https://files.example/a" }));
    const { catcher, sent } = clientReporter({ sensitiveFields: ["^size$"], reporter: { maxInlineBytes: uploaded ? 1 : 10 }, uploadAttachment });
    const attachment = { id: "a", name: "a", type: "text/plain", size: 3, dataUrl: "data:,one" };
    await catcher.captureBug({ title: "Attachment size", attachments: [attachment] });
    expect(sent().attachments?.[0]).not.toHaveProperty("size");
    expect(uploadAttachment).toHaveBeenCalledTimes(Number(uploaded));
    if (uploaded) expect(uploadAttachment.mock.calls[0]?.[1]).not.toHaveProperty("size");
  });

  it.each(["requestHeaders", "responseHeaders"])("refuses a %s list returned by an untyped hook", async (field) => {
    const { catcher, capture } = clientReporter({
      network: { blockedHeaders: ["x-blocked"] },
      beforeSend: (event) => ({ ...event, networkRequests: [{
        url: "/hook", method: "GET", timestamp: 1,
        [field]: [["Authorization", HIDDEN], ["x-blocked", HIDDEN]],
      }] }),
    });
    await expect(catcher.captureBug({ title: "Header pairs" })).rejects.toThrow(`${field} has the wrong type`);
    expect(capture).not.toHaveBeenCalled();
  });

  it("bounds plain user, metadata and breadcrumb strings to 10 KiB of JSON each", async () => {
    const long = '🌍\n"'.repeat(2_000);
    const { catcher, sent } = clientReporter();
    catcher.addBreadcrumb({ type: "custom", data: { label: long } });
    await catcher.captureBug({ title: "String limits", user: { username: long }, metadata: { label: long } });
    const { custom, breadcrumbs } = sent().context as { custom: { label: string }; breadcrumbs: [{ data: { label: string } }] };
    for (const value of [sent().user?.username, custom.label, breadcrumbs[0].data.label]) {
      expect(value?.endsWith("[Truncated]")).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(10 * 1024);
    }
  });

  it("applies sensitiveFields to every part without breaking the report's shape", async () => {
    const { catcher, sent } = clientReporter({ sensitiveFields: ["^id$", "^user$", "^steps$", "^dataUrl$", "^device$", "^timestamp$", "^title$"] });
    const report = await catcher.captureBug({ title: HIDDEN, user: { id: HIDDEN }, steps: [HIDDEN], metadata: { nested: { id: HIDDEN } }, attachments: [{ id: HIDDEN, name: "n", type: "text/plain", size: 1, dataUrl: `data:,${HIDDEN}` }] });
    expect(report.id).toMatch(/^bug_/);
    expect(sent()).toMatchObject({ id: report.id, report: { title: "[REDACTED]" }, attachments: [{ id: "[REDACTED]", name: "n" }] });
    expect(sent()).not.toHaveProperty("user");
    expect(sent().report).not.toHaveProperty("steps");
    expect(sent().context).not.toHaveProperty("device");
    expect(JSON.stringify(sent())).not.toContain(HIDDEN);
  });

  it("snapshots cyclic, throwing and __proto__ values", async () => {
    const shared = { value: 1 };
    const metadata: Record<string, unknown> = { a: shared, b: shared, input: JSON.parse(`{"__proto__":{"secret":"${HIDDEN}"}}`), missing: undefined, count: 2n };
    metadata.self = metadata;
    Object.defineProperty(metadata, "bad", { enumerable: true, get() { throw new Error("test getter"); } });
    const sent = await custom(metadata);
    expect(sent).toMatchObject({ a: { value: 1 }, b: { value: 1 }, count: "2", bad: "[Unserializable]" });
    expect(sent).not.toHaveProperty("missing");
    expect(Object.hasOwn(sent.input, "__proto__")).toBe(true);
    expect(JSON.stringify(sent)).toContain("[Circular]");
    expect(JSON.stringify(sent)).not.toContain(HIDDEN);
  });
});
