import { logfnReporter } from "@apifn/core";
import { readFileSync } from "node:fs";
import {
  createConsoleReporter,
  createJsonReporter,
  reportToJUnitXml,
  resultItemOf,
  runCollection,
} from "../src/index.js";
import {
  WITHHELD,
  createCredentialRegistry,
  redactJsonValue,
  PROVENANCE_WARNINGS,
  redactBody,
  redactHeaders,
  redactText,
  redactUrl,
  sanitizeRequestResult,
  sanitizeRunReport,
  truncateUtf8,
} from "@apifn/core";
import { createCookieJar, createFetchHttpClient } from "../src/runner/http-client.js";
import { executePreRequestScript } from "../src/runner/script-sandbox.js";
import type { Collection, CollectionItem, CookieJar, HttpClient, HttpClientResponse, RunReport } from "../src/types.js";

// Fake credentials are assembled at runtime, so no committed literal has a
// detector's shape; the JWT-shaped values give the redactor a realistic form.
const fake = (label: string) => ["test", label, "value"].join("-");
const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const jwtShaped = (subject: string) =>
  [b64url(JSON.stringify({ alg: "none", typ: "JWT" })), b64url(JSON.stringify({ sub: subject })), b64url(fake("signature"))].join(".");

const FAKES = {
  accessToken: jwtShaped(fake("access-token")),
  idToken: jwtShaped(fake("id-token")),
  refreshToken: fake("refresh-token"),
  clientSecret: fake("client-secret"),
  code: fake("authorization-code"),
  codeVerifier: fake("code-verifier"),
  queryKey: fake("query-api-key"),
  sessionHeader: fake("session-header"),
  cookie: fake("cookie"),
  urlPassword: fake("url-password"),
  redirectCode: fake("redirect-code"),
  fragmentToken: fake("fragment-token"),
  assertion: fake("client-assertion"),
};

type LogFnClient = Parameters<typeof logfnReporter>[0];

function expectNoFakes(output: string): void {
  for (const [name, value] of Object.entries(FAKES)) {
    expect(output.includes(value), `${name} leaked`).toBe(false);
  }
}

function request(name: string, http: NonNullable<CollectionItem["request"]>["http"], extra: Partial<NonNullable<CollectionItem["request"]>> = {}): CollectionItem {
  return {
    kind: "request",
    name,
    path: `${name}.yml`,
    request: { info: { name, type: "http" }, http, ...extra },
  };
}

function collection(items: CollectionItem[]): Collection {
  return {
    info: { name: "Redaction", type: "collection" },
    rootDir: "/tmp",
    environments: {
      test: {
        name: "test",
        variables: {
          baseUrl: "https://api.example.test",
          queryKey: FAKES.queryKey,
          code: FAKES.code,
          clientSecret: FAKES.clientSecret,
          codeVerifier: FAKES.codeVerifier,
          sessionHeader: FAKES.sessionHeader,
        },
      },
    },
    items,
  };
}

const tokenExchange = request("token-exchange", {
  method: "POST",
  url: "{{baseUrl}}/oauth/token?api_key={{queryKey}}&page=2",
  headers: [
    { name: "Authorization", value: `Basic ${Buffer.from(`client:${FAKES.clientSecret}`).toString("base64")}` },
    { name: "X-Session-Id", value: "{{sessionHeader}}" },
    { name: "Accept", value: "application/json" },
  ],
  body: {
    type: "form",
    data: "grant_type=authorization_code&code={{code}}&client_secret={{clientSecret}}&code_verifier={{codeVerifier}}",
  },
});

function oauthResponse(status: number, body: unknown = {
  access_token: FAKES.accessToken,
  refresh_token: FAKES.refreshToken,
  id_token: FAKES.idToken,
  token_type: "Bearer",
  expires_in: 3600,
}): HttpClientResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    headers: {
      "content-type": "application/json",
      location: `https://app.example.test/callback?code=${FAKES.redirectCode}#access_token=${FAKES.fragmentToken}&state=s`,
      "set-cookie": `sid=${FAKES.cookie}; HttpOnly`,
      "x-refresh-token": FAKES.refreshToken,
    },
    body: text,
    size: Buffer.byteLength(text, "utf8"),
    duration: 1,
    redirects: [
      {
        status: 302,
        url: `https://client:${FAKES.urlPassword}@api.example.test/authorize?client_assertion=${FAKES.assertion}`,
        location: `https://api.example.test/oauth/token?code=${FAKES.redirectCode}`,
        duration: 1,
      },
    ],
  };
}

const testScript = (code: string) => ({ runtime: { scripts: [{ type: "tests" as const, code }] } });

function logCollector() {
  const records: unknown[] = [];
  const logfn = (context: Record<string, unknown> = {}): LogFnClient => ({
    info: (event, payload) => records.push({ context, event, payload }),
    warn: (event, payload) => records.push({ context, event, payload }),
    debug: (event, payload) => records.push({ context, event, payload }),
    error: (event, error, payload) => records.push({ context, event, error: String(error), payload }),
    child: (next) => logfn({ ...context, ...next }),
  });
  return { records, reporter: logfnReporter(logfn()) };
}

/** Every reporter output of a run: the returned report, JSON, failed JUnit and LogFn. */
async function runAndReport(items: CollectionItem[], options: Parameters<typeof runCollection>[1]) {
  const json: string[] = [];
  const logs = logCollector();
  const jsonReporter = createJsonReporter({ write: (text) => json.push(text) });
  const report = await runCollection(collection(items), {
    ...options,
    reporter: {
      onRequestComplete: (result) => logs.reporter.onRequestComplete?.(result),
      onComplete: (completed) => jsonReporter.onComplete?.(completed),
    },
  });
  const outputs = { report: JSON.stringify(report), json: json.join(""), junit: reportToJUnitXml(report), logfn: JSON.stringify(logs.records) };
  return { report, outputs, all: Object.values(outputs).join("\n") };
}

describe("report redaction", () => {
  it("JSON reporter output and the returned report carry no URL, redirect, header or OAuth body credentials", async () => {
    const written: string[] = [];
    const httpClient: HttpClient = { send: async () => oauthResponse(200) };

    const report = await runCollection(collection([tokenExchange]), {
      environment: "test",
      httpClient,
      reporter: createJsonReporter({ write: (text) => written.push(text) }),
    });

    expectNoFakes(written.join(""));
    expectNoFakes(JSON.stringify(report));
    const result = report.results[0]!;
    expect(result.status).toBe("passed");
    expect(result.url).toBe("https://api.example.test/oauth/token?api_key=[REDACTED]&page=2");
    expect(result.request.headers).toEqual({ Authorization: "[REDACTED]", "X-Session-Id": "[REDACTED]", Accept: "application/json" });
    expect(result.request.body).toBe("grant_type=authorization_code&code=[REDACTED]&client_secret=[REDACTED]&code_verifier=[REDACTED]");
    expect(result.response?.headers.location).toBe("https://app.example.test/callback?code=[REDACTED]#access_token=[REDACTED]&state=[REDACTED]");
    expect(result.response?.headers["set-cookie"]).toBe("sid=[REDACTED]; HttpOnly");
    expect(result.response?.redirects?.[0]).toMatchObject({
      url: "https://api.example.test/authorize?client_assertion=[REDACTED]",
      location: "https://api.example.test/oauth/token?code=[REDACTED]",
    });
    expect(JSON.parse(result.response!.body)).toEqual({
      access_token: "[REDACTED]",
      refresh_token: "[REDACTED]",
      id_token: "[REDACTED]",
      token_type: "Bearer",
      expires_in: 3600,
    });
  });

  it("failed JUnit output redacts retried attempts, failures and errors", async () => {
    const unreachable = request("unreachable", { method: "GET", url: "{{baseUrl}}/me?access_token={{queryKey}}" });
    const sends = new Map<string, number>();
    const httpClient: HttpClient = {
      async send(req) {
        const count = (sends.get(req.url) ?? 0) + 1;
        sends.set(req.url, count);
        if (req.url.includes("/me")) throw new Error(`connect ECONNREFUSED ${req.url} with Authorization: Bearer ${FAKES.accessToken}`);
        if (count === 1) throw new Error(`socket hang up for ${req.url}`);
        if (count === 2) return oauthResponse(503);
        return oauthResponse(400, { error: "invalid_grant", detail: `rejected ${FAKES.refreshToken}`, assertion: FAKES.assertion });
      },
    };

    const report = await runCollection(collection([tokenExchange, unreachable]), { environment: "test", retries: 2, httpClient });
    const xml = reportToJUnitXml(report);

    expectNoFakes(xml);
    expectNoFakes(JSON.stringify(report));
    expect(xml).toContain("<failure ");
    expect(xml).toContain("<error ");
    const [failed, errored] = report.results;
    expect(failed?.attempts?.map((attempt) => attempt.error ?? attempt.statusCode)).toEqual([
      // The URL's structured redaction owns its query: the safe page=2 after the redacted key stays.
      "socket hang up for https://api.example.test/oauth/token?api_key=[REDACTED]&page=2",
      503,
      400,
    ]);
    // The refresh token came in the retried 503 response; its echo in the final 400 body is scrubbed.
    expect(JSON.parse(failed!.response!.body)).toEqual({ error: "invalid_grant", detail: "rejected [REDACTED]", assertion: "[REDACTED]" });
    expect(errored?.attempts).toHaveLength(3);
    // The URL owns only its own extent; the keyword rule redacts the header text after it.
    expect(errored?.error).toBe("connect ECONNREFUSED https://api.example.test/me?access_token=[REDACTED] with Authorization: [REDACTED]");
  });

  it("redacts a response body before truncating it", async () => {
    const maxCapturedBodyBytes = 10 * 1024 * 1024;
    const oversized = request("oversized", { method: "GET", url: "{{baseUrl}}/large" });
    const cutShort = request("cut-short", { method: "GET", url: "{{baseUrl}}/cut" });
    const httpClient: HttpClient = {
      async send(req) {
        if (req.url.endsWith("/large")) {
          // Valid JSON over the capture limit: cutting it first would leave text no JSON parser accepts.
          return oauthResponse(200, { access_token: FAKES.accessToken, padding: "x".repeat(maxCapturedBodyBytes + 1024), refresh_token: FAKES.refreshToken });
        }
        // A body the server itself cut inside a credential member.
        return oauthResponse(200, `{"token_type":"Bearer","refresh_token":"${FAKES.refreshToken}`);
      },
    };

    const { report, all } = await runAndReport([oversized, cutShort], { environment: "test", httpClient });

    const byName = (name: string) => report.results.find((result) => result.name === name);
    const largeBody = byName("oversized")?.response?.body ?? "";
    expect(Buffer.byteLength(largeBody, "utf8")).toBeLessThanOrEqual(maxCapturedBodyBytes);
    expect(largeBody.startsWith('{\n  "access_token": "[REDACTED]",\n  "padding": "xxx')).toBe(true);
    expect(byName("cut-short")?.response?.body).toBe('{"token_type":[REDACTED]');
    expectNoFakes(all);
    // Linear work (about 27 ms per MiB per sanitize pass locally) over several full passes of a 10 MiB body: the
    // default 5 s budget is too tight on a loaded CI runner.
  }, 30_000);

  it("LogFn and console output from a failed run carry no credentials", async () => {
    const asserted = request(
      "asserted",
      { method: "GET", url: "{{baseUrl}}/userinfo?code={{code}}" },
      testScript(`test("body matches", function() { expect(res.body).to.equal({ token_type: "Bearer" }); });`)
    );
    const consoleOutput: string[] = [];
    const consoleReporter = createConsoleReporter({ color: false, write: (text) => consoleOutput.push(text) });
    const logs = logCollector();

    const report: RunReport = await runCollection(collection([asserted]), {
      environment: "test",
      allowScripts: true,
      retries: 1,
      httpClient: { send: async () => oauthResponse(200) },
      reporter: {
        onRequestComplete: (result) => {
          logs.reporter.onRequestComplete?.(result);
          consoleReporter.onRequestComplete?.(result);
        },
        onComplete: (completed) => {
          logs.reporter.onComplete?.(completed as never);
          consoleReporter.onComplete?.(completed);
        },
      },
    });

    expect(report.results[0]?.status).toBe("failed");
    const logged = JSON.stringify(logs.records);
    expectNoFakes(logged);
    expectNoFakes(consoleOutput.join(""));
    expect(logged).toContain("https://api.example.test/userinfo?code=[REDACTED]");
    expect(report.results[0]?.assertions[0]?.actual).toEqual({
      access_token: "[REDACTED]",
      refresh_token: "[REDACTED]",
      id_token: "[REDACTED]",
      token_type: "Bearer",
      expires_in: 3600,
    });
  });

  it("LogFn sanitizes a raw result passed to it directly", () => {
    const logs = logCollector();
    const raw = {
      name: `refresh_token=${FAKES.refreshToken}`,
      path: "raw.yml",
      method: "POST",
      url: `https://client:${FAKES.urlPassword}@api.example.test/token?code=${FAKES.code}`,
      status: "failed" as const,
      duration: 1,
      assertions: [{ name: "token", passed: false, expected: "x", actual: FAKES.accessToken, error: `expected '${FAKES.accessToken}' to equal 'x'` }],
      request: { method: "POST", url: "https://api.example.test/token", headers: { authorization: `Bearer ${FAKES.accessToken}` } },
      response: { status: 200, headers: {}, body: JSON.stringify({ access_token: FAKES.accessToken }), size: 1 },
    };

    logs.reporter.onRequestStart?.({ name: raw.name, path: raw.path });
    logs.reporter.onRequestComplete?.(raw);

    const logged = JSON.stringify(logs.records);
    expectNoFakes(logged);
    expect(logged).toContain("https://api.example.test/token?code=[REDACTED]");
    expect(logged).toContain("expected '[REDACTED]' to equal 'x'");
  });
});

describe("shared credential vectors", () => {
  const vectors = JSON.parse(readFileSync(new URL("./fixtures/redaction-vectors.json", import.meta.url), "utf8"));
  const value = fake("vector");
  const fill = (template: string) =>
    Object.entries(vectors.fill as Record<string, string>).reduce((text, [placeholder, with_]) => text.split(placeholder).join(with_), template.split(vectors.placeholder).join(value));

  it("redacts every shape from review rounds 1-6, and redacting twice changes nothing more", () => {
    for (const shape of vectors.shapes as string[]) {
      const once = redactText(fill(shape));
      expect(once.includes(value), shape).toBe(false);
      expect(redactText(once), shape).toBe(once);
    }
    for (const { text, redactHeaders: names } of vectors.configured as Array<{ text: string; redactHeaders: string[] }>) {
      const once = redactText(fill(text), { redactHeaders: names });
      expect(once.includes(value), text).toBe(false);
      expect(redactText(once, { redactHeaders: names }), text).toBe(once);
    }
  });

  it("never lets a credential value survive any benign prefix or suffix, and is idempotent", () => {
    const { prefixes, forms, suffixes } = vectors.combinations as Record<string, string[]>;
    const failures: string[] = [];
    for (const prefix of prefixes) {
      for (const form of forms) {
        for (const suffix of suffixes) {
          const text = prefix + fill(form) + suffix;
          const once = redactText(text);
          if (once.includes(value) || redactText(once) !== once) failures.push(text);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("removes userinfo wherever a URL parser reads it, and keeps every reference it reads without credentials", () => {
    const urls = vectors.urls;
    const computed: number[][] = [];
    const leaks: string[] = [];
    const changed: string[] = [];
    urls.schemes.forEach((scheme: string, a: number) =>
      urls.separators.forEach((separator: string, b: number) =>
        urls.userinfo.forEach((info: string, c: number) =>
          urls.hosts.forEach((host: string, d: number) => {
            const ref = fill(`${scheme}${separator}${info}{AT}${host}`);
            const parsed = (() => {
              try {
                return new URL(ref, urls.base);
              } catch {
                return undefined;
              }
            })();
            const redacted = redactUrl(ref, { base: urls.base });
            if (parsed && (parsed.username || parsed.password)) {
              computed.push([a, b, c, d]);
              const after = new URL(redacted, urls.base);
              if (after.username || after.password || redacted.includes(value)) leaks.push(`url ${JSON.stringify(ref)}`);
              if (redactHeaders({ location: ref }, { base: urls.base }).location.includes(value)) leaks.push(`location ${JSON.stringify(ref)}`);
              if (redactText(`see ${ref} now`).includes(value)) leaks.push(`text ${JSON.stringify(ref)}`);
            } else if (redacted !== ref) {
              changed.push(JSON.stringify(ref));
            }
          })
        )
      )
    );
    expect(computed).toEqual(urls.userinfoRefs);
    expect(leaks).toEqual([]);
    expect(changed).toEqual([]);
    for (const kept of urls.kept as string[]) expect(redactUrl(fill(kept), { base: urls.base })).toBe(fill(kept));
  });

  it("removes credential query and fragment parameters by key and keeps every other parameter", () => {
    const base = "https://app.example.test/";
    const refs = [
      `/cb?code=${value}&status=completed`,
      `//h.example.test/cb?x=1#access_token=${value}&state=s`,
      `https://h.example.test/cb?user%5Bpassword%5D=${value}&page=2`,
      `?refresh_t%6Fken=${value}`,
      `\t/cb?client_secret=${value}`,
    ];
    for (const ref of refs) {
      const redacted = new URL(redactUrl(ref, { base }), base);
      expect(redacted.href.includes(value), ref).toBe(false);
      expect([...redacted.searchParams.values(), redacted.hash].join(" "), ref).not.toContain(value);
    }
    expect(redactUrl(`/cb?code=${value}&status=completed`, { base })).toBe("https://app.example.test/cb?code=[REDACTED]&status=completed");
    expect(redactUrl("/team@east/callback?status=completed", { base })).toBe("/team@east/callback?status=completed");
    expect(redactHeaders({ cookie: "region=us; sid=abc" })).toEqual({ cookie: "region=[REDACTED]; sid=[REDACTED]" });
  });

  it("redacts the structured shapes through URL, form, cookie, header and JSON parsing, idempotently", () => {
    const { base, cases } = vectors.structured as { base: string; cases: Array<{ kind: string; input: string; name?: string }> };
    const apply = (kind: string, input: string, name = ""): string => {
      if (kind === "url") return redactUrl(input, { base });
      if (kind === "header") return redactHeaders({ [name]: input }, { base })[name];
      return redactBody(input, { contentType: kind === "form" ? "application/x-www-form-urlencoded" : "application/json" }) ?? "";
    };
    for (const { kind, input, name } of cases) {
      const once = apply(kind, fill(input), name);
      expect(once.includes(value), `${kind} ${input}`).toBe(false);
      expect(apply(kind, once, name), `${kind} ${input}`).toBe(once);
    }
  });

  it("leaves no credential-keyed value that new URL or URLSearchParams can read in any nested position", () => {
    const base = "https://app.example.test/";
    const secret = fake("nested vector/value");
    const keys = ["code", "access_token", "client_secret", "api_key", "key", "user[password]", "X-Api-Key"];
    const templates = [
      (k: string, v: string) => `?${k}=${v}`,
      (k: string, v: string) => `?a=1&${k}=${v}&b=2`,
      (k: string, v: string) => `#${k}=${v}`,
      (k: string, v: string) => `#/cb?${k}=${v}&state=s`,
      (k: string, v: string) => `?next=/cb?${k}=${v}`,
      (k: string, v: string) => `?next=${encodeURIComponent(`/cb?${k}=${v}`)}`,
      (k: string, v: string) => `?a=1;${k}=${v}`,
      (k: string, v: string) => `?next=${encodeURIComponent(`https://h.example.test/x?${k}=${v}`)}`,
      (k: string, v: string) => `?state=${encodeURIComponent(`x&${k}=${v}`)}`,
      (k: string, v: string) => `?next=${encodeURIComponent(`/a?next=${encodeURIComponent(`/b?${k}=${v}`)}`)}`,
      // Round 8: a nested list holding ; (URLSearchParams splits on & only), a malformed escape, an empty key, a fragment URL.
      (k: string, v: string) => `?next=${k}%3Dab%3B${v}`,
      (k: string, v: string) => `?next=${encodeURIComponent(`/cb?${k}=${v}`)}%ZZ`,
      (k: string, v: string) => `?=${encodeURIComponent(`/cb?${k}=${v}`)}&b=2`,
      (k: string, v: string) => `#https://u:${v}@h.example.test/cb?${k}=1`,
    ];
    const readable = (href: string): string[] => {
      const url = new URL(href, base);
      const params = [...url.searchParams.values(), ...new URLSearchParams(url.hash.slice(1).replace(/^[^?=]*\?/, "")).values()];
      return [href, url.href, ...params, ...params.map((param) => { try { return decodeURIComponent(param); } catch { return param; } })];
    };
    const leaks: string[] = [];
    for (const key of keys) {
      for (const template of templates) {
        const ref = template(encodeURIComponent(key), encodeURIComponent(secret));
        const redacted = redactUrl(ref, { base });
        if (readable(redacted).some((text) => text.includes(secret) || text.includes(encodeURIComponent(secret)))) leaks.push(`url ${ref} -> ${redacted}`);
        const form = ref.replace(/^[?#]/, "");
        const body = redactBody(form, { contentType: "application/x-www-form-urlencoded" }) ?? "";
        if ([...new URLSearchParams(body).values()].some((param) => param.includes(secret)) || body.includes(encodeURIComponent(secret))) leaks.push(`form ${form} -> ${body}`);
      }
    }
    expect(leaks).toEqual([]);
    // Parameters of other keys, nested or not, are kept as written.
    for (const kept of ["?next=/cb?status=completed&page=2", "#/cb?view=list", "?redirect_uri=https%3A%2F%2Fapp.example.test%2Fcb"]) expect(redactUrl(kept, { base })).toBe(kept);
  });

  it("redacts r6 shapes: a URL line before a header line, multi-name objects, namespaced XML", () => {
    const shapes = [
      `GET https://api.example.test/items?page=1\nX-Api-Key: ${value}`,
      `{"name":"X-Api-Key","param":"header","value":"${value}"}`,
      `{"value":"${value}","param":"header","name":"X-Api-Key"}`,
      `rejected {"key":"X-Api-Key","name":"display","value":"${value}"}`,
      `<wsse:Password Type="PasswordText">${value}</wsse:Password>`,
      `--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n--b-${value}\r\n--b--`,
    ];
    for (const shape of shapes) expect(redactText(shape).includes(value), shape).toBe(false);
    expect(redactText(`GET https://api.example.test/items?page=1\nX-Api-Key: ${value}`)).toBe("GET https://api.example.test/items?page=1\nX-Api-Key: [REDACTED]");
  });
});

describe("structured bodies", () => {
  it("redacts name/value objects and [name, value] pairs in parsed JSON in any member order, and nothing else", () => {
    const body = JSON.stringify({
      headers: [{ value: FAKES.sessionHeader, meta: { note: "a}b" }, name: "X-Api-Key" }, { name: "Accept", value: "text/plain" }],
      params: [["client_secret", FAKES.clientSecret], ["page", "2"]],
      usage: { total_tokens: 1234 },
      state: "completed",
    });
    expect(JSON.parse(redactBody(body)!)).toEqual({
      headers: [{ value: "[REDACTED]", meta: { note: "a}b" }, name: "X-Api-Key" }, { name: "Accept", value: "text/plain" }],
      params: [["client_secret", "[REDACTED]"], ["page", "2"]],
      usage: { total_tokens: 1234 },
      state: "completed",
    });
  });

  it("walks JSON nested deeper than the call stack without throwing", () => {
    const nested = (depth: number, inner: string) => "[".repeat(depth) + inner + "]".repeat(depth);
    const redacted = redactBody(`{"data":${nested(12_000, `{"access_token":"${FAKES.accessToken}"}`)},"refresh_token":"${FAKES.refreshToken}"}`) ?? "";
    expect(redacted).toContain("[REDACTED: nesting too deep]");
    expectNoFakes(redacted);
  });

  it("scrubs known values detached from their keys, numbers and escaped forms included, without scrubbing literals or counts", () => {
    const registry = createCredentialRegistry();
    registry.collectResponse({ body: JSON.stringify({ otp: 135791, access_token: `a"${FAKES.accessToken}`, enabled: true, max_tokens: 4096, note: null }) });
    const result = sanitizeRequestResult(
      {
        name: "n",
        status: "failed",
        assertions: [
          { name: "otp", passed: false, expected: 0, actual: 135791, error: "expected 135791 to equal 0" },
          { name: "flag", passed: false, expected: true, actual: false, error: "expected false to be true; max 4096" },
        ],
        error: `echo ${JSON.stringify(`a"${FAKES.accessToken}`)}`,
      },
      { registry }
    );
    expect(result.assertions).toEqual([
      { name: "otp", passed: false, expected: 0, actual: "[REDACTED]", error: "expected [REDACTED] to equal 0" },
      { name: "flag", passed: false, expected: true, actual: false, error: "expected false to be true; max 4096" },
    ]);
    expectNoFakes(result.error);
  });
});

describe("runner capture and the run registry", () => {
  const echoing = (respond: (req: Request) => Response | Promise<Response>): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => respond(new Request(input, init))) as typeof fetch;

  it("asks a rotating cookie jar once per send and scrubs the cookie it sent from a later failed result", async () => {
    let lookups = 0;
    const jar: CookieJar = {
      ...createCookieJar(),
      getCookieHeader: () => {
        lookups += 1;
        return `sid=${fake(`rotating-session-${lookups}`)}`;
      },
    };
    const httpClient = createFetchHttpClient({
      cookieJar: jar,
      fetchImpl: echoing((req) =>
        req.url.endsWith("/second")
          ? new Response(JSON.stringify({ error: `stale ${req.headers.get("cookie")}`, earlier: fake("rotating-session-1") }), { status: 401 })
          : new Response("{}", { status: 200 })
      ),
    });
    const items = [request("first", { method: "GET", url: "{{baseUrl}}/first" }), request("second", { method: "GET", url: "{{baseUrl}}/second" })];

    const { report, all } = await runAndReport(items, { environment: "test", httpClient, cookieJar: jar });

    expect(lookups).toBe(2);
    expect(report.results.map((result) => result.request.headers.cookie)).toEqual(["sid=[REDACTED]", "sid=[REDACTED]"]);
    expect(all).not.toContain("rotating-session");
  });

  it("passes a 200 whose redirects cannot be read with one send, withholding only the report body", async () => {
    let sends = 0;
    const httpClient: HttpClient = {
      async send() {
        sends += 1;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true, echo: FAKES.code }),
          size: 10,
          duration: 1,
          get redirects(): never {
            throw new Error(`redirect log unavailable for ${FAKES.redirectCode}`);
          },
        };
      },
    };
    const item = request("unreadable", { method: "GET", url: "{{baseUrl}}/x" }, testScript(`test("ok", function() { expect(res.status).to.equal(200); expect(res.body.ok).to.equal(true); });`));

    const { report, all } = await runAndReport([item], { environment: "test", retries: 2, allowScripts: true, httpClient });

    expect(sends).toBe(1);
    expect(report.results[0]).toMatchObject({ status: "passed", attempts: [{ attempt: 1, statusCode: 200 }], response: { body: WITHHELD } });
    expect(report.results[0]?.warnings).toContain("Response redirects could not be read; the response body and values derived from it are withheld from the report.");
    expectNoFakes(all);
  });

  it.each([
    ["an invalid status", { status: Number.NaN, body: "x" }, "HTTP client returned an invalid status code"],
    ["a non-string body", { status: 200, body: 42 }, "HTTP client returned a response body that is not a string"],
    // What the getter threw is never reported (round 12): the provenance is incomplete and the error is withheld.
    ["a throwing body getter", { status: 200, get body(): string { throw new Error("stream reset"); } }, "[REDACTED: withheld because it could not be sanitized]"],
  ])("records a resolved response with %s as an error, never resending it", async (_label, reply, error) => {
    let sends = 0;
    const httpClient = {
      send: async () => ((sends += 1), Object.defineProperties({ headers: {}, size: 1, duration: 1 }, Object.getOwnPropertyDescriptors(reply))),
    } as unknown as HttpClient;
    const report = await runCollection(collection([request("flaky", { method: "GET", url: "{{baseUrl}}/x" })]), { environment: "test", retries: 2, httpClient });
    expect(sends).toBe(1);
    expect(report.results[0]?.status).toBe("error");
    expect(report.results[0]?.error).toBe(error);
    expect(report.results[0]?.attempts).toHaveLength(1);
  });

  it("does not resend a request when a reporter throws", async () => {
    let sends = 0;
    const promise = runCollection(collection([tokenExchange]), {
      environment: "test",
      retries: 2,
      httpClient: { send: async () => ((sends += 1), oauthResponse(200)) },
      reporter: {
        onRequestComplete() {
          throw new Error("reporter failed");
        },
      },
    });
    await expect(promise).rejects.toThrow("reporter failed");
    expect(sends).toBe(1);
  });

  it("keeps each run's registry to itself when two runs share one client", async () => {
    const own = { a: fake("run-a-key"), b: fake("run-b-key") };
    const httpClient = createFetchHttpClient({
      fetchImpl: echoing(async (req) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        // Each server reply echoes the key the request sent and mentions the other run's key as plain data.
        const sentKey = req.headers.get("x-api-key") ?? "";
        const other = sentKey === own.a ? own.b : own.a;
        return new Response(JSON.stringify({ error: `bad key ${sentKey}`, other }), { status: 401 });
      }),
    });
    const item = request("keyed", { method: "GET", url: "{{baseUrl}}/k", headers: [{ name: "X-Api-Key", value: "{{apiKey}}" }] });
    const run = (apiKey: string) =>
      runCollection({ ...collection([item]), environments: { test: { name: "test", variables: { baseUrl: "https://api.example.test", apiKey } } } }, { environment: "test", httpClient });

    const [a, b] = await Promise.all([run(own.a), run(own.b)]);

    expect(JSON.parse(a.results[0]!.response!.body)).toEqual({ error: "bad key [REDACTED]", other: own.b });
    expect(JSON.parse(b.results[0]!.response!.body)).toEqual({ error: "bad key [REDACTED]", other: own.a });
  });

  it("scrubs a credential variable a script rotated from later results in every reporter", async () => {
    const rotated = fake("rotated-access-token");
    const rotate = request("1-rotate", { method: "GET", url: "{{baseUrl}}/rotate" }, testScript(`env.set("access_token", ${JSON.stringify(rotated)});`));
    const later = request(
      "2-later",
      { method: "GET", url: "{{baseUrl}}/later" },
      testScript(`test("echo", function() { expect(res.body.seen).to.equal("other"); });`)
    );
    const httpClient: HttpClient = {
      send: async (req) => {
        const body = JSON.stringify({ seen: req.url.endsWith("/later") ? rotated : "none" });
        return { status: 200, headers: {}, body, size: body.length, duration: 1 };
      },
    };

    const { report, all } = await runAndReport([rotate, later], { environment: "test", allowScripts: true, httpClient });

    expect(report.results[1]?.status).toBe("failed");
    expect(report.results[1]?.assertions[0]).toMatchObject({ actual: "[REDACTED]" });
    expect(all).not.toContain(rotated);
  });
});

describe("structured reporting boundary", () => {
  const echoing = (respond: (req: Request) => Response | Promise<Response>): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => respond(new Request(input, init))) as typeof fetch;

  it("resolves each redirect Location against the hop that sent it, https to http with a scheme-relative Location", async () => {
    // A code is registered only when opaque (round 12): the hop code has digits and mixed case.
    const codes = { hop: `${fake("hop-code")}9Z`, final: fake("final-code"), content: fake("content-location-token") };
    const httpClient = createFetchHttpClient({
      fetchImpl: echoing((req) => {
        const url = new URL(req.url);
        if (url.host === "api.example.test") return new Response(null, { status: 302, headers: { location: "http://mid.example.test/hop" } });
        if (url.host === "mid.example.test") return new Response(null, { status: 302, headers: { location: `//final.example.test/cb?code=${codes.hop}&state=s1` } });
        return new Response(JSON.stringify({ error: `bad code ${codes.hop}` }), {
          status: 400,
          headers: { "content-type": "application/json", location: `?code=${codes.final}`, "content-location": `/cb?token=${codes.content}` },
        });
      }),
    });

    const { report, all } = await runAndReport([request("redirected", { method: "GET", url: "{{baseUrl}}/start" })], { environment: "test", httpClient });

    const response = report.results[0]!.response!;
    expect(response.redirects?.map((hop) => hop.location)).toEqual(["http://mid.example.test/hop", "http://final.example.test/cb?code=[REDACTED]&state=[REDACTED]"]);
    // A relative Location or Content-Location keeps its relative form (as the base emitted it), only its credential redacted.
    expect(response.headers).toMatchObject({ location: "?code=[REDACTED]", "content-location": "/cb?token=[REDACTED]" });
    expect(JSON.parse(response.body)).toEqual({ error: "bad code [REDACTED]" });
    for (const code of Object.values(codes)) expect(all).not.toContain(code);
  });

  it("passes every output string, URL fields included, through a registry seeded before the output is built", async () => {
    const botToken = fake("bot-token");
    const quoted = fake("quoted-cookie");
    const scriptSecret = fake("script-session-token");
    const items = [
      request("1-path", { method: "GET", url: `{{baseUrl}}/bot{{bot_token}}/getMe?q={{bot_token}}` }),
      request("2-cookie", { method: "GET", url: "{{baseUrl}}/cookie" }),
      request("3-echo", { method: "GET", url: "{{baseUrl}}/echo" }),
      request("4-keyword", { method: "GET", url: "{{baseUrl}}/keyword" }),
      request(
        "5-pre-request",
        { method: "GET", url: "{{baseUrl}}/never" },
        { runtime: { scripts: [{ type: "pre-request", code: `env.set("session_token", ${JSON.stringify(scriptSecret)}); throw new Error("rejected " + env.get("session_token"));` }] } },
      ),
    ];
    const httpClient: HttpClient = {
      async send(req) {
        const path = new URL(req.url).pathname;
        const reply = (status: number, body: string, headers: Record<string, string> = {}) => ({ status, headers, body, size: body.length, duration: 1 });
        if (path === "/cookie") return reply(200, "{}", { "set-cookie": `sid="${quoted}"; HttpOnly` });
        if (path === "/echo") return reply(401, `stale session ${quoted}`);
        if (path === "/keyword") return reply(401, `token=${FAKES.accessToken} rejected`);
        return reply(200, "{}");
      },
    };
    const environment = { name: "test", variables: { baseUrl: "https://api.example.test", bot_token: botToken, password: "token" } };

    const json: string[] = [];
    const logs = logCollector();
    const report = await runCollection({ ...collection(items), environments: { test: environment } }, {
      environment: "test",
      allowScripts: true,
      httpClient,
      reporter: { onRequestComplete: (result) => logs.reporter.onRequestComplete?.(result), onComplete: (done) => createJsonReporter({ write: (text) => json.push(text) }).onComplete?.(done) },
    });
    const all = [JSON.stringify(report), json.join(""), reportToJUnitXml(report), JSON.stringify(logs.records)].join("\n");

    expect(report.results[0]).toMatchObject({ url: "https://api.example.test/bot[REDACTED]/getMe?q=[REDACTED]", request: { url: "https://api.example.test/bot[REDACTED]/getMe?q=[REDACTED]" } });
    expect(report.results[2]?.response?.body).toBe("stale session [REDACTED]");
    // The known value "token" is also a key word: the key's value is still marked.
    expect(report.results[3]?.response?.body).toBe("[REDACTED]=[REDACTED]");
    expect(report.results[4]).toMatchObject({ status: "error", error: "Pre-request script failed: Error: rejected [REDACTED]" });
    for (const secret of [botToken, quoted, scriptSecret, FAKES.accessToken]) expect(all).not.toContain(secret);

    // A direct LogFn call with only a top-level URL collects it before logging the error text.
    const direct = logCollector();
    const queryToken = fake("direct-query-token");
    direct.reporter.onRequestComplete?.({ name: "n", method: "GET", url: `https://h.example.test/x?access_token=${queryToken}`, status: "error", duration: 1, assertions: [], error: `failed with ${queryToken}` });
    expect(JSON.stringify(direct.records)).not.toContain(queryToken);
  });

  it("withholds every value derived from a response whose redirects or a header cannot be read, with one send and the same outcome", async () => {
    const sends = { redirects: 0, header: 0 };
    const unreadable = (kind: "redirects" | "header"): HttpClient => ({
      async send() {
        sends[kind] += 1;
        const body = JSON.stringify({ ok: true, echo: FAKES.code });
        const base = { status: 200, body, size: body.length, duration: 1 };
        if (kind === "redirects") {
          return { ...base, headers: { "content-type": "application/json" }, get redirects(): never { throw new Error("redirect log unavailable"); } };
        }
        const headers = { "content-type": "application/json" } as Record<string, string>;
        Object.defineProperty(headers, "x-refresh-token", { enumerable: true, get: () => { throw new Error("header unavailable"); } });
        return { ...base, headers };
      },
    });
    const failing = testScript(`test("echo", function() { expect(res.status).to.equal(200); expect(res.body.echo).to.equal("other"); });`);
    for (const kind of ["redirects", "header"] as const) {
      const item = request(kind, { method: "GET", url: "{{baseUrl}}/x" }, failing);
      const { report, all } = await runAndReport([item], { environment: "test", retries: 2, allowScripts: true, httpClient: unreadable(kind) });
      const result = report.results[0]!;
      expect(sends[kind], kind).toBe(1);
      expect(result.status, kind).toBe("failed");
      expect(result.response?.body, kind).toBe(WITHHELD);
      const failed = result.assertions.find((assertion) => !assertion.passed);
      expect(failed, kind).toBeDefined();
      for (const key of ["actual", "expected", "error"] as const) {
        if (key in failed!) expect(failed![key], `${kind} ${key}`).toBe(WITHHELD);
      }
      expectNoFakes(all);
    }
    // A direct call whose header getter throws never throws and withholds the derived values.
    const raw = { name: "n", status: "failed", error: `echo ${FAKES.code}`, request: { method: "GET", url: "https://h.example.test/", get headers(): never { throw new Error("boom"); } }, response: { status: 200, headers: {}, body: FAKES.code } };
    const sanitized = sanitizeRequestResult(raw);
    expect(sanitized).toMatchObject({ error: WITHHELD, response: { body: WITHHELD } });
  });

  it("sanitizes collection, environment, request names and paths at every reporter boundary", async () => {
    const secret = fake("metadata-token");
    const records: Array<{ event: string; payload: unknown }> = [];
    const client = (): LogFnClient => ({
      info: (event, payload) => records.push({ event, payload }),
      warn: (event, payload) => records.push({ event, payload }),
      debug: (event, payload) => records.push({ event, payload }),
      error: (event, _error, payload) => records.push({ event, payload }),
      child: () => client(),
    });
    const logfn = logfnReporter(client());
    const console: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => console.push(text), color: false });
    const item = { ...request("named", { method: "GET", url: "{{baseUrl}}/x" }), path: `dir/token=${secret}.yml` };
    const named: Collection = { ...collection([item]), info: { name: `Prod token=${secret}`, type: "collection" }, environments: { test: { name: `env ?api_key=${secret}`, variables: { baseUrl: "https://api.example.test" } } } };
    const httpClient: HttpClient = { send: async () => ({ status: 500, headers: {}, body: "{}", size: 2, duration: 1 }) };

    const report = await runCollection(named, {
      environment: "test",
      httpClient,
      reporter: {
        onStart: (c, o) => (logfn.onStart?.(c, o), consoleReporter.onStart?.(c, o)),
        onRequestStart: (entry) => logfn.onRequestStart?.(entry),
        onRequestComplete: (result) => (logfn.onRequestComplete?.(result), consoleReporter.onRequestComplete?.(result)),
      },
    });

    expect(report).toMatchObject({ collectionName: "Prod token=[REDACTED]", environment: "env ?api_key=[REDACTED]" });
    expect(report.results[0]?.path).toBe("dir/token=[REDACTED]");
    const raw = { ...report, collectionName: named.info.name, results: report.results.map((result) => ({ ...result, path: item.path })) };
    for (const output of [JSON.stringify(report), reportToJUnitXml(report), reportToJUnitXml(raw), JSON.stringify(records), console.join("")]) expect(output).not.toContain(secret);
  });

  it("collects a code only from an OAuth exchange or callback, never from an error object", async () => {
    const exchanged = fake("exchanged-code");
    const items = [
      request("1-error", { method: "GET", url: "{{baseUrl}}/a" }),
      request("2-returns VALIDATION_ERROR", { method: "GET", url: "{{baseUrl}}/b" }),
      request("3-exchange", { method: "POST", url: "{{baseUrl}}/token", body: { type: "form", data: `grant_type=authorization_code&code=${exchanged}` } }),
      request("4-echo", { method: "GET", url: "{{baseUrl}}/echo" }),
    ];
    const bodies: Record<string, string> = {
      "/a": JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "VALIDATION_ERROR: name missing" } }),
      "/b": JSON.stringify({ status: "VALIDATION_ERROR" }),
      "/echo": `used code ${exchanged}`,
    };
    const httpClient: HttpClient = { send: async (req) => { const body = bodies[new URL(req.url).pathname] ?? "{}"; return { status: 400, headers: {}, body, size: body.length, duration: 1 }; } };

    const { report, all } = await runAndReport(items, { environment: "test", httpClient });

    expect(report.results[1]?.name).toBe("2-returns VALIDATION_ERROR");
    expect(JSON.parse(report.results[1]!.response!.body)).toEqual({ status: "VALIDATION_ERROR" });
    expect(report.results[3]?.response?.body).toBe("used code [REDACTED]");
    expect(all).not.toContain(exchanged);
  });
});

describe("redaction work stays bounded", () => {
  /**
   * A deterministic work count for one synchronous run: the characters each string and RegExp primitive the passes
   * call returns or scans (slice and split lengths, indexOf and exec scan lengths, one per charCodeAt). A pass that
   * re-scans or re-slices its input per step counts quadratically, whatever the machine's load.
   */
  const counted = (work: () => unknown): number => {
    let total = 0;
    const patched: Array<[object, string, unknown]> = [];
    const wrap = <T extends object>(target: T, name: string, cost: (result: any, self: any, args: any[]) => number) => {
      const original = (target as any)[name];
      patched.push([target, name, original]);
      (target as any)[name] = function (this: unknown, ...args: unknown[]) {
        const result = original.apply(this, args);
        total += cost(result, this, args);
        return result;
      };
    };
    const length = (result: any) => (typeof result === "string" ? result.length : Array.isArray(result) ? result.length : 0) + 1;
    const scanned = (result: number, self: string, args: any[]) => 1 + Math.abs((result < 0 ? String(self).length : result) - Number(args[1] ?? 0));
    wrap(String.prototype, "slice", length);
    wrap(String.prototype, "substring", length);
    wrap(String.prototype, "split", (result: string[]) => 1 + result.reduce((sum, part) => sum + part.length, 0));
    wrap(String.prototype, "indexOf", scanned);
    wrap(String.prototype, "lastIndexOf", (result: number, self: string) => 1 + (result < 0 ? String(self).length : String(self).length - result));
    wrap(String.prototype, "charCodeAt", () => 1);
    let from = 0;
    const exec = RegExp.prototype.exec;
    patched.push([RegExp.prototype, "exec", exec]);
    RegExp.prototype.exec = function (this: RegExp, input: string) {
      from = this.global || this.sticky ? this.lastIndex : 0;
      const match = exec.call(this, input);
      // An anchored or sticky pattern that fails stops at its start; any other scans the rest of the input.
      const anchored = this.sticky || (this.source.startsWith("^") && !this.multiline);
      total += 1 + (match ? match.index - from + match[0].length : anchored ? 0 : String(input).length - from);
      return match;
    };
    try {
      work();
    } finally {
      for (const [target, name, original] of patched.reverse()) (target as any)[name] = original;
    }
    return total;
  };
  const elapsed = (work: () => unknown) => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      work();
      best = Math.min(best, performance.now() - started);
    }
    return Math.max(best, 2);
  };
  // Primary: 4x the input counts at most 5x the work (linear is 4; a quadratic pass counts 16). Backstop for regex
  // backtracking the count cannot see: 8x the input, fastest of five, under 24x the time (a quadratic pass takes 64x).
  const linear = (label: string, run: (scale: number) => unknown) => {
    run(1);
    expect(counted(() => run(4)) / counted(() => run(1)), `${label} (work count)`).toBeLessThanOrEqual(5);
    expect(elapsed(() => run(8)) / elapsed(() => run(1)), `${label} (time)`).toBeLessThan(24);
  };

  it("keeps each Layer 2 pass linear on hostile text", () => {
    // The count itself tells a quadratic pass from a linear one (re-slicing the rest per step counts about 16x at 4x).
    const quadratic = (scale: number) => {
      const text = "x".repeat(1_000 * scale);
      for (let at = 0; at < text.length; at += 1) text.slice(at).indexOf("y");
    };
    expect(counted(() => quadratic(4)) / counted(() => quadratic(1))).toBeGreaterThan(12);
    const keywordShapes = ["token=a ", 'name="X-Api-Key"\n', '{"name":"X-Api-Key","a":', "password: {\"a\": [", "(x-api-key ", "\\u0022access_token\\u0022:", "<password a=b "];
    for (const shape of keywordShapes) linear(shape, (scale) => redactText(shape.repeat(Math.floor((12_500 * scale) / shape.length))));
    const urlShapes = ["https://a b", ["//u", "p@h "].join(":"), "x:y?z ", "https://a\t"];
    for (const shape of urlShapes) linear(shape, (scale) => redactText(shape.repeat(Math.floor((12_500 * scale) / shape.length))));
    // One URL token followed by many closers, which the token trim walks back over.
    linear("closers", (scale) => redactText(`see https://h.example.test/x?a=1${")".repeat(2_500 * scale)}`));
    linear("nested params", (scale) => redactUrl(`https://h.example.test/?${"next=%2Fcb%3Fa%3D1%3Bb%3D2&".repeat(1_250 * scale)}`));
    // Backslash runs: escape detection and \\uXXXX decoding step over a run once, in text and in JSON member names.
    linear("backslashes", (scale) => redactText(`token ${"\\".repeat(2_000 * scale)} x`));
    linear("backslash key", (scale) => redactBody(JSON.stringify({ ["\\".repeat(2_000 * scale)]: 1 }), { contentType: "application/json" }));
    linear("long word key", (scale) => redactText(`${"a".repeat(10_000 * scale)}token=x`));
    linear("long owner", (scale) => createCredentialRegistry().collectRequest({ body: { [`${"k".repeat(1_000 * scale)}_client_secret`]: Array.from({ length: 100 * scale }, () => ({})) } }));
    linear("long path segment", (scale) => redactUrl(`https://h.example.test/${"a".repeat(4_000 * scale)}!:/b/c`));
    // One shared object under many credential aliases: each capture policy walks it once, not each alias.
    linear("shared aliases", (scale) => {
      const shared = Object.fromEntries(Array.from({ length: 64 * scale }, (_, index) => [`leaf${index}`, `test-shared-alias-${index}-value`]));
      createCredentialRegistry().collectRequest({ body: Object.fromEntries(Array.from({ length: 64 * scale }, (_, index) => [`k${index}_client_secret`, shared])) });
    });
    linear("cookie parts", (scale) => redactHeaders({ "set-cookie": `a="b; ${"c=1, d=2; ".repeat(1_250 * scale)}`, cookie: "x=1; ".repeat(1_250 * scale) }));
    const registry = createCredentialRegistry();
    for (let index = 0; index < 2000; index += 1) registry.add(`credentialvalue${index}`);
    linear("registry", (scale) => registry.scrub("credentialvalu".repeat(5_000 * scale)));
    expect(registry.scrub("see credentialvalue42 here")).toBe("see [REDACTED] here");
  }, 30_000);

  it("scrubs against many values sharing long prefixes without withholding a large body", () => {
    const padded = (subject: string) =>
      [b64url(JSON.stringify({ alg: "none", typ: "JWT" })), b64url(JSON.stringify({ sub: subject, pad: "x".repeat(300) })), b64url(fake("signature"))].join(".");
    const registry = createCredentialRegistry();
    for (let index = 0; index < 1000; index += 1) registry.add(padded(fake(`registry-subject-${index}`)));
    const body = JSON.stringify({ items: Array.from({ length: 2000 }, (_, index) => ({ id: index, note: padded(`listed-${index}`) })) });
    const result = sanitizeRequestResult({ name: "n", response: { status: 200, headers: { "x-trace": "kept" }, body } }, { registry });
    expect(result.response.headers).toEqual({ "x-trace": "kept" });
    expect(JSON.parse(result.response.body).items).toHaveLength(2000);
  });
});

describe("round 8 boundary families", () => {
  const reply = (status: number, body: string, headers: Record<string, string> = {}): HttpClientResponse => ({ status, headers, body, size: body.length, duration: 1 });
  const echoing = (respond: (req: Request) => Response | Promise<Response>): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => respond(new Request(input, init))) as typeof fetch;

  it("masks a URL value to the base extent (& or whitespace), also when the text is redacted again", () => {
    const secret = fake("suffix-token");
    const once = redactText(`see https://h.example.test/x?token=${secret}#frag and https://h.example.test/y?api_key=${secret}&page=2`);
    // The base rule masked a value up to & or whitespace, so a fragment after it goes with it (round 19).
    expect(once).toBe("see https://h.example.test/x?token=[REDACTED] and https://h.example.test/y?api_key=[REDACTED]&page=2");
    expect(redactText(once)).toBe(once);
    // Metadata members are not credentials: token_type and a JSON state member stay.
    expect(JSON.parse(redactBody(JSON.stringify({ token_type: "Bearer", state: "completed", id_token_hint: secret }), { contentType: "application/json" })!)).toEqual({ token_type: "Bearer", state: "completed", id_token_hint: "[REDACTED]" });
  });

  it("redacts a key= value inside a word of any length, as the base body rule did", () => {
    const secret = fake("long-word-token");
    for (const text of [`${"a".repeat(300)}token=${secret}`, `xtoken=${secret}`, `barcode=${secret}&page=2`]) expect(redactText(text), text.slice(-40)).not.toContain(secret);
  });

  it("redacts each Set-Cookie field from the fetch client on its own, a second cookie named Path or Domain included", async () => {
    // Mixed case makes these values opaque: a cookie that is not named as a credential is registered only when opaque.
    const cookies = { path: fake("Path-Cookie"), domain: fake("Domain-Cookie") };
    const httpClient = createFetchHttpClient({
      fetchImpl: echoing(() => {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", "sid=abc; Path=/; HttpOnly");
        headers.append("set-cookie", `Path=${cookies.path}; Secure`);
        headers.append("set-cookie", `Domain=${cookies.domain}`);
        return new Response(`denied ${cookies.path} ${cookies.domain}`, { status: 400, headers });
      }),
    });
    const { report, all } = await runAndReport([request("cookies", { method: "GET", url: "{{baseUrl}}/c" })], { environment: "test", httpClient });
    expect(report.results[0]?.status).toBe("failed");
    expect(report.results[0]?.response?.body).toBe("denied [REDACTED] [REDACTED]");
    for (const cookie of Object.values(cookies)) expect(all).not.toContain(cookie);
  });

  it("builds the report with the registry at completion: a parallel sibling's later reveal is scrubbed from an earlier echo", async () => {
    const revealed = fake("sibling-access");
    const httpClient: HttpClient = {
      async send(req) {
        if (req.url.endsWith("/echo")) return reply(400, `upstream said ${revealed}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return reply(200, JSON.stringify({ access_token: revealed }), { "content-type": "application/json" });
      },
    };
    const items = [request("1-echo", { method: "GET", url: "{{baseUrl}}/echo" }), request("2-token", { method: "GET", url: "{{baseUrl}}/token" })];
    const { report, outputs } = await runAndReport(items, { environment: "test", httpClient, parallel: true, concurrency: 2 });
    expect(report.results[0]?.response?.body).toBe("upstream said [REDACTED]");
    for (const output of [outputs.report, outputs.json, outputs.junit]) expect(output).not.toContain(revealed);
  });

  it("updates the registry after every script and cookie change, and matches decoded spellings in URL fields", async () => {
    const rotated = { first: fake("first-session-token"), second: fake("second-session-token") };
    const cookie = fake("script-cookie");
    const spaced = fake("spaced bot");
    const percent = `%${spaced.charCodeAt(0).toString(16)}${encodeURIComponent(spaced.slice(1))}`;
    const pre = (code: string) => ({ type: "pre-request" as const, code });
    const items = [
      request("1-rotate", { method: "GET", url: "{{baseUrl}}/rotate" }, { runtime: { scripts: [pre(`env.set("session_token", ${JSON.stringify(rotated.first)});`), pre(`env.set("session_token", ${JSON.stringify(rotated.second)});`)] } }),
      request("2-cookie", { method: "GET", url: "{{baseUrl}}/never" }, { runtime: { scripts: [pre(`cookies.set("sid", ${JSON.stringify(cookie)}, "https://api.example.test/"); throw new Error("rejected " + cookies.get("sid", "https://api.example.test/"));`)] } }),
      request("3-spellings", { method: "GET", url: `{{baseUrl}}/p/${percent}?q=${encodeURIComponent(spaced).replace(/%20/g, "+")}&r=${percent}` }),
    ];
    const httpClient: HttpClient = { send: async (req) => reply(400, req.url.endsWith("/rotate") ? `old ${rotated.first} new ${rotated.second}` : "{}") };
    const environment = { name: "test", variables: { baseUrl: "https://api.example.test", bot_token: spaced } };
    const logs = logCollector();
    const report = await runCollection({ ...collection(items), environments: { test: environment } }, { environment: "test", allowScripts: true, httpClient, reporter: logs.reporter as never });
    const all = [JSON.stringify(report), reportToJUnitXml(report), JSON.stringify(logs.records)].join("\n");
    expect(report.results[0]?.response?.body).toBe("old [REDACTED] new [REDACTED]");
    expect(report.results[1]).toMatchObject({ status: "error", error: "Pre-request script failed: Error: rejected [REDACTED]" });
    expect(report.results[2]?.url).toBe("https://api.example.test/p/[REDACTED]?q=[REDACTED]&r=[REDACTED]");
    for (const secret of [rotated.first, rotated.second, cookie, spaced, encodeURIComponent(spaced), percent]) expect(all).not.toContain(secret);
  });

  it("registers short structured values and applies a custom registry after the keyword pass", async () => {
    const short = ["fa", "ke5"].join("");
    const body = JSON.stringify({ pairs: [["access_token", short]], echo: short });
    const httpClient: HttpClient = { send: async () => reply(200, body, { "content-type": "application/json" }) };
    const item = request("short", { method: "GET", url: "{{baseUrl}}/s" }, testScript(`test("echo", function() { expect(res.body.echo).to.equal("other"); });`));
    const { report, all } = await runAndReport([item], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]?.assertions[0]).toMatchObject({ passed: false, actual: "[REDACTED]" });
    expect(all).not.toMatch(new RegExp(`\\b${short}\\b`));
    // A registry implementation that knows the key word "token" must not hide the key from the keyword pass.
    const secret = fake("custom-registry-token");
    const inner = createCredentialRegistry();
    inner.add("token");
    expect(redactText(`token=${secret}`, { registry: { ...inner, scrub: (text: string) => inner.scrub(text), has: (v: unknown) => inner.has(v) } as never })).not.toContain(secret);
  });

  it("never resends a resolved response, keeps incomplete provenance across retries, and gives scripts the raw response", async () => {
    const echo = fake("retried-echo");
    let sends = 0;
    const throwing = (): Record<string, string> => {
      const headers = { "content-type": "application/json" } as Record<string, string>;
      Object.defineProperty(headers, "x-refresh-token", { enumerable: true, get: () => { throw new Error("header unavailable"); } });
      return headers;
    };
    const retried: HttpClient = { send: async () => ((sends += 1), sends === 1 ? reply(503, "{}", throwing()) : reply(200, JSON.stringify({ echo }), { "content-type": "application/json" })) };
    const named = testScript(`test("echo is " + res.body.echo, function() { expect(res.body.echo).to.equal("other"); });`);
    const { report, all } = await runAndReport([request("retried", { method: "GET", url: "{{baseUrl}}/r" }, named)], { environment: "test", retries: 1, allowScripts: true, httpClient: retried });
    expect(sends).toBe(2);
    expect(report.results[0]).toMatchObject({ status: "failed", response: { body: WITHHELD }, assertions: [{ name: WITHHELD, actual: WITHHELD, expected: WITHHELD }] });
    expect(all).not.toContain(echo);

    const malformed: Array<[string, Partial<HttpClientResponse>]> = [
      ["null header map", { headers: null as never }],
      ["redirect without location", { headers: {}, redirects: [{ status: 302, url: "https://api.example.test/r", location: undefined as never, duration: 1 }] }],
    ];
    for (const [label, fields] of malformed) {
      const client: HttpClient = { send: async () => ({ ...reply(200, JSON.stringify({ echo })), ...fields }) };
      const result = (await runCollection(collection([request(label, { method: "GET", url: "{{baseUrl}}/m" })]), { environment: "test", httpClient: client })).results[0]!;
      expect(result.response?.body, label).toBe(WITHHELD);
    }

    // A script that catches an unreadable header sees the client's own header object and keeps its base outcome.
    const catching = testScript(`let caught = false; try { res.headers["x-refresh-token"]; } catch (error) { caught = true; } test("caught", function() { expect(caught).to.equal(true); });`);
    const raw: HttpClient = { send: async () => reply(200, "{}", throwing()) };
    const outcome = (await runCollection(collection([request("catching", { method: "GET", url: "{{baseUrl}}/c" }, catching)]), { environment: "test", allowScripts: true, httpClient: raw })).results[0]!;
    expect(outcome.status).toBe("passed");
    // The header could not be read, so the script-computed name is withheld; the outcome is the base one.
    expect(outcome.assertions[0]).toMatchObject({ name: WITHHELD, passed: true });
  });

  it("gives reporters start metadata sanitized with the run registry, and maps each result to its item", async () => {
    const secret = fake("environment-session-token");
    const records: Array<{ event: string; payload: unknown }> = [];
    const client = (): LogFnClient => ({
      info: (event, payload) => records.push({ event, payload }),
      warn: (event, payload) => records.push({ event, payload }),
      debug: (event, payload) => records.push({ event, payload }),
      error: (event, _error, payload) => records.push({ event, payload }),
      child: () => client(),
    });
    const logfn = logfnReporter(client());
    const banner: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => banner.push(text), color: false });
    const json: string[] = [];
    const item = { ...request(`get ${secret}`, { method: "GET", url: "{{baseUrl}}/x" }), path: `dir/${secret}.yml` };
    const named: Collection = { ...collection([item]), info: { name: `Prod ${secret}`, type: "collection" }, environments: { test: { name: `env ${secret}`, variables: { baseUrl: "https://api.example.test", session_token: secret } } } };
    const httpClient: HttpClient = { send: async () => reply(500, "{}") };
    const report = await runCollection(named, {
      environment: "test",
      httpClient,
      reporter: {
        onStart: (c, o) => (logfn.onStart?.(c, o), consoleReporter.onStart?.(c, o)),
        onRequestStart: (entry) => logfn.onRequestStart?.(entry),
        onRequestComplete: (result) => logfn.onRequestComplete?.(result),
        onComplete: (done) => createJsonReporter({ write: (text) => json.push(text) }).onComplete?.(done),
      },
    });
    for (const output of [JSON.stringify(records), banner.join(""), JSON.stringify(report), json.join(""), reportToJUnitXml(report)]) expect(output).not.toContain(secret);
    expect(report.results[0]?.path).toBe("dir/[REDACTED].yml");
    expect(resultItemOf(report.results[0]!)?.path).toBe(item.path);
  });

  it("collects no code from variables or from a grant_type= inside a JSON string", async () => {
    const items = [
      request("1-returns VALIDATION_ERROR", { method: "GET", url: "{{baseUrl}}/a" }),
      request("2-note", { method: "GET", url: "{{baseUrl}}/b" }),
    ];
    const bodies: Record<string, string> = {
      "/a": `status VALIDATION_ERROR`,
      "/b": JSON.stringify({ note: "send grant_type=x next time", code: "FORMAT_ERROR", detail: "FORMAT_ERROR" }),
    };
    const httpClient: HttpClient = { send: async (req) => reply(400, bodies[new URL(req.url).pathname] ?? "{}") };
    const environment = { name: "test", variables: { baseUrl: "https://api.example.test", code: "VALIDATION_ERROR" } };
    const report = await runCollection({ ...collection(items), environments: { test: environment } }, { environment: "test", httpClient });
    expect(report.results[0]).toMatchObject({ name: "1-returns VALIDATION_ERROR", response: { body: "status VALIDATION_ERROR" } });
    expect(JSON.parse(report.results[1]!.response!.body)).toMatchObject({ code: "[REDACTED]", detail: "FORMAT_ERROR" });
  });

  it("emits plain data: a toJSON hook or function in a result never runs in JSON or JUnit output", () => {
    const secret = fake("hook-token");
    const registry = createCredentialRegistry();
    registry.collectRequest({ headers: { "x-api-key": secret } });
    const raw = {
      name: "n", path: "p", method: "GET", url: "https://h.example.test/", status: "failed", duration: 1,
      request: { method: "GET", url: "https://h.example.test/", headers: {}, toJSON: () => secret },
      assertions: [{ name: "a", passed: false, actual: { toJSON: () => secret }, expected: Object.assign(() => secret, { toJSON: () => secret }) }],
      extra: { toJSON: () => secret },
      toJSON: () => ({ leaked: secret }),
    };
    const sanitized = sanitizeRequestResult(raw as never, { registry });
    const report: RunReport = { id: "r", collectionName: "c", environment: "e", startedAt: "s", completedAt: "c", duration: 1, summary: { total: 1, passed: 0, failed: 1, skipped: 0, errors: 0, duration: 1 }, results: [sanitized as never] };
    expect(JSON.stringify(sanitized)).not.toContain(secret);
    expect(reportToJUnitXml(report)).not.toContain(secret);
  });

  it("truncates at the same byte count Buffer.byteLength gives, lone surrogates as 3 bytes", () => {
    const samples = ["\ud800界", "a\udc00b", "😀x", "\ud800𐀀", "ab\ud800"];
    for (const sample of samples) {
      for (let limit = 0; limit <= 8; limit += 1) {
        const cut = truncateUtf8(sample, limit);
        expect(Buffer.byteLength(cut, "utf8"), `${JSON.stringify(sample)} ${limit}`).toBeLessThanOrEqual(limit);
        expect(sample.startsWith(cut)).toBe(true);
      }
    }
    expect(truncateUtf8("\ud800界", 4)).toBe("\ud800");
  });
});

describe("round 9 boundary families", () => {
  const reply = (status: number, body: string, headers: Record<string, string> = {}): HttpClientResponse => ({ status, headers, body, size: body.length, duration: 1 });
  const withValues = (...values: string[]) => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  /** Every value a WHATWG parser reads from a URL, its query and fragment lists and the lists or URLs nested in them. */
  const parsedValues = (href: string, depth = 0): string[] => {
    const url = new URL(href, "https://base.example.test/");
    const lists = [url.searchParams, new URLSearchParams(url.hash.slice(1))];
    const values = [decodeURIComponent(url.pathname), ...lists.flatMap((list) => [...list.keys(), ...list.values()])];
    return depth > 2 ? values : [...values, ...values.filter((value) => /[?#=]/.test(value)).flatMap((value) => parsedValues(value, depth + 1))];
  };

  it("never lets a known value hide the syntax a structured pass needs, and matches raw and decoded forms in one piece", () => {
    const secret = fake("nested-registry-token");
    const known = fake("known-path-segment");
    const encoded = [...secret].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    const cases: Array<[string, ReturnType<typeof createCredentialRegistry>]> = [
      [`https://h.example.test/x?next=%2Fcb%3Ftoken%3D${secret}`, withValues("token")],
      [`https://h.example.test/x?next=${encodeURIComponent(`https://h.example.test/${known}/cb?code=${secret}`)}`, withValues(known)],
      [`https://h.example.test/${known}-${encoded}/x`, withValues(known, secret)],
    ];
    for (const [ref, registry] of cases) {
      const redacted = redactUrl(ref, { registry });
      for (const value of parsedValues(redacted)) expect(value, ref).not.toContain(secret);
      expect(redactUrl(redacted, { registry }), ref).toBe(redacted);
    }
    expect(redactBody(`next=/${known}/cb?access_token=${secret}`, { contentType: "application/x-www-form-urlencoded", registry: withValues(known) })).toBe("next=/[REDACTED]/cb?access_token=[REDACTED]");
    expect(redactUrl(`https://h.example.test/x;jsessionid=${secret}?a=1`)).toBe("https://h.example.test/x;jsessionid=[REDACTED]?a=1");
  });

  it("redacts a Set-Cookie field whose quoting is unbalanced after its first =, and registers the quoted value", () => {
    const secret = fake("quoted-cookie");
    const fields = [
      `sid="a; Path=/${secret}"; HttpOnly`,
      `sid="a; Domain=${secret}"; Secure`,
      `sid="a; Expires=${secret}"`,
      `sid="a; Path=/${secret}`,
      `sid="a\\"; Path=/${secret}"; HttpOnly`,
      `sid=a; Path=/"${secret}"`,
    ];
    for (const field of fields) {
      const redacted = redactHeaders({ "set-cookie": field })["set-cookie"];
      // RFC 6265 reads name=value before the first ; and attributes after it: none carries the value.
      for (const part of redacted.split(";")) expect(part, field).not.toContain(secret);
      expect(redacted, field).toBe("sid=[REDACTED]");
    }
    expect(redactHeaders({ "set-cookie": 'sid="kept-quoted"; Path=/app; HttpOnly' })["set-cookie"]).toBe("sid=[REDACTED]; Path=/app; HttpOnly");
    const registry = createCredentialRegistry();
    registry.collectResponse({ headers: { "set-cookie": fields[0] } });
    expect(registry.scrub(`echo a; Path=/${secret}`)).toBe("echo [REDACTED]");
  });

  it("keeps the base body-key rule for form bodies and finds a key after a URL token on the same line", () => {
    const secret = fake("one-time-code");
    for (const key of ["totp", "mfaotp", "passcode", "barcode"]) {
      for (const contentType of ["application/x-www-form-urlencoded", undefined]) {
        expect(redactBody(`user=a&${key}=${secret}`, { contentType }), `${key} ${contentType}`).toBe(`user=a&${key}=[REDACTED]`);
      }
    }
    expect(redactText(`GET https://h.example.test/x?token=abcd1234&page=2 password=${secret}`)).toBe("GET https://h.example.test/x?token=[REDACTED]&page=2 password=[REDACTED]");
    expect(redactText(`see https://h.example.test/x?access_token=abcd1234#frag client_secret=${secret}`)).toBe("see https://h.example.test/x?access_token=[REDACTED] client_secret=[REDACTED]");
    // A URL token owns only its own extent (round 12): text after the whitespace that ends it is kept.
    expect(redactText(`https://h.example.test/x?token=${secret} more words`)).toBe("https://h.example.test/x?token=[REDACTED] more words");
  });

  it("seeds every LogFn callback from its own arguments, before the runner names an item", async () => {
    const secret = fake("logfn-environment-token");
    const inline = fake("inline-access-token");
    const logs = logCollector();
    logs.reporter.onStart?.({ info: { name: `c ${secret}` } } as never, { environment: { name: `env ${secret}`, variables: { api_token: secret } } } as never);
    logs.reporter.onRequestStart?.({ name: `call ${inline}`, path: `${inline}.yml`, request: { http: { method: "GET", url: `https://h.example.test/x?access_token=${inline}` } } } as never);
    logs.reporter.onComplete?.({ duration: 1, summary: { total: 1, passed: 1, note: `api_token=${secret}` } } as never);
    const logged = JSON.stringify(logs.records);
    expect(logged).toContain("c [REDACTED]");
    for (const value of [secret, inline]) expect(logged).not.toContain(value);

    const started: string[] = [];
    const item = request(`call ${inline}`, { method: "GET", url: `{{baseUrl}}/x?access_token=${inline}` });
    const httpClient: HttpClient = { send: async () => reply(200, "{}") };
    await runCollection(collection([item]), { environment: "test", httpClient, reporter: { onRequestStart: (entry) => started.push(`${entry.name}|${entry.path}`) } });
    // The runner's start record is fixed: the item's name and path are spec text a later response may reveal.
    expect(started).toEqual([`${WITHHELD} (in the final report)|${WITHHELD} (in the final report)`]);
  });

  it("withholds every response header value when the response's provenance is incomplete", async () => {
    const echo = fake("echoed-header");
    const httpClient: HttpClient = {
      async send() {
        const headers = { "x-echo": echo } as Record<string, string>;
        Object.defineProperty(headers, "authorization", { enumerable: true, get: () => { throw new Error("header unavailable"); } });
        return { ...reply(200, "{}"), headers };
      },
    };
    const item = request("echo", { method: "GET", url: "{{baseUrl}}/e" }, testScript(`test("fails", function() { expect(res.status).to.equal(201); });`));
    const { report, outputs } = await runAndReport([item], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ status: "failed", response: { headers: { "x-echo": WITHHELD } } });
    for (const [name, output] of Object.entries(outputs)) expect(output, name).not.toContain(echo);
  });

  it("collects no error code or snake_case identifier as a credential", async () => {
    const items = [
      request("1-error", { method: "GET", url: "{{baseUrl}}/a" }),
      request("2-expects VALIDATION_ERROR by created_at", { method: "GET", url: "{{baseUrl}}/b" }),
    ];
    const bodies: Record<string, string> = {
      "/a": JSON.stringify({ code: "VALIDATION_ERROR", redirect_uri: "https://cb.example.test/x", sort_key: "created_at" }),
      "/b": "VALIDATION_ERROR sorted by created_at",
    };
    const httpClient: HttpClient = { send: async (req) => reply(400, bodies[new URL(req.url).pathname] ?? "{}", { "content-type": "application/json" }) };
    const { report } = await runAndReport(items, { environment: "test", httpClient });
    expect(report.results[1]).toMatchObject({ name: "2-expects VALIDATION_ERROR by created_at", response: { body: "VALIDATION_ERROR sorted by created_at" } });
  });

  it("registers a header one pre-request script set before a later one replaced it and threw", async () => {
    const first = fake("first-script-bearer");
    const pre = (code: string) => ({ type: "pre-request" as const, code });
    const item = request("rotate", { method: "GET", url: "{{baseUrl}}/r" }, {
      runtime: {
        scripts: [
          pre(`req.headers["Authorization"] = "Bearer " + ${JSON.stringify(first)};`),
          pre(`const old = req.headers["Authorization"]; req.headers["Authorization"] = "Bearer replaced"; throw new Error("rejected " + old.slice(7));`),
        ],
      },
    });
    const httpClient: HttpClient = { send: async () => reply(200, "{}") };
    const { report, outputs } = await runAndReport([item], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ status: "error", error: "Pre-request script failed: Error: rejected [REDACTED]" });
    for (const [name, output] of Object.entries(outputs)) expect(output, name).not.toContain(first);
  });

  it("keeps the round-9 scans linear and visits a shared or cyclic object once", () => {
    const elapsed = (work: () => unknown) => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now();
        work();
        best = Math.min(best, performance.now() - started);
      }
      return Math.max(best, 5);
    };
    // The best ratio of three measurements, so a load spike on one side does not read as quadratic work (16x at 4x scale).
    const linear = (label: string, run: (scale: number) => unknown) => {
      let ratio = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3 && ratio >= 8; attempt += 1) ratio = Math.min(ratio, elapsed(() => run(4)) / elapsed(() => run(1)));
      expect(ratio, label).toBeLessThan(8);
    };
    linear("closed containers", (scale) => redactText('{"X-Api-Key"}'.repeat(4_000 * scale)));
    const begin = `${"-".repeat(5)}BEGIN ${["PRIVATE", "KEY"].join(" ")}${"-".repeat(5)}\n`;
    linear("unmatched BEGIN", (scale) => redactText(begin.repeat(4_000 * scale)));
    linear("URL tokens with keys", (scale) => redactText("https://h.example.test/?token=a&b=1 ".repeat(2_000 * scale)));
    const dag = (depth: number) => {
      let node: Record<string, unknown> = {};
      for (let level = 0; level < depth; level += 1) node = { x: node, y: node };
      return node;
    };
    const result = (actual: unknown) => ({ name: "n", status: "failed", request: { method: "GET", url: "https://h.example.test/", headers: {} }, assertions: [{ name: "a", passed: false, actual }] });
    linear("shared references", (scale) => sanitizeRequestResult(result(dag(2_000 * scale))));
    const cyclic: Record<string, unknown> = { keep: "kept" };
    cyclic.self = cyclic;
    const sanitized = sanitizeRequestResult(result(cyclic));
    expect(sanitized.assertions[0]?.actual).toEqual({ keep: "kept", self: "[REDACTED: repeated reference]" });
    expect(() => JSON.stringify(sanitized)).not.toThrow();
  });
});

describe("round 10 boundary families", () => {
  const reply = (status: number, body: string, headers: Record<string, string> = {}): HttpClientResponse => ({ status, headers, body, size: body.length, duration: 1 });
  /** The cookie names a header value exposes: the text before = in each ;, , or line-break part. */
  const exposedNames = (value: string) =>
    value
      .split(/[;,\n]/)
      .map((part) => part.slice(0, part.indexOf("=")).trim())
      .filter((name) => name !== "");
  /** The input with every quoted run (to its closing quote, or the end when left open) removed. */
  const outsideQuotes = (value: string) => value.replace(/"[^"]*("|$)/g, "");

  it("applies one quote rule to Cookie and Set-Cookie before any ; or , split, and fails an unparsed URL closed at ; and =", () => {
    const inner = ["probe", "cookie", "private"].join("-");
    const secret = fake("quoted-cookie-value");
    const values = [`a; ${inner}=x`, `a,${inner}=x`, `a; ${inner}=${secret}`, `${secret}; ${inner}=1`, `a, ${inner}=1"; Path=/`];
    const templates = [
      (value: string) => ["cookie", `sid="${value}"`],
      (value: string) => ["cookie", `a=1; sid="${value}`],
      (value: string) => ["set-cookie", `sid="${value}"; Path=/`],
      (value: string) => ["set-cookie", `sid="${value}`],
      (value: string) => ["set-cookie", `other=1; Path=/\nsid="${value}"; HttpOnly`],
      (value: string) => ["set-cookie", `sid=a; Path="/${value}"`],
    ];
    for (const template of templates) {
      for (const value of values) {
        const [name, header] = template(value);
        const redacted = redactHeaders({ [name]: header })[name];
        const allowed = new Set(exposedNames(outsideQuotes(header)));
        for (const exposed of exposedNames(redacted)) expect(allowed.has(exposed), `${header} -> ${redacted}`).toBe(true);
        expect(redacted, header).not.toContain(inner);
        expect(redacted, header).not.toContain(secret);
      }
    }
    expect(redactHeaders({ cookie: 'sid="a; N=x"' }).cookie).toBe("sid=[REDACTED]");
    expect(redactHeaders({ "set-cookie": 'sid="a,N=1"; Path=/' })["set-cookie"]).toBe("sid=[REDACTED]");
    expect(redactHeaders({ "set-cookie": 'sid="kept"; Path=/app, next=1; Secure' })["set-cookie"]).toBe("sid=[REDACTED]; Path=/app, next=[REDACTED]; Secure");
    for (const ref of [`/app;jsessionid=${secret}`, `x=${secret}`]) {
      expect(redactUrl(ref), ref).not.toContain(secret);
      expect(redactHeaders({ location: ref }).location, ref).not.toContain(secret);
    }
  });

  it("registers what each structured parse redacts and scrubs it from later echoes, assertions and errors", async () => {
    const quoted = fake("quoted-jar-cookie");
    const keyed = fake("url-key-userinfo");
    const phrase = `my secret ${fake("spaced-phrase")}`;
    const jarValue = fake("jar-quoted");
    const cookieJar = createCookieJar();
    cookieJar.set("session", `"ab;${jarValue}"`, "https://api.example.test/");
    const first = request("1-reveal", { method: "GET", url: `{{baseUrl}}/a?${encodeURIComponent(`https://u:${keyed}@h.example.test/`)}=ok` });
    const echo = request(
      "2-echo",
      { method: "GET", url: "{{baseUrl}}/echo" },
      testScript(`test("echo", function() { expect(res.body).to.equal("x"); }); throw new Error("saw " + res.body);`),
    );
    const httpClient: HttpClient = {
      send: async (req) =>
        req.url.endsWith("/echo")
          ? reply(400, `GET https://h.example.test/login?note=${phrase} failed; ${quoted} ${keyed} ${jarValue}`)
          : reply(200, "{}", { "set-cookie": `sid="ab;${quoted},zz"; Path=/` }),
    };
    const environment = { name: "inline", variables: { baseUrl: "https://api.example.test", api_token: phrase } };
    const { report, all } = await runAndReport([first, echo], { environment, allowScripts: true, httpClient, cookieJar });
    expect(report.results[1]?.status).not.toBe("passed");
    for (const value of [quoted, keyed, phrase, jarValue]) expect(all, value).not.toContain(value);
  });

  it("cuts a body at the cap with no prefix of a value learned later, keeps the cap after the final scrub, and never re-parses a cut body", () => {
    const secret = fake("late-discovered-credential");
    const result = (body: string, contentType?: string) => ({
      name: "n", path: "p", method: "GET", url: "https://h.example.test/x", status: "failed", statusCode: 200, duration: 1, assertions: [],
      request: { method: "GET", url: "https://h.example.test/x", headers: {} },
      response: { status: 200, headers: contentType ? { "content-type": contentType } : {}, body },
    });
    const registry = createCredentialRegistry();
    const once = sanitizeRequestResult(result(`${"x".repeat(90)} ${secret}`), { registry, bodyLimit: 100 });
    registry.add(secret);
    const again = sanitizeRequestResult(once, { registry, bodyLimit: 100 });
    for (let length = 4; length <= secret.length; length += 1) expect(again.response!.body).not.toContain(secret.slice(0, length));
    const short = ["ab", "12", "cd"].join("");
    const growing = sanitizeRequestResult(result(`${short} `.repeat(14)), { bodyLimit: 100 });
    const scrubbed = sanitizeRequestResult(growing, { registry: (() => { const known = createCredentialRegistry(); known.add(short); return known; })(), bodyLimit: 100 });
    expect(Buffer.byteLength(scrubbed.response!.body!, "utf8")).toBeLessThanOrEqual(100);
    expect(scrubbed.response!.body).not.toContain(short);

    const json = JSON.stringify({ token_type: "Bearer", access_token: secret, padding: "x".repeat(200) });
    const cut = sanitizeRequestResult(result(json, "application/json"), { bodyLimit: 90 });
    const report = { collectionName: "c", environment: "e", startedAt: "s", completedAt: "c", duration: 1, summary: { total: 1, passed: 0, failed: 1, skipped: 0, errors: 0, duration: 1 }, results: [cut] };
    const written: string[] = [];
    createJsonReporter({ write: (text) => written.push(text) }).onComplete?.(report as RunReport);
    expect(JSON.parse(written.join("")).results[0].response.body).toBe(cut.response!.body);
    expect(sanitizeRunReport(sanitizeRunReport(report)).results[0]!.response!.body).toBe(cut.response!.body);
    const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
    expect(reportToJUnitXml(report as RunReport)).toContain(xml(JSON.stringify(cut.response!.body)));
  });

  it("seeds a LogFn or console boundary from a named environment, the cookie jar, query params and auth, and the runner from skipped items", async () => {
    const named = fake("named-environment-token");
    const jarValue = fake("boundary-jar-cookie");
    const param = fake("query-param-token");
    const bearer = fake("auth-bearer");
    const cookieJar = createCookieJar();
    cookieJar.set("sid", jarValue, "https://api.example.test/");
    const coll = { ...collection([]), environments: { dev: { name: "dev", variables: { api_token: named } } } };
    const item = {
      name: "call",
      path: "call.yml",
      request: { info: { name: "call", type: "http" }, http: { method: "GET", url: "https://h.example.test/x", params: { query: [{ name: "access_token", value: param }] }, auth: { type: "bearer", token: bearer } } },
    };
    const failed = (actual: string) => ({
      name: "n", path: "p", method: "GET", url: "https://h.example.test/x", status: "failed", statusCode: 400, duration: 1,
      assertions: [{ name: "a", passed: false, expected: 1, actual }], request: { method: "GET", url: "https://h.example.test/x", headers: {} },
    });
    const logs = logCollector();
    const console: string[] = [];
    const reporters = [logs.reporter, createConsoleReporter({ color: false, write: (text) => console.push(text) })];
    for (const reporter of reporters) {
      reporter.onStart?.(coll as never, { environment: "dev", cookieJar } as never);
      reporter.onRequestStart?.(item as never);
      reporter.onRequestComplete?.(failed(`got ${named} ${jarValue} ${param} ${bearer}`) as never);
      reporter.onComplete?.({ collectionName: "c", duration: 1, summary: { total: 1, passed: 0, failed: 1, skipped: 0, errors: 0, duration: 1, access_token: named, [`note ${param}`]: 1 }, results: [] } as never);
    }
    for (const [name, output] of Object.entries({ logfn: JSON.stringify(logs.records), console: console.join("") })) {
      for (const value of [named, jarValue, param, bearer]) expect(output, `${name} ${value}`).not.toContain(value);
    }

    const skippedSecret = fake("skipped-item-token");
    const skipped = request(`skip ${skippedSecret}`, { method: "GET", url: `{{baseUrl}}/s?access_token=${skippedSecret}` });
    const ran = request("ran", { method: "GET", url: "{{baseUrl}}/r" });
    const { all } = await runAndReport([ran, skipped], { environment: "test", httpClient: { send: async () => reply(200, "{}") }, include: ["ran"] });
    expect(all).toContain("skip [REDACTED]");
    expect(all).not.toContain(skippedSecret);
  });

  it("reads Headers objects and pair lists as header maps, and withholds redirect and response values under incomplete provenance", async () => {
    const echoed = fake("headers-object-bearer");
    const base = {
      name: "n", path: "p", method: "GET", url: "https://h.example.test/x", status: "failed", statusCode: 200, duration: 1, assertions: [],
      request: { method: "GET", url: "https://h.example.test/x", headers: [["x-api-key", echoed]] as unknown as Record<string, string> },
    };
    const native = sanitizeRequestResult({ ...base, response: { status: 200, headers: new Headers({ authorization: `Bearer ${echoed}` }) as unknown as Record<string, string>, body: `echo ${echoed}` } });
    expect(native.request.headers).toEqual({ "x-api-key": "[REDACTED]" });
    expect(native.response).toMatchObject({ headers: { authorization: "[REDACTED]" }, body: "echo [REDACTED]" });
    const exotic = sanitizeRequestResult({ ...base, response: { status: 200, headers: new (class Exotic {})() as unknown as Record<string, string>, body: `echo ${echoed}` } });
    expect(exotic.response?.body).toBe(WITHHELD);
    const incomplete = { ...base, response: { status: 200, headers: {}, body: "b", redirects: [{ url: "https://h.example.test/x", status: 302, location: `/echo/${echoed}` }] } };
    expect(JSON.stringify(sanitizeRequestResult(incomplete, { provenanceIncomplete: true }))).not.toContain(echoed);
    const listless = { ...incomplete, response: { ...incomplete.response, redirects: `echo ${echoed}` as never } };
    expect(JSON.stringify(sanitizeRequestResult(listless, { provenanceIncomplete: true }))).not.toContain(echoed);

    let sends = 0;
    const httpClient: HttpClient = {
      send: async () => {
        sends += 1;
        return { status: 400, headers: new Headers({ authorization: `Bearer ${echoed}` }) as unknown as Record<string, string>, body: `echo ${echoed}`, size: 1, duration: 1 };
      },
    };
    const { report, outputs } = await runAndReport([request("headers", { method: "GET", url: "{{baseUrl}}/h" })], { environment: "test", httpClient, retries: 1 });
    expect(sends).toBe(1);
    expect(report.results[0]?.response).toMatchObject({ headers: { authorization: "[REDACTED]" }, body: "echo [REDACTED]" });
    for (const [name, output] of Object.entries(outputs)) expect(output, name).not.toContain(echoed);
  });

  it("registers a code only from an OAuth exchange or when it is opaque, and keeps the base body keys in URLs", async () => {
    const callback = `${fake("callback-code")}7Q`;
    const opaque = `${fake("opaque-code")}9Z`;
    const items = [
      request("1-codes", { method: "GET", url: "{{baseUrl}}/errors?code=VALIDATION_ERROR", headers: [{ name: "code", value: "VALIDATION_ERROR" }] }),
      request("2-callback", { method: "GET", url: `{{baseUrl}}/cb?code=${callback}&state=s1` }),
      request("3-opaque", { method: "GET", url: `{{baseUrl}}/cb?code=${opaque}` }),
      request(
        "4-expects VALIDATION_ERROR",
        { method: "GET", url: "{{baseUrl}}/echo" },
        testScript(`test("echo", function() { expect(res.body).to.equal("VALIDATION_ERROR"); });`),
      ),
    ];
    const httpClient: HttpClient = { send: async (req) => reply(200, req.url.endsWith("/echo") ? `VALIDATION_ERROR ${callback} ${opaque}` : "{}") };
    const { report, all } = await runAndReport(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results[3]).toMatchObject({ name: "4-expects VALIDATION_ERROR", response: { body: "VALIDATION_ERROR [REDACTED] [REDACTED]" } });
    expect(report.results[3]?.assertions[0]).toMatchObject({ expected: "VALIDATION_ERROR" });
    for (const value of [callback, opaque]) expect(all).not.toContain(value);

    const secret = fake("base-body-key");
    expect(redactText(`see https://h.example.test/?passcode=${secret}&page=2`)).toBe("see https://h.example.test/?passcode=[REDACTED]&page=2");
    expect(redactText(`see https://h.example.test/x#totp=${secret}`)).toBe("see https://h.example.test/x#totp=[REDACTED]");
    expect(redactUrl(`https://h.example.test/?mfaotp=${secret}&page=2`)).toBe("https://h.example.test/?mfaotp=[REDACTED]&page=2");
  });

  it("keeps bracket runs and multipart boundary runs linear", () => {
    const elapsed = (work: () => unknown) => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now();
        work();
        best = Math.min(best, performance.now() - started);
      }
      return Math.max(best, 5);
    };
    const linear = (label: string, run: (scale: number) => unknown) => expect(elapsed(() => run(4)) / elapsed(() => run(1)), label).toBeLessThan(8);
    linear("a[ runs", (scale) => redactText(`x${"a[".repeat(5_000 * scale)}]`));
    linear("multipart boundaries", (scale) => redactBody(`--${"--b ".repeat(4_000 * scale)}\n`, { contentType: "multipart/form-data; boundary=b" }));
    linear("cookie quotes", (scale) => redactHeaders({ cookie: 'a="x; '.repeat(4_000 * scale) }));
  });
});

describe("round 11 boundary families", () => {
  const reply = (status: number, body: string, headers: Record<string, string> = {}): HttpClientResponse => ({ status, headers, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);

  it("keeps an unclosed bracket run and a long line of boundary prefixes linear, timed above any floor", () => {
    // Each measurement repeats the work until it has run for 25 ms, so a fast base run cannot hide 16x growth.
    const perRun = (work: () => unknown) => {
      let best = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 3; sample += 1) {
        let runs = 0;
        const started = performance.now();
        do {
          work();
          runs += 1;
        } while (performance.now() - started < 25);
        best = Math.min(best, (performance.now() - started) / runs);
      }
      return best;
    };
    const linear = (label: string, run: (scale: number) => unknown) => expect(perRun(() => run(4)) / perRun(() => run(1)), label).toBeLessThan(6);
    linear("a[ without a closer", (scale) => redactText("a[".repeat(10_000 * scale)));
    const part = `--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nx\r\nz`;
    linear("boundary prefixes on one line", (scale) => redactBody(`${part}${"--bx".repeat(2_000 * scale)}\r\n--b--`, { contentType: "multipart/form-data; boundary=b" }));
    linear("boundary prefixes as text", (scale) => redactText(`${part}${"--bx".repeat(2_000 * scale)}`));
  });

  it("trims a value learned later from a body cut at the cap, after an earlier copy shrinks it, through run completion", async () => {
    const secret = fake("late-cookie");
    const limit = 10 * 1024 * 1024;
    const head = `x ${secret} `;
    // The first 10 MiB end with 8 characters of the value; the earlier copy shrinks the body once the value is known.
    const body = `${head}${"p".repeat(limit - head.length - 8)}${secret} tail`;
    const items = [request("1-cut", { method: "GET", url: "{{baseUrl}}/big" }, failing), request("2-reveal", { method: "GET", url: "{{baseUrl}}/login" })];
    const httpClient: HttpClient = {
      send: async (req) => (req.url.endsWith("/big") ? reply(200, body) : reply(200, "{}", { "set-cookie": `sid=${secret}; HttpOnly` })),
    };
    const { report, outputs } = await runAndReport(items, { environment: "test", allowScripts: true, httpClient });
    const cut = report.results[0]?.response?.body ?? "";
    expect(cut.startsWith("x [REDACTED] ppp")).toBe(true);
    expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(limit);
    for (let length = 4; length <= secret.length; length += 1) expect(cut.endsWith(secret.slice(0, length)), String(length)).toBe(false);
    // LogFn streams each result when it completes, before a later request reveals the value; the report, JSON and
    // JUnit are built with the registry as it stands at completion.
    for (const name of ["report", "json", "junit"] as const) expect(outputs[name], name).not.toContain(secret.slice(0, 8));
  }, 60_000);

  it("keeps a Set-Cookie attribute only in its strict syntax and never closes a quote at a backslash", () => {
    const secret = fake("attribute-tail");
    const setCookies = [
      `sid=abc; Expires=Wed, ${secret}`,
      `sid=abc; Expires=Wed,${secret}`,
      `sid=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT, ${secret}`,
      `sid=abc; Path=/,${secret}`,
      `sid=abc; Path=/, ${secret}`,
      `sid=abc; Domain=example.test, ${secret}`,
      `sid=abc; Max-Age=60,${secret}`,
      `sid="start\\"; ${secret}=inside"; Path=/`,
    ];
    const cookies = [`sid="start\\"; ${secret}=inside"`, `a=1; sid="x\\"; ${secret}"`];
    const cases: Array<[string, string]> = [...setCookies.map((value): [string, string] => ["set-cookie", value]), ...cookies.map((value): [string, string] => ["cookie", value])];
    for (const [name, value] of cases) {
      expect(JSON.stringify(redactHeaders({ [name]: value })), value).not.toContain(secret);
      const registry = createCredentialRegistry();
      registry.collectResponse({ headers: { [name]: value } });
      expect(registry.scrub(`echo ${secret}`), value).toBe("echo [REDACTED]");
    }
    // The same fields joined with ", " by a Headers map, as a fetch response gives them.
    for (const value of setCookies) {
      const headers = new Headers();
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", value);
      const result = sanitizeRequestResult({ name: "n", response: { status: 200, headers, body: `echo ${secret}` } });
      expect(JSON.stringify(result), value).not.toContain(secret);
    }
    expect(redactHeaders({ "set-cookie": "sid=abc; Path=/app; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=60; Domain=example.test" })).toEqual({
      "set-cookie": "sid=[REDACTED]; Path=/app; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=60; Domain=example.test",
    });
  });

  it("registers nested form leaves, Digest auth-params and a percent-encoded hostname across every output", async () => {
    const nested = fake("nested-client-secret");
    const digest = fake("digest-response");
    const host = fake("host-label");
    const encodedHost = `%${host.charCodeAt(0).toString(16)}${host.slice(1)}`;
    const items = [
      request(
        "1-form",
        { method: "POST", url: "{{baseUrl}}/token", headers: [{ name: "Content-Type", value: "application/x-www-form-urlencoded" }], body: { type: "form", data: `access_token=/cb?client_secret=${nested}` } },
        failing,
      ),
      request("2-digest", { method: "GET", url: "{{baseUrl}}/digest", headers: [{ name: "Authorization", value: `Digest username="u", realm="r", uri="/digest", response="${digest}"` }] }, failing),
      request("3-host", { method: "GET", url: `https://${encodedHost}.example.test/x` }, failing),
    ];
    const httpClient: HttpClient = { send: async () => reply(400, `echo ${nested} ${digest} ${host}`) };
    const environment = { name: "inline", variables: { baseUrl: "https://api.example.test", api_token: host } };
    const { report, outputs } = await runAndReport(items, { environment, allowScripts: true, httpClient });
    expect(report.results.map((result) => result.status)).toEqual(["failed", "failed", "failed"]);
    expect(report.results[0]?.response?.body).toBe("echo [REDACTED] [REDACTED] [REDACTED]");
    expect(report.results[2]?.url).toBe("https://[REDACTED]/x");
    for (const [name, text] of Object.entries(outputs)) {
      for (const value of [nested, digest, host, encodedHost]) expect(text, `${name} ${value}`).not.toContain(value);
    }
  });

  it("seeds the registry from every item, through folders, before any reporter names the collection", async () => {
    const secret = fake("item-only-bearer");
    const folder: CollectionItem = {
      kind: "folder",
      name: "folder",
      path: "folder",
      children: [request("inner", { method: "GET", url: "https://api.example.test/x", headers: [{ name: "Authorization", value: `Bearer ${secret}` }] })],
    };
    const named: Collection = { info: { name: `c ${secret}`, type: "collection" }, rootDir: "/tmp", environments: {}, items: [folder] };
    const consoleText: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
    const logs = logCollector();
    await runCollection(named, {
      environment: { name: "inline", variables: {} },
      httpClient: { send: async () => reply(200, "{}") },
      reporter: {
        onStart: (...args) => {
          consoleReporter.onStart?.(...args);
          logs.reporter.onStart?.(...args);
        },
      },
    });
    expect(consoleText.join("")).toContain("c [REDACTED]");
    expect(JSON.stringify(logs.records)).toContain("c [REDACTED]");
    // The reporters on their own, given the raw collection.
    const direct = logCollector();
    direct.reporter.onStart?.(named, { environment: "dev" } as never);
    const directConsole: string[] = [];
    createConsoleReporter({ write: (text) => directConsole.push(text), color: false }).onStart?.(named, { environment: "dev" } as never);
    for (const text of [consoleText.join(""), JSON.stringify(logs.records), JSON.stringify(direct.records), directConsole.join("")]) expect(text).not.toContain(secret);
  });

  it("withholds on a non-text header value, stores the hop it validated, and resolves on unprintable thrown values with one send", async () => {
    const objectHeader = fake("object-header");
    const hopToken = fake("hop-snapshot");
    let sends = 0;
    let hopReads = 0;
    const unprintable = Object.create(null) as object;
    const unreadableMessage = new Error("unused");
    Object.defineProperty(unreadableMessage, "message", { get: () => { throw unreadableMessage; } });
    const responses: Record<string, () => HttpClientResponse> = {
      "/object": () => ({ ...reply(400, `echo ${objectHeader}`), headers: { authorization: { value: objectHeader } } as never }),
      "/hop": () => ({
          ...reply(400, `echo ${hopToken}`),
          redirects: [
            {
              status: 302,
              get url() {
                hopReads += 1;
                return hopReads === 1 ? `https://api.example.test/cb?access_token=${hopToken}` : (undefined as never);
              },
              location: "/hop",
              duration: 1,
            },
          ],
        }),
      "/null-proto": () => Object.defineProperty({ ...reply(400, ""), body: undefined as never }, "body", { get: () => { throw unprintable; } }) as HttpClientResponse,
      "/message": () => Object.defineProperty({ ...reply(400, ""), body: undefined as never }, "body", { get: () => { throw unreadableMessage; } }) as HttpClientResponse,
    };
    const httpClient: HttpClient = {
      send: async (req) => {
        sends += 1;
        return responses[new URL(req.url).pathname]!();
      },
    };
    // Numbered names keep the run order (items run sorted by name).
    const items = Object.keys(responses).map((path, index) => request(`${index + 1}-${path.slice(1)}`, { method: "GET", url: `{{baseUrl}}${path}` }, failing));
    const { report, all } = await runAndReport(items, { environment: "test", allowScripts: true, httpClient, retries: 1 });
    expect(sends).toBe(4);
    expect(report.results[0]?.response?.body).toBe(WITHHELD);
    expect(report.results[1]?.response?.body).toBe("echo [REDACTED]");
    expect(report.results[1]?.response?.redirects?.[0]?.url).toBe("https://api.example.test/cb?access_token=[REDACTED]");
    expect(report.results[2]?.status).toBe("error");
    expect(report.results[3]?.status).toBe("error");
    for (const value of [objectHeader, hopToken]) expect(all).not.toContain(value);
  });

  it("does not register identifier codes or plain cookie values, but still scrubs an opaque code and a session cookie", async () => {
    const opaque = `${fake("opaque-code")}9Z`;
    const session = fake("session-cookie");
    const items = [
      request("1-codes", { method: "GET", url: "{{baseUrl}}/a?code=HTTP_404" }),
      request("2-validation", { method: "GET", url: "{{baseUrl}}/b?code=VALIDATION_ERROR" }),
      request("3-opaque", { method: "GET", url: `{{baseUrl}}/c?code=${opaque}` }),
      request("4-cookies", { method: "GET", url: "{{baseUrl}}/cookies" }),
      request("5 HTTP_404 in dark mode accepted", { method: "GET", url: "{{baseUrl}}/echo" }, testScript(`test("echo", function() { expect(res.body).to.equal("HTTP_404 dark"); });`)),
    ];
    const echoed = `HTTP_404 VALIDATION_ERROR dark mode accepted ${opaque} ${session}`;
    const httpClient: HttpClient = {
      send: async (req) =>
        req.url.endsWith("/cookies")
          ? reply(200, "{}", { "set-cookie": `theme=dark; Path=/\nconsent=accepted\nsession=${session}; HttpOnly` })
          : reply(200, req.url.endsWith("/echo") ? echoed : "{}"),
    };
    // The same rule for a cookie jar: theme=dark there is not registered either.
    const cookieJar = createCookieJar();
    cookieJar.set("theme", "dark", "https://api.example.test/");
    const { report, all } = await runAndReport(items, { environment: "test", allowScripts: true, httpClient, cookieJar });
    const last = report.results[4];
    expect(last?.name).toBe("5 HTTP_404 in dark mode accepted");
    expect(last?.response?.body).toBe("HTTP_404 VALIDATION_ERROR dark mode accepted [REDACTED] [REDACTED]");
    expect(last?.assertions[0]).toMatchObject({ expected: "HTTP_404 dark" });
    for (const value of [opaque, session]) expect(all).not.toContain(value);
  });

  it("redacts every base body key as key=V in a URL path segment, query, fragment and text", () => {
    const secret = fake("base-key-path");
    const keys = ["apiKey", "api_key", "authorization", "bearer", "code", "handoffCode", "otp", "password", "refreshToken", "sessionToken", "token"];
    for (const key of keys) {
      for (const url of [`https://h.example.test/path/${key}=${secret}?view=full`, `https://h.example.test/x?${key}=${secret}`, `https://h.example.test/x#${key}=${secret}`]) {
        expect(redactUrl(url), url).not.toContain(secret);
        expect(redactText(`see ${url} now`), url).not.toContain(secret);
      }
      expect(redactText(`note ${key}=${secret}`), key).not.toContain(secret);
    }
    expect(redactText(`see https://h.example.test/path/token=${secret}?view=full`)).toBe("see https://h.example.test/path/token=[REDACTED]");
  });
});

/** Every output of a run: the returned report, JSON, failed JUnit, console and LogFn. */
async function runAndReportAll(items: CollectionItem[], options: Parameters<typeof runCollection>[1]) {
  const json: string[] = [];
  const consoleText: string[] = [];
  const logs = logCollector();
  const jsonReporter = createJsonReporter({ write: (text) => json.push(text) });
  const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
  const report = await runCollection(collection(items), {
    ...options,
    reporter: {
      onRequestStart: (item) => consoleReporter.onRequestStart?.(item),
      onRequestComplete: (result) => {
        logs.reporter.onRequestComplete?.(result);
        consoleReporter.onRequestComplete?.(result);
      },
      onComplete: (completed) => {
        jsonReporter.onComplete?.(completed);
        consoleReporter.onComplete?.(completed);
      },
    },
  });
  const outputs = { report: JSON.stringify(report), json: json.join(""), junit: reportToJUnitXml(report), console: consoleText.join(""), logfn: JSON.stringify(logs.records) };
  return { report, outputs };
}

describe("round 12 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);

  it("registers exactly what the structured passes redact, in every structured position and across every output", async () => {
    // Strong names carry an identifier-shaped value; weak names (code) are registered only when opaque.
    const value = fake("structured-leaf");
    const opaque = `${fake("weak-leaf")}7Q`;
    const withBom = `﻿${value}`;
    const nested = (text: string) => encodeURIComponent(text);
    const urls: Array<[string, string]> = [
      [`https://h.example.test/verify/token=${value}`, value],
      [`https://h.example.test/verify/token=${value}/more`, value],
      [`https://h.example.test/a;x=1;totp=${value}/b`, value],
      [`https://h.example.test/a;passcode=${opaque}`, opaque],
      [`https://h.example.test/a;jsessionid=${value}`, value],
      [`https://h.example.test/#/callback?state=ready&code=${opaque}`, opaque],
      [`https://h.example.test/?next=${nested(`email=u@example.test&access_token=${value}`)}`, value],
      [`https://h.example.test/?next=${nested(`email=u@example.test#&client_secret=${value}`)}`, value],
      [`https://h.example.test/?next=${nested(`/cb?state=s&password=${value}`)}`, value],
      [`https://h.example.test/#next=${nested(`?refresh_token=${value}`)}`, value],
      [`https://h.example.test/x?access_token=%EF%BB%BF${value}`, withBom],
    ];
    for (const [url, carried] of urls) {
      expect(redactUrl(url), url).not.toContain(carried);
      const registry = createCredentialRegistry();
      registry.collectRequest({ url });
      expect(registry.scrub(`echo ${carried}`), url).toBe("echo [REDACTED]");
      // The same query or fragment as a form body.
      const query = new URL(url).search.slice(1) || new URL(url).hash.slice(1);
      if (query.includes("=") && !query.startsWith("/")) {
        expect(redactBody(query, { contentType: "application/x-www-form-urlencoded" }), query).not.toContain(carried);
        const form = createCredentialRegistry();
        form.collectRequest({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: query });
        expect(form.scrub(`echo ${carried}`), query).toBe("echo [REDACTED]");
      }
    }
    const structured: Array<[Record<string, string>, string | undefined]> = [
      [{ cookie: `theme="a; b"; sid=${value}` }, undefined],
      [{ cookie: `theme="open, sid=${value}` }, undefined],
      [{ "content-type": "application/json" }, JSON.stringify({ name: "code", header: "Authorization", value })],
      [{ "content-type": "application/json" }, JSON.stringify({ value, header: "Authorization", name: "code" })],
      [{ "content-type": "application/json" }, JSON.stringify([{ field: "state", key: "X-Api-Key", content: value }])],
    ];
    for (const [headers, body] of structured) {
      const label = JSON.stringify([headers, body]);
      expect(JSON.stringify(redactHeaders(headers)) + redactBody(body, { contentType: headers["content-type"] }), label).not.toContain(value);
      const registry = createCredentialRegistry();
      registry.collectRequest({ headers, body });
      expect(registry.scrub(`echo ${value}`), label).toBe("echo [REDACTED]");
    }
    // A known value spanning path segments is matched in the decoded whole path.
    const spanning = createCredentialRegistry();
    spanning.add(`${fake("span")}/auth pass`);
    expect(redactUrl(`https://h.example.test/${fake("span")}/auth%20pass`, { registry: spanning })).not.toContain("auth%20pass");

    const items = urls.map(([url], index) => request(`${String(index).padStart(2, "0")}-position`, { method: "GET", url }, failing));
    items.push(request("99-cookie", { method: "GET", url: "{{baseUrl}}/c", headers: [{ name: "Cookie", value: `theme="a; b"; sid=${value}` }] }, failing));
    const echoed = `echo ${value} ${opaque} ${withBom}`;
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient: { send: async () => reply(400, echoed) } });
    expect(report.results.every((result) => result.status === "failed")).toBe(true);
    for (const [name, text] of Object.entries(outputs)) {
      for (const carried of [value, opaque]) expect(text, `${name} ${carried}`).not.toContain(carried);
    }
  });

  it("splits a non-rooted nested value as parameters, withholds an unparsable Set-Cookie field, and keeps header fields apart until display", async () => {
    const value = fake("field-boundary");
    const proofs = [fake("first-proof"), fake("second-proof")];
    expect(redactUrl(`https://app.example.test/?next=email%3Du%40x.test%26access_token%3D${value}`)).toBe("https://app.example.test/?next=email%3Du%40x.test%26access_token%3D[REDACTED]");
    expect(redactUrl(`https://app.example.test/?next=user%40x.test`)).toBe("https://app.example.test/?next=user%40x.test");
    expect(redactHeaders({ "set-cookie": `invalid; Path=/${value}` })).toEqual({ "set-cookie": "[REDACTED]" });
    // Header names are own properties: toString, constructor and __proto__ stay headers.
    const names = [["toString", "a"], ["constructor", "b"], ["__proto__", "c"]];
    const redacted = redactHeaders(names as never);
    expect(Object.entries(redacted)).toEqual(names);
    const sanitized = sanitizeRequestResult({ name: "n", response: { status: 200, headers: names, body: "{}" } });
    expect(Object.entries(sanitized.response.headers)).toEqual(names);

    const fields = [["set-cookie", `theme="open`], ["set-cookie", `sid=${value}; Path=/`], ["x-proof", proofs[0]], ["x-proof", proofs[1]]];
    const items = [request("fields", { method: "GET", url: "{{baseUrl}}/f" }, failing)];
    const httpClient: HttpClient = { send: async () => reply(400, `echo ${value} ${proofs.join(" ")}`, fields) };
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient, redactHeaders: ["x-proof"] });
    expect(report.results[0]?.response?.body).toBe("echo [REDACTED] [REDACTED] [REDACTED]");
    // Each field was collected on its own; the display map joins Set-Cookie fields by a line break.
    expect(report.results[0]?.response?.headers).toEqual({ "set-cookie": "theme=[REDACTED]\nsid=[REDACTED]; Path=/", "x-proof": "[REDACTED]" });
    for (const [name, text] of Object.entries(outputs)) {
      for (const item of [value, ...proofs]) expect(text, `${name} ${item}`).not.toContain(item);
    }
  });

  it("never fails a send or emits what a response read threw, and withholds an echo behind an unparsable hop location", async () => {
    const value = fake("transport-read");
    let fetches = 0;
    const unreadableHead = {
      status: 302,
      headers: { get: (name: string) => (name === "location" ? "/final" : null), forEach: () => { throw new Error("enumeration failed"); } },
      text: async () => "",
    };
    const fetchClient = createFetchHttpClient({
      fetchImpl: (async (url: string) => {
        fetches += 1;
        return new URL(url).pathname === "/final" ? new Response(`echo ${value}`, { status: 200 }) : unreadableHead;
      }) as unknown as typeof fetch,
    });
    const first = await runAndReportAll([request("redirect", { method: "GET", url: "{{baseUrl}}/start" })], { environment: "test", httpClient: fetchClient, retries: 1 });
    expect(fetches).toBe(2);
    expect(first.report.results[0]).toMatchObject({ status: "passed", statusCode: 200, response: { body: WITHHELD } });
    expect(first.report.results[0]?.warnings?.join(" ")).toContain("Response headers of a redirect hop could not be read");

    let sends = 0;
    const responses: Record<string, () => HttpClientResponse> = {
      "/getter": () => Object.defineProperty({ ...reply(200, "") }, "body", { get: () => { throw new Error(`x ${value}`); } }) as HttpClientResponse,
      "/hop": () => ({ ...reply(400, `echo ${value}`), redirects: [{ status: 302, url: "https://api.example.test/hop", location: `https://example.test:bad/p?token=${value}`, duration: 1 }] }),
    };
    const httpClient: HttpClient = {
      send: async (req) => {
        sends += 1;
        return responses[new URL(req.url).pathname]!();
      },
    };
    const items = [request("1-getter", { method: "GET", url: "{{baseUrl}}/getter" }, failing), request("2-hop", { method: "GET", url: "{{baseUrl}}/hop" }, failing)];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient, retries: 1 });
    expect(sends).toBe(2);
    expect(report.results[0]).toMatchObject({ status: "error", error: WITHHELD });
    expect(report.results[1]?.response?.body).toBe(WITHHELD);
    for (const [name, text] of Object.entries(outputs)) expect(text, name).not.toContain(value);

    // A reporter used on its own: a primitive response is unreadable, so what derives from it is withheld.
    const direct = logCollector();
    direct.reporter.onRequestComplete?.({
      name: "n",
      path: "n.yml",
      method: "GET",
      url: "https://api.example.test/x",
      status: "failed",
      duration: 1,
      assertions: [{ name: "echo", passed: false, actual: `got ${value}` }],
      response: `echo ${value}` as never,
    });
    expect(JSON.stringify(direct.records)).not.toContain(value);
  });

  it("resolves item templates with the supplied variables at a reporter's own boundary", () => {
    const value = fake("template-id");
    const item = request(`call ${value}`, { method: "GET", url: "https://api.example.test/x", headers: [{ name: "Authorization", value: "Bearer {{id}}" }] });
    const named: Collection = { info: { name: `c ${value}`, type: "collection" }, rootDir: "/tmp", environments: { dev: { name: "dev", variables: { id: value } } }, items: [item] };
    const result = {
      name: `call ${value}`,
      path: `call ${value}.yml`,
      method: "GET",
      url: "https://api.example.test/x",
      status: "error" as const,
      duration: 1,
      assertions: [],
      error: `rejected ${value}`,
      request: { method: "GET", url: "https://api.example.test/x", headers: { "x-trace": value } },
    };
    for (const environment of [{ name: "inline", variables: { id: value } }, "dev"]) {
      const logs = logCollector();
      const consoleText: string[] = [];
      const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
      for (const reporter of [logs.reporter, consoleReporter]) {
        reporter.onStart?.(named, { environment } as never);
        reporter.onRequestStart?.(item);
        reporter.onRequestComplete?.(result);
      }
      const text = JSON.stringify(logs.records) + consoleText.join("");
      expect(text).toContain("c [REDACTED]");
      expect(text, JSON.stringify(environment)).not.toContain(value);
    }
  });

  it("registers a weak name's value only when opaque in every position, and keeps text after a URL token", () => {
    for (const url of ["https://h.example.test/validate?state=failed&code=VALIDATION_ERROR", "https://h.example.test/x;code=VALIDATION_ERROR", "https://h.example.test/#state=s&code=HTTP_404"]) {
      const registry = createCredentialRegistry();
      registry.collectRequest({ url });
      expect(registry.scrub("expected VALIDATION_ERROR HTTP_404"), url).toBe("expected VALIDATION_ERROR HTTP_404");
    }
    const opaque = `${fake("callback-code")}4K`;
    const registry = createCredentialRegistry();
    registry.collectRequest({ url: `https://h.example.test/cb?state=s&code=${opaque}` });
    expect(registry.scrub(`echo ${opaque}`)).toBe("echo [REDACTED]");
    const secret = fake("url-extent");
    expect(redactText(`see https://example.test/?token=${secret} #fragment`)).toBe("see https://example.test/?token=[REDACTED] #fragment");
  });

  it("redacts every base body key as key=V inside an opaque-path URL token in text", () => {
    const secret = fake("opaque-path");
    const keys = ["apiKey", "api_key", "authorization", "bearer", "code", "handoffCode", "otp", "password", "refreshToken", "sessionToken", "token"];
    for (const key of keys) {
      for (const token of [`mailto:${key}=${secret}?subject=safe`, `urn:example:${key}=${secret}`, `foo:${key}=${secret}&x=1#f`, `mailto:a@example.test?${key}=${secret}`]) {
        expect(redactText(`see ${token} now`), token).not.toContain(secret);
        expect(redactUrl(token), token).not.toContain(secret);
      }
    }
    expect(redactText(`see mailto:token=${secret}?subject=safe`)).toBe("see mailto:token=[REDACTED]");
  });

  it("sanitizes a result whose hop host holds a known value identically on every pass, keeping port, path, query and safe references", () => {
    const label = fake("host-known");
    const registry = createCredentialRegistry();
    registry.add(label);
    const origin = `https://${label}.example.test:8443`;
    const result = {
      name: "n",
      url: `${origin}/x?page=2`,
      request: { method: "GET", url: `${origin}/x?page=2`, headers: { referer: `${origin}/from?page=1` } },
      response: {
        status: 200,
        headers: { location: "https://safe.example.test/next?view=1", "content-location": "/public?view=detail", referer: `${origin}/cb?token=abc` },
        body: "{}",
        redirects: [
          { status: 302, url: `${origin}/x?page=2`, location: "/public?view=detail", duration: 1 },
          { status: 302, url: "https://safe.example.test/a", location: "/public?view=detail", duration: 1 },
        ],
      },
    };
    const once = sanitizeRequestResult(result, { registry });
    const twice = sanitizeRequestResult(once, { registry });
    const report = sanitizeRunReport({ results: [once] }, { registry });
    expect(twice).toEqual(once);
    expect(report.results[0]).toEqual(once);
    expect(once.url).toBe("https://[REDACTED]:8443/x?page=2");
    expect(once.response.headers).toEqual({
      location: "https://safe.example.test/next?view=1",
      // Resolved against the final URL (the safe hop's target): nothing to redact, so it stays as written.
      "content-location": "/public?view=detail",
      referer: "https://[REDACTED]:8443/cb?token=[REDACTED]",
    });
    expect(once.response.redirects[0]).toMatchObject({ url: "https://[REDACTED]:8443/x?page=2", location: "https://[REDACTED]:8443/public?view=detail" });
    // A relative reference from a safe hop stays as written on every pass.
    expect(once.response.redirects[1]).toMatchObject({ url: "https://safe.example.test/a", location: "/public?view=detail" });
    expect(JSON.stringify(once)).not.toContain(label);
  });
});

/** A direct report of results that never went through the runner, in every reporter: JSON, failed JUnit, console and LogFn. */
function reportDirectly(results: unknown[]) {
  const json: string[] = [];
  const consoleText: string[] = [];
  const logs = logCollector();
  const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
  for (const result of results) {
    logs.reporter.onRequestComplete?.(result as never);
    consoleReporter.onRequestComplete?.(result as never);
  }
  const report = { id: "r", collectionName: "c", environment: "e", startedAt: "", completedAt: "", duration: 1, results, summary: { total: 1, passed: 0, failed: 1, skipped: 0, errors: 0, duration: 1 } } as unknown as RunReport;
  createJsonReporter({ write: (text) => json.push(text) }).onComplete?.(report);
  return { json: json.join(""), junit: reportToJUnitXml(report), console: consoleText.join(""), logfn: JSON.stringify(logs.records) };
}

describe("round 13 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  it("keeps a collection failure on a retried attempt or a received hop sticky, with status and attempt count kept", async () => {
    const value = fake("retried-provenance");
    let sends = 0;
    const retried: HttpClient = {
      send: async () => ((sends += 1), sends === 1 ? reply(503, "{}", { location: `https://example.test:bad/p?token=${value}` }) : reply(200, `echo ${value}`)),
    };
    const first = await runAndReportAll([request("retried", { method: "GET", url: "{{baseUrl}}/r" }, failing)], { environment: "test", allowScripts: true, retries: 1, httpClient: retried });
    expect(sends).toBe(2);
    expect(first.report.results[0]).toMatchObject({ status: "failed", statusCode: 200, response: { status: 200, body: WITHHELD }, assertions: [{ passed: false, actual: WITHHELD }] });
    expect(first.report.results[0]?.attempts?.map((attempt) => [attempt.attempt, attempt.statusCode])).toEqual([[1, 503], [2, 200]]);
    expect(first.report.results[0]?.warnings).toContain(PROVENANCE_WARNINGS.collection);
    expectAbsent(first.outputs, [value]);

    // The fetch client: a 302 with a valid Location and an unparseable Content-Location the redirect record omits.
    let fetches = 0;
    const fetchClient = createFetchHttpClient({
      fetchImpl: (async (url: string) => {
        fetches += 1;
        if (new URL(url).pathname === "/final") return new Response(`echo ${value}`, { status: 200 });
        return new Response(null, { status: 302, headers: { location: "/final", "content-location": `https://example.test:bad/p?token=${value}` } });
      }) as unknown as typeof fetch,
    });
    const hop = await runAndReportAll([request("hop", { method: "GET", url: "{{baseUrl}}/start" }, failing)], { environment: "test", allowScripts: true, httpClient: fetchClient });
    expect(fetches).toBe(2);
    expect(hop.report.results[0]).toMatchObject({ status: "failed", statusCode: 200, response: { body: WITHHELD } });
    expectAbsent(hop.outputs, [value]);
  });

  it("runs every collector of a direct result and keeps only the allow-list under incomplete provenance", () => {
    const value = fake("direct-key");
    // A bad top-level URL does not stop the response collector: the x-api-key echoed in the name is scrubbed.
    const named = {
      name: `call ${value}`,
      path: `dir/${value}.yml`,
      method: "GET",
      url: "https://example.test:bad/x",
      status: "failed",
      statusCode: 200,
      duration: 3,
      assertions: [{ name: "status", passed: false }],
      response: { status: 200, headers: { "x-api-key": value }, body: "{}", size: 2 },
    };
    const sanitized = sanitizeRequestResult(named);
    expect(sanitized).toMatchObject({ name: "call [REDACTED]", path: "dir/[REDACTED].yml", method: "GET", status: "failed", statusCode: 200, duration: 3 });
    expectAbsent(reportDirectly([named]), [value]);

    // A response whose header map cannot be read: every member but the allow-list is withheld.
    const opaque = `${fake("unknown-carrier")}9Zq`;
    const unreadable = Object.defineProperty({}, "x-token", { enumerable: true, get: () => { throw new Error("unavailable"); } });
    const broken = {
      name: "broken",
      path: "broken.yml",
      method: "GET",
      url: "https://api.example.test/b",
      status: "failed",
      statusCode: 200,
      duration: 4,
      meta: opaque,
      warnings: [`saw ${opaque}`, PROVENANCE_WARNINGS.headers],
      attempts: [{ attempt: 1, statusCode: 200, duration: 4, note: opaque }],
      assertions: [{ name: "a", passed: false, extra: opaque }, { name: "b", passed: opaque }],
      request: { method: "GET", url: `https://api.example.test/b?q=${opaque}`, headers: { "x-trace": opaque } },
      response: { status: 200, headers: unreadable, body: "b", size: 1, extra: opaque },
    };
    const out = sanitizeRequestResult(broken) as unknown as Record<string, unknown>;
    expect(out).toMatchObject({
      name: "broken",
      path: "broken.yml",
      method: "GET",
      url: WITHHELD,
      status: "failed",
      statusCode: 200,
      duration: 4,
      meta: WITHHELD,
      warnings: [WITHHELD, PROVENANCE_WARNINGS.headers],
      attempts: [{ attempt: 1, statusCode: 200, duration: 4, note: WITHHELD }],
      assertions: [{ name: WITHHELD, passed: false, extra: WITHHELD }, { name: WITHHELD, passed: WITHHELD }],
      request: { method: "GET", url: WITHHELD, headers: { "x-trace": WITHHELD } },
      response: { status: 200, size: 1, body: WITHHELD, extra: WITHHELD },
    });
    expectAbsent(reportDirectly([broken]), [opaque]);
  });

  it("reads each response header once into the snapshot scripts and the report share", async () => {
    const values = [fake("first-read"), fake("second-read")];
    let reads = 0;
    let sends = 0;
    const headers = Object.defineProperty({ "content-type": "text/plain" }, "authorization", { enumerable: true, get: () => values[Math.min(reads++, 1)] });
    const httpClient: HttpClient = { send: async () => ((sends += 1), reply(200, "ok", headers)) };
    const script = testScript(`test("auth " + res.headers.authorization, function() { expect(res.headers.authorization).to.equal("other"); });`);
    const { report, outputs } = await runAndReportAll([request("getter", { method: "GET", url: "{{baseUrl}}/g" }, script)], { environment: "test", allowScripts: true, httpClient });
    expect(sends).toBe(1);
    expect(reads).toBe(1);
    expect(report.results[0]).toMatchObject({ status: "failed", statusCode: 200, assertions: [{ passed: false }] });
    expectAbsent(outputs, values);
  });

  it("reads a nested absolute URL with userinfo as a URL, and as a list too when it has =, in every position", () => {
    const value = fake("nested-userinfo");
    const nested = [
      `https:alice:t=${value}@host.example.test/p`,
      `http:user=1:${value}@host.example.test/p`,
      ` https://a=b:${value}@host.example.test/p`,
      `\thttps://a=b:${value}@host.example.test/p`,
      `https:\t//a=b:${value}@host.example.test/p`,
      `https://a=b:${value}@host.example.test/p`,
      `https:alice:${value}@host.example.test/p`,
      `https://alice:${value}@host.example.test/p?x=1&access_token=${value}`,
    ];
    for (const text of nested) {
      // The parser reads userinfo in each of these.
      expect(new URL(text).password || new URL(text).username, JSON.stringify(text)).not.toBe("");
      const encoded = encodeURIComponent(text);
      for (const url of [`https://app.example.test/?next=${encoded}&page=2`, `https://app.example.test/#next=${encoded}&page=2`]) {
        const redacted = redactUrl(url);
        expect(decodeURIComponent(redacted), url).not.toContain(value);
        expect(redacted, url).toContain("page=2");
        const registry = createCredentialRegistry();
        registry.collectRequest({ url });
        expect(registry.scrub(`echo ${value}`), url).toBe("echo [REDACTED]");
      }
      const form = `next=${encoded}&page=2`;
      const body = redactBody(form, { contentType: "application/x-www-form-urlencoded" });
      expect(decodeURIComponent(body), form).not.toContain(value);
      expect(body).toContain("page=2");
      const registry = createCredentialRegistry();
      registry.collectRequest({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
      expect(registry.scrub(`echo ${value}`), form).toBe("echo [REDACTED]");
    }
    // A nested value that is not an absolute URL stays a list (no regression of the round-12 reading).
    expect(redactUrl(`https://app.example.test/?next=email%3Du%40x.test%26access_token%3D${value}`)).toBe("https://app.example.test/?next=email%3Du%40x.test%26access_token%3D[REDACTED]");
  });

  it("withholds a Set-Cookie field whose first pair is not token=value, and registers what URL-valued headers redact", async () => {
    const value = fake("cookie-attribute");
    for (const field of [`bad name=first; Path=/${value}`, `(x)=1; Domain=${value}`, `=first; Path=/${value}`, `a b=c; Max-Age=1; Path=/${value}`]) {
      expect(redactHeaders({ "set-cookie": field }), field).toEqual({ "set-cookie": "[REDACTED]" });
    }
    // A valid first pair keeps its strict attributes.
    expect(redactHeaders({ "set-cookie": "sid=x; Path=/app; HttpOnly" })).toEqual({ "set-cookie": "sid=[REDACTED]; Path=/app; HttpOnly" });

    const link = fake("link-token");
    const refresh = fake("refresh-url-token");
    const headers = {
      "set-cookie": `bad name=first; Path=/${value}`,
      link: `<https://h.example.test/next?access_token=${link}>; rel="next"`,
      refresh: `0; url=https://h.example.test/cb?access_token=${refresh}`,
    };
    const httpClient: HttpClient = { send: async () => reply(400, `echo ${link} ${refresh}`, headers) };
    const { report, outputs } = await runAndReportAll([request("headers", { method: "GET", url: "{{baseUrl}}/h" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]?.response?.body).toBe("echo [REDACTED] [REDACTED]");
    expect(report.results[0]?.response?.headers?.["set-cookie"]).toBe("[REDACTED]");
    expectAbsent(outputs, [value, link, refresh]);
  });

  it("registers a credential a script assigns when it assigns it, before the script removes it and throws", async () => {
    const variable = fake("assigned-session");
    const header = fake("assigned-header");
    let sends = 0;
    const httpClient: HttpClient = { send: async () => ((sends += 1), reply(200, "{}")) };
    const pre = (code: string) => ({ runtime: { scripts: [{ type: "pre-request" as const, code }] } });
    const items = [
      request("1-variable", { method: "GET", url: "{{baseUrl}}/v" }, pre(`env.set("session_token", ${JSON.stringify(variable)}); env.unset("session_token"); throw new Error("rejected " + ${JSON.stringify(variable)});`)),
      request("2-property", { method: "GET", url: "{{baseUrl}}/p" }, pre(`env.session_token = ${JSON.stringify(variable)}; env.unset("session_token"); throw new Error("rejected " + ${JSON.stringify(variable)});`)),
      request("3-header", { method: "GET", url: "{{baseUrl}}/h" }, pre(`req.headers["x-api-key"] = ${JSON.stringify(header)}; delete req.headers["x-api-key"]; throw new Error("rejected " + ${JSON.stringify(header)});`)),
      request("4-headers-object", { method: "GET", url: "{{baseUrl}}/o" }, pre(`req.headers = { authorization: "Bearer " + ${JSON.stringify(header)} }; req.headers = {}; throw new Error("rejected " + ${JSON.stringify(header)});`)),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(sends).toBe(0);
    expect(report.results.map((result) => result.status)).toEqual(["error", "error", "error", "error"]);
    expect(report.results[0]?.error).toBe("Pre-request script failed: Error: rejected [REDACTED]");
    expectAbsent(outputs, [variable, header]);
  });

  it("trims a dangling prefix of the longest registered spelling from a cut body", () => {
    // A credential whose percent-encoded form (6 characters per letter) is longer than 64 KiB.
    const value = `${fake("long")}-${"é".repeat(15_000)}`;
    const encoded = encodeURIComponent(value);
    expect(encoded.length).toBeGreaterThan(80_000);
    const registry = createCredentialRegistry();
    registry.add(value);
    // The body holds only the start of the encoded value (no whole copy to scrub), and is cut through it.
    const body = `start ${encoded.slice(0, 75_000)}`;
    const out = sanitizeRequestResult({ name: "cut", response: { status: 200, headers: {}, body } }, { registry, bodyLimit: 72_000 });
    expect(out.response?.body).toBe("start ");
  });
});

describe("round 14 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };

  it("reads a fetch response head once, never resends on a failed read, and taints the item on a non-text hop value", async () => {
    const value = fake("head-read");
    // forEach works once (and then throws), or always throws; the send completed either way.
    const head = (reads: number) => {
      let left = reads;
      return {
        get: (name: string) => (name === "x-api-key" ? value : null),
        forEach: (visit: (value: string, name: string) => void) => {
          if (left-- <= 0) throw new Error("head already read");
          visit("text/plain", "content-type");
        },
      };
    };
    for (const reads of [1, 0]) {
      let fetches = 0;
      const httpClient = createFetchHttpClient({
        fetchImpl: (async () => ((fetches += 1), { status: 200, headers: head(reads), text: async () => `echo ${value}` })) as unknown as typeof fetch,
      });
      const { report, outputs } = await runAndReportAll([request("head", { method: "GET", url: "{{baseUrl}}/h" }, failing)], { environment: "test", allowScripts: true, retries: 2, httpClient });
      expect(fetches, `reads ${reads}`).toBe(1);
      expect(report.results[0]).toMatchObject({ status: "failed", statusCode: 200 });
      if (reads === 0) {
        expect(report.results[0]?.response?.body).toBe(WITHHELD);
        expect(report.results[0]?.warnings).toContain(PROVENANCE_WARNINGS.headers);
        expectAbsent(outputs, [value]);
      }
    }

    // A custom client's hop whose header value is not text: its credentials are unknown, so the later echo is withheld.
    let sends = 0;
    const hopClient: HttpClient = {
      send: async (sent) => {
        sends += 1;
        sent.onReceived?.({ url: "https://api.example.test/h", status: 302, headers: { "x-api-key": { toString: () => value } as unknown as string, location: "/y" } });
        return reply(200, `echo ${value}`);
      },
    };
    const hop = await runAndReportAll([request("hop", { method: "GET", url: "{{baseUrl}}/h" }, failing)], { environment: "test", allowScripts: true, httpClient: hopClient });
    expect(sends).toBe(1);
    expect(hop.report.results[0]).toMatchObject({ status: "failed", statusCode: 200, response: { body: WITHHELD }, assertions: [{ passed: false, actual: WITHHELD }] });
    expect(hop.report.results[0]?.attempts).toHaveLength(1);
    expectAbsent(hop.outputs, [value]);
  });

  it("reads dot segments, cookie attributes, padded scheme-relative values and # keys from their raw spelling", async () => {
    const value = fake("raw-spelling");
    const vectors = [
      `https://h.example.test/token=${value}/../safe?page=2`,
      `https://h.example.test/a;token=${value}/../safe?page=2`,
      `https://h.example.test/x/token=${value}/%2e%2e/safe?page=2`,
      `https://a.example.test/?next=${encodeURIComponent(` //user:t=${value}@host.example.test/p`)}&page=2`,
      `https://a.example.test/?next=${encodeURIComponent(`\t//user:t=${value}@host.example.test/p`)}&page=2`,
      `https://a.example.test/x?r=${encodeURIComponent(`cb#access_token=${value}`)}&page=2`,
      `https://a.example.test/x?page=2#app#pwd=${value}`,
    ];
    for (const url of vectors) {
      expect(redactUrl(url), url).not.toContain(value);
      expect(redactUrl(url), url).toContain("page=2");
      expect(redactText(`see ${url} now`), url).not.toContain(value);
      const registry = createCredentialRegistry();
      registry.collectRequest({ url });
      expect(registry.scrub(`echo ${value}`), url).toBe("echo [REDACTED]");
    }
    // A weak key after a nested # is redacted too (its identifier-shaped value is not registered, by the weak-name rule).
    expect(redactUrl(`https://a.example.test/x?r=${encodeURIComponent(`cb#state=${value}`)}`)).toBe("https://a.example.test/x?r=cb%23state%3D[REDACTED]");
    for (const attribute of [`Path=/cb?access_token=${value}`, `Path=/cb#token=${value}`, `Path=/cb=${value}`]) {
      const field = `sid=x; ${attribute}; HttpOnly`;
      expect(redactHeaders({ "set-cookie": field })["set-cookie"], field).toBe("sid=[REDACTED]; Path=[REDACTED]; HttpOnly");
    }
    expect(redactHeaders({ "set-cookie": "sid=x; Path=/app; HttpOnly" })["set-cookie"]).toBe("sid=[REDACTED]; Path=/app; HttpOnly");

    const cookie = fake("cookie-path");
    const location = fake("dot-location");
    const httpClient: HttpClient = {
      send: async () => reply(200, `echo ${cookie} ${location}`, { "set-cookie": `sid=x; Path=/cb?access_token=${cookie}`, location: `https://h.example.test/token=${location}/../safe?page=2` }),
    };
    const { outputs } = await runAndReportAll([request("raw", { method: "GET", url: "{{baseUrl}}/r" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expectAbsent(outputs, [cookie, location]);
  });

  it("registers what a script writes through any API, cookie jar included, and the token after any auth scheme", async () => {
    const value = fake("script-store");
    let sends = 0;
    const httpClient: HttpClient = { send: async () => ((sends += 1), reply(200, "{}")) };
    const v = JSON.stringify(value);
    const pre = (code: string) => ({ runtime: { scripts: [{ type: "pre-request" as const, code: `${code} throw new Error("rejected " + ${v});` }] } });
    const items = [
      request("1-jar-set", { method: "GET", url: "{{baseUrl}}/1" }, pre(`cookies.set("session", ${v}, "https://api.example.test/"); cookies.delete("session", "https://api.example.test/");`)),
      request("2-jar-store", { method: "GET", url: "{{baseUrl}}/2" }, pre(`cookies.storeFromResponse("https://api.example.test/", ["session=" + ${v}]); cookies.clear();`)),
      request("3-define-url", { method: "GET", url: "{{baseUrl}}/3" }, pre(`Object.defineProperty(req, "url", { value: "https://api.example.test/?token=" + ${v}, writable: true, configurable: true, enumerable: true }); req.url = "https://api.example.test/";`)),
      request("4-accessor", { method: "GET", url: "{{baseUrl}}/4" }, pre(`Object.defineProperty(req.headers, "authorization", { get() { return "Bearer " + ${v}; }, enumerable: true, configurable: true }); delete req.headers.authorization;`)),
      request("5-realm-headers", { method: "GET", url: "{{baseUrl}}/5" }, pre(`req.headers = { "x-api-key": ${v} }; req.headers = {};`)),
      request("6-define-env", { method: "GET", url: "{{baseUrl}}/6" }, pre(`Object.defineProperty(env, "api_token", { value: ${v}, configurable: true, enumerable: true, writable: true }); env.unset("api_token");`)),
    ];
    // Each item alone, so no item's value is registered by another.
    for (const item of items) {
      const { report, outputs } = await runAndReportAll([item], { environment: "test", allowScripts: true, httpClient, cookieJar: createCookieJar() });
      expect(report.results[0]?.status, item.name).toBe("error");
      expectAbsent(outputs, [value]);
    }
    expect(sends).toBe(0);

    for (const scheme of ["Negotiate", "NTLM", "SSWS", "ApiKey"]) {
      const registry = createCredentialRegistry();
      registry.collectRequest({ url: "https://h.example.test/", headers: { Authorization: `${scheme} ${value}` } });
      expect(registry.scrub(`ticket ${value} rejected`), scheme).toBe("ticket [REDACTED] rejected");
    }
    const matrix = createCredentialRegistry();
    const url = `https://api.example.test/app;jsessionid=${value};version=2/items`;
    matrix.collectRequest({ url });
    expect(matrix.scrub(`echo ${value}`)).toBe("echo [REDACTED]");
    expect(redactUrl(url)).toBe("https://api.example.test/app;jsessionid=[REDACTED];version=2/items");
    const mixed = ["Test", "Value7"].join("");
    const host = createCredentialRegistry();
    host.collectNamed({ password: mixed });
    const result = sanitizeRequestResult({ name: "n", status: "failed", url: `https://%54estValue7.example.test/x?page=2` }, { registry: host });
    expect(result.url).toBe("https://[REDACTED]/x?page=2");
  });

  it("seeds a collection variable the environment overrides before the collection is named", async () => {
    const shadowed = fake("shadowed-collection-token");
    const logs = logCollector();
    const started: string[] = [];
    const base = collection([request("ok", { method: "GET", url: "{{baseUrl}}/ok" })]);
    const shadowing = {
      ...base,
      info: { ...base.info, name: `Redaction ${shadowed}` },
      variables: { api_token: shadowed },
      environments: { test: { ...base.environments.test!, variables: { ...base.environments.test!.variables, api_token: fake("environment-token") } } },
    } as Collection;
    const report = await runCollection(shadowing, {
      environment: "test",
      httpClient: { send: async () => reply(200, "{}") },
      reporter: {
        onStart: (started_, options) => {
          started.push(JSON.stringify(started_.info));
          logs.reporter.onStart?.(started_ as never, options as never);
        },
      },
    });
    expect(report.collectionName).toBe("Redaction [REDACTED]");
    for (const text of [started.join(""), JSON.stringify(logs.records), JSON.stringify(report), reportToJUnitXml(report)]) expect(text).not.toContain(shadowed);
  });

  it("passes every marker it emits through a later pass unchanged", () => {
    const results = [
      { name: "n", status: "failed", url: WITHHELD },
      { name: "n", status: "failed", request: { method: "GET", url: WITHHELD, headers: {} } },
      { name: "n", status: "failed", response: { status: 302, headers: {}, redirects: [{ status: 302, url: WITHHELD, location: WITHHELD }] } },
    ];
    for (const result of results) {
      const once = sanitizeRequestResult(result as never);
      expect(once, JSON.stringify(result)).toEqual(result);
      expect(sanitizeRunReport({ results: [once] }).results[0]).toEqual(result);
    }
  });

  it("parses the base once for a header map's URL fields, timed above any floor", () => {
    const perRun = (work: () => unknown) => {
      let best = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 3; sample += 1) {
        let runs = 0;
        const started = performance.now();
        do {
          work();
          runs += 1;
        } while (performance.now() - started < 25);
        best = Math.min(best, (performance.now() - started) / runs);
      }
      return best;
    };
    const run = (scale: number) =>
      sanitizeRequestResult({ name: "n", status: "failed", url: `https://h.example.test/${"a/".repeat(2_500 * scale)}`, response: { status: 302, headers: Array.from({ length: 500 * scale }, () => ["location", "?page=2"]) } } as never);
    expect(perRun(() => run(4)) / perRun(() => run(1))).toBeLessThan(6);
    // A changed relative reference keeps its relative form: the base only classifies it.
    const resolved = sanitizeRequestResult({ name: "n", status: "failed", url: "https://h.example.test/a/b", response: { status: 302, headers: [["location", `?code=${fake("resolved-code")}9Z`]] } } as never);
    expect(resolved.response?.headers.location).toBe("?code=[REDACTED]");
  });

  it("scrubs a sanitized JSON body by its structure, so a known value never rewrites a JSON literal", async () => {
    const httpClient: HttpClient = { send: async () => reply(200, JSON.stringify({ ok: false, note: "false", items: [true, null] }), { "content-type": "application/json" }) };
    const { report } = await runAndReportAll([request("json", { method: "GET", url: "{{baseUrl}}/j" })], { environment: "test", httpClient, overrides: { password: "false" } });
    expect(JSON.parse(report.results[0]!.response!.body)).toEqual({ ok: false, note: "[REDACTED]", items: [true, null] });
  });
});

describe("round 15 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };

  it("tokenizes a raw path as the parser does and reads a fragment URL with = in its userinfo as a URL first", async () => {
    const value = fake("raw-path");
    const paths = [
      `https://h.example.test/token=${value}\\..\\safe?page=2`,
      `https://h.example.test/token=${value}\\..`,
      `https://h.example.test/token=${value}/..\\safe?page=2`,
      `https://h.example.test/token=${value}\\%2e%2e\\safe?page=2`,
      `https://h.example.test/token=${value}\\.%2E\\safe?page=2`,
      `https://h.example.test/token=${value}/.\t.\\safe?page=2`,
      `https://h.example.test/token=${value}/.. `,
      `ws://h.example.test/token=${value}\\..\\safe?page=2`,
    ];
    const fragments = [
      `https://a.example.test/x?page=2#https://u:prefix=${value}@host.example.test/cb?next=1`,
      `https://a.example.test/x?page=2#//u:prefix=${value}@host.example.test/cb`,
      `https://a.example.test/x?page=2&next=${encodeURIComponent(`#https://u:prefix=${value}@host.example.test/cb`)}`,
      `https://a.example.test/x?page=2&next=${encodeURIComponent(`https://x.example.test/cb#https://u:prefix=${value}@host.example.test/cb`)}`,
    ];
    for (const url of [...paths, ...fragments]) {
      expect(redactUrl(url), url).not.toContain(value);
      expect(redactText(`see ${url}`), url).not.toContain(value);
      expect(JSON.stringify(redactHeaders({ location: url })), url).not.toContain(value);
      expect(JSON.stringify(sanitizeRequestResult({ name: "n", status: "failed", url }, {})), url).not.toContain(value);
      const registry = createCredentialRegistry();
      registry.collectResponse({ url: "https://b.example.test/a", headers: { location: url } });
      expect(registry.scrub(`echo ${value}`), url).toBe("echo [REDACTED]");
    }
    // A relative reference is read against its base; the fragment URL keeps its host, path and query.
    expect(redactUrl(`/token=${value}\\..\\safe?page=2`, { base: "https://b.example.test/a" })).toBe("https://b.example.test/safe?page=2");
    expect(redactUrl(fragments[0])).toBe("https://a.example.test/x?page=2#https://host.example.test/cb?next=1");
    expect(redactUrl("https://a.example.test/x#section")).toBe("https://a.example.test/x#section");
    // A form body holding the same nested fragment URL is redacted and registered, never read as incomplete.
    const form = `next=${encodeURIComponent(`https://x.example.test/cb#https://u:prefix=${value}@host.example.test/cb`)}&page=2`;
    expect(redactBody(form, { contentType: "application/x-www-form-urlencoded" })).not.toContain(value);
    const formRegistry = createCredentialRegistry();
    expect(() => formRegistry.collectRequest({ url: "https://a.example.test/", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form })).not.toThrow();
    expect(formRegistry.scrub(`echo ${value}`)).toBe("echo [REDACTED]");

    const location = fake("backslash-location");
    const fragment = fake("fragment-userinfo");
    const httpClient: HttpClient = {
      send: async () => reply(200, `echo ${location} ${fragment}`, { location: `https://h.example.test/token=${location}\\..\\safe?page=2` }),
    };
    const { report, outputs } = await runAndReportAll(
      [request("raw", { method: "GET", url: `{{baseUrl}}/r#https://u:prefix=${fragment}@host.example.test/cb?next=1` }, failing)],
      { environment: "test", allowScripts: true, httpClient },
    );
    expect(report.results[0]?.status).toBe("failed");
    expectAbsent(outputs, [location, fragment]);
  });

  it("registers a UTF-8 Basic password and a script-assigned body under every reading it could be sent with", async () => {
    const password = `pässword-${fake("basic")}`;
    const utf8 = createCredentialRegistry();
    utf8.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Basic ${Buffer.from(`alice:${password}`, "utf8").toString("base64")}` } });
    expect(utf8.scrub(`echo ${password}`)).toBe("echo [REDACTED]");
    const ascii = createCredentialRegistry();
    ascii.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Basic ${Buffer.from(`alice:${fake("ascii")}`).toString("base64")}` } });
    expect(ascii.scrub(`echo ${fake("ascii")}`)).toBe("echo [REDACTED]");

    const value = ["test", "form", "secret"].join(" ");
    let sends = 0;
    const httpClient: HttpClient = { send: async () => ((sends += 1), reply(200, "{}")) };
    const v = JSON.stringify(value);
    const form = `req.headers["content-type"] = "application/x-www-form-urlencoded";`;
    const pre = (code: string) => ({ runtime: { scripts: [{ type: "pre-request" as const, code: `${code} req.body = ""; throw new Error("rejected " + ${v});` }] } });
    const items = [
      request("1-form-raw", { method: "POST", url: "{{baseUrl}}/1" }, pre(`${form} req.body = "client_secret=" + ${v};`)),
      request("2-form-plus", { method: "POST", url: "{{baseUrl}}/2" }, pre(`${form} req.body = "client_secret=" + ${v}.replace(/ /g, "+");`)),
      request("3-form-percent", { method: "POST", url: "{{baseUrl}}/3" }, pre(`${form} req.body = "client_secret=" + encodeURIComponent(${v});`)),
      request("4-body-first", { method: "POST", url: "{{baseUrl}}/4" }, pre(`req.body = "client_secret=" + ${v}; ${form}`)),
      request("5-json", { method: "POST", url: "{{baseUrl}}/5" }, pre(`req.headers["content-type"] = "application/json"; req.body = JSON.stringify({ client_secret: ${v} });`)),
    ];
    for (const item of items) {
      const { report, outputs } = await runAndReportAll([item], { environment: "test", allowScripts: true, httpClient });
      expect(report.results[0]?.status, item.name).toBe("error");
      expectAbsent(outputs, [value]);
    }
    expect(sends).toBe(0);
  });

  it("registers a weak or generic name's value only when generated-looking and a code unconditionally only under a code grant", async () => {
    const scrubs = (collect: (registry: ReturnType<typeof createCredentialRegistry>) => void, value: string) => {
      const registry = createCredentialRegistry();
      collect(registry);
      return registry.scrub(`echo ${value}`) !== `echo ${value}`;
    };
    const formType = { "content-type": "application/x-www-form-urlencoded" };
    const jsonType = { "content-type": "application/json" };
    const token = "https://h.example.test/token";
    expect(scrubs((r) => r.collectRequest({ url: token, headers: formType, body: "grant_type=client_credentials&code=VALIDATION_ERROR" }), "VALIDATION_ERROR")).toBe(false);
    expect(scrubs((r) => r.collectRequest({ url: token, headers: jsonType, body: JSON.stringify({ grant_type: "client_credentials", code: "VALIDATION_ERROR" }) }), "VALIDATION_ERROR")).toBe(false);
    expect(scrubs((r) => r.collectRequest({ url: token, headers: formType, body: "grant_type=authorization_code&code=ISSUED_CODE" }), "ISSUED_CODE")).toBe(true);
    expect(scrubs((r) => r.collectRequest({ url: token, headers: jsonType, body: JSON.stringify({ grant_type: "authorization_code", code: "ISSUED_CODE" }) }), "ISSUED_CODE")).toBe(true);
    expect(scrubs((r) => r.collectResponse({ headers: { code: "HTTP 404" } }), "HTTP 404")).toBe(false);
    expect(scrubs((r) => r.collectResponse({ headers: { "x-auth-request-redirect": "https://a.example.test/cb?state=pending" } }), "pending")).toBe(false);
    expect(scrubs((r) => r.collectRequest({ url: "https://a.example.test/?state=InProgress" }), "InProgress")).toBe(false);
    expect(scrubs((r) => r.collectRequest({ url: "https://a.example.test/", headers: jsonType, body: JSON.stringify({ sortKey: "createdAtDesc" }) }), "createdAtDesc")).toBe(false);
    const opaque = `${fake("state")}7Q`;
    const letters = ["qWe", "RtY", "uIo", "PaS"].join("");
    expect(scrubs((r) => r.collectRequest({ url: `https://a.example.test/?state=${opaque}` }), opaque)).toBe(true);
    expect(scrubs((r) => r.collectRequest({ url: `https://a.example.test/?state=${letters}` }), letters)).toBe(true);
    expect(scrubs((r) => r.collectResponse({ headers: { auth: `Bearer ${opaque}` } }), opaque)).toBe(true);

    // End to end: a client_credentials exchange's error code stays readable in the response and assertion.
    const httpClient: HttpClient = { send: async () => reply(400, JSON.stringify({ error: "VALIDATION_ERROR", state: "InProgress" }), jsonType) };
    const { outputs } = await runAndReportAll(
      [request("exchange", { method: "POST", url: "{{baseUrl}}/token?state=InProgress", body: { type: "form", content: "grant_type=client_credentials&code=VALIDATION_ERROR" } } as never, testScript(`test("code", function() { expect(res.body).to.equal("VALIDATION_ERROR"); });`))],
      { environment: "test", allowScripts: true, httpClient },
    );
    for (const [name, text] of Object.entries(outputs)) if (name !== "console" && name !== "logfn") expect(text, name).toContain("VALIDATION_ERROR");
    expect(outputs.report).toContain("InProgress");
  });
});

describe("round 16 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  /** The best time per run over three samples, each at least 25 ms, so a timer floor never decides a ratio. */
  const perRun = (work: () => unknown) => {
    let best = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample += 1) {
      let runs = 0;
      const started = performance.now();
      do {
        work();
        runs += 1;
      } while (performance.now() - started < 25);
      best = Math.min(best, (performance.now() - started) / runs);
    }
    return best;
  };

  it("observes script writes without changing what a script does, reads or sends, and taints the report where it cannot read a value", async () => {
    const value = fake("observed-script");
    // The fake value is letters and hyphens only, so it is quoted into script source as is (no escaping needed).
    expect(value).toMatch(/^[a-z-]+$/);
    const v = `"${value}"`;
    const sent: Array<{ url: string; headers: Record<string, string> }> = [];
    const httpClient: HttpClient = { send: async (req) => (sent.push({ url: req.url, headers: { ...req.headers } }), reply(200, `echo ${value}`)) };
    const scripts = (pre: string, tests?: string) => ({
      runtime: { scripts: [{ type: "pre-request" as const, code: pre }, ...(tests ? [{ type: "tests" as const, code: tests }] : [])] },
    });
    // Each script succeeds on the base runner (plain req, env and jar objects); getters count their reads.
    const cases: Array<{ name: string; pre: string; tests?: string; url?: string; header?: [string, string]; tainted: boolean }> = [
      {
        name: "accessor-header",
        pre: `let n = 0; Object.defineProperty(req.headers, "x-sig", { get() { n += 1; return ${v} + "-" + n; }, enumerable: true, configurable: true });`,
        // The send read it once; the test script's read is the second.
        tests: `test("one read before", function() { expect(req.headers["x-sig"]).to.equal(${v} + "-2"); });`,
        header: ["x-sig", `${value}-1`],
        tainted: true,
      },
      {
        name: "accessor-url",
        pre: `let n = 0; Object.defineProperty(req, "url", { get() { n += 1; return "https://api.example.test/u?n=" + n; }, enumerable: true, configurable: true });`,
        url: "https://api.example.test/u?n=1",
        tainted: true,
      },
      { name: "accessor-env", pre: `Object.defineProperty(env, "flag", { get() { return "on"; }, configurable: true }); if (env.flag !== "on") throw new Error("flag");`, tainted: true },
      {
        name: "replaced-headers",
        pre: `let n = 0; req.headers = { get authorization() { n += 1; return "Bearer " + ${v} + "-" + n; } }; if (req.headers.authorization !== "Bearer " + ${v} + "-1") throw new Error("read changed");`,
        header: ["authorization", `Bearer ${value}-2`],
        tainted: true,
      },
      { name: "uncoercible-header", pre: `req.headers["x-obj"] = { toString() { throw new Error("coerced"); } }; delete req.headers["x-obj"];`, tainted: true },
      { name: "jar-property", pre: `cookies.flag = true; if (cookies.flag !== true) throw new Error("jar");`, tainted: false },
      { name: "frozen-req", pre: `req.headers["x-trace"] = "t1"; Object.freeze(req); if (req.headers["x-trace"] !== "t1") throw new Error("frozen");`, header: ["x-trace", "t1"], tainted: true },
    ];
    for (const item of cases) {
      sent.length = 0;
      const { report, outputs } = await runAndReportAll([request(item.name, { method: "GET", url: "{{baseUrl}}/s" }, scripts(item.pre, item.tests))], {
        environment: "test",
        allowScripts: true,
        httpClient,
        cookieJar: createCookieJar(),
      });
      const result = report.results[0]!;
      expect([item.name, result.status]).toEqual([item.name, "passed"]);
      expect(sent, item.name).toHaveLength(1);
      if (item.url) expect(sent[0]!.url, item.name).toBe(item.url);
      if (item.header) expect(sent[0]!.headers[item.header[0]], item.name).toBe(item.header[1]);
      expect(result.attempts?.map((attempt) => [attempt.attempt, attempt.statusCode]), item.name).toEqual([[1, 200]]);
      expect(result.warnings?.includes(PROVENANCE_WARNINGS.collection) ?? false, item.name).toBe(item.tainted);
      if (item.tainted) {
        expect(result.response?.body, item.name).toBe(WITHHELD);
        expectAbsent(outputs, [value]);
      }
    }
  });

  it("keeps the work and output of changed URL fields linear in the map and base, and a relative reference relative", () => {
    const code = `${fake("linear-code")}9Z`;
    // Distinct case variants of a URL-valued header name: a Record holds one URL field per variant.
    const variants = (name: string, count: number) =>
      Array.from({ length: count }, (_, index) => {
        let bit = 0;
        return [...name].map((char) => (/[a-z]/.test(char) && (index >> bit++) & 1 ? char.toUpperCase() : char)).join("");
      });
    const bases = {
      host: (length: number) => `https://h.example.test/${"a/".repeat(length / 2)}`,
      hostless: (length: number) => `mailto:${"a".repeat(length)}`,
      unparseable: (length: number) => `https://h exa.test/${"a/".repeat(length / 2)}`,
    };
    const input = (scale: number, base: keyof typeof bases, shape: "record" | "pairs") => {
      const names = variants("content-location", 250 * scale);
      const refs = names.map((name, index) => [name, index % 2 ? `?code=${code}` : `/cb?token=${code}`] as [string, string]);
      return { name: "n", status: "failed", url: bases[base](2_000 * scale), response: { status: 302, headers: shape === "pairs" ? refs : Object.fromEntries(refs) } };
    };
    // A whole result (the registry collects the map too), and the header map alone against each base (a result whose
    // URL does not parse has incomplete provenance, so its header values are withheld before any is redacted).
    const work = {
      result: (item: ReturnType<typeof input>) => JSON.stringify(sanitizeRequestResult(item as never)),
      headers: (item: ReturnType<typeof input>) => JSON.stringify(redactHeaders(item.response.headers as never, { base: item.url })),
    };
    for (const [base, shape, via] of [["host", "record", "result"], ["hostless", "pairs", "result"], ["host", "pairs", "headers"], ["unparseable", "record", "headers"]] as const) {
      const small = input(1, base, shape);
      const large = input(4, base, shape);
      const label = `${base} ${shape} ${via}`;
      // 4x the input: linear work is about 4x, quadratic 16x (18x before this round); the bound leaves room for load.
      expect(perRun(() => work[via](large)) / perRun(() => work[via](small)), label).toBeLessThan(10);
      const output = work[via](large);
      expect(output, label).not.toContain(code);
      expect(output.length, label).toBeLessThan(2 * JSON.stringify(large).length);
    }
    // A relative reference keeps its relative form against any base, only its credential redacted.
    const relative = [["location", `/cb?token=${code}&page=2`], ["content-location", `?code=${code}`]];
    for (const url of [bases.host(8), bases.hostless(8)]) {
      const result = sanitizeRequestResult({ name: "n", status: "failed", url, response: { status: 302, headers: relative } } as never);
      expect(result.response?.headers, url).toEqual({ location: "/cb?token=[REDACTED]&page=2", "content-location": "?code=[REDACTED]" });
    }
    expect(redactHeaders(relative as never, { base: bases.unparseable(8) })).toEqual({ location: "/cb?token=[REDACTED]&page=2", "content-location": "?code=[REDACTED]" });
  });

  it("honors explicit incomplete provenance at every exported boundary, a client's response.incomplete included", () => {
    const value = fake("explicit-provenance");
    const result = {
      name: "n",
      path: "n",
      method: "GET",
      url: "https://api.example.test/x",
      status: "failed",
      statusCode: 200,
      duration: 1,
      error: `boom ${value}`,
      assertions: [{ name: "echo", passed: false, actual: `echo ${value}`, error: `expected ${value}` }],
      response: { status: 200, headers: { "content-type": "text/plain" }, body: `echo ${value}`, size: 10 },
    };
    const kept = { status: "failed", statusCode: 200, response: { status: 200, body: WITHHELD }, assertions: [{ passed: false, actual: WITHHELD }] };
    const viaOption = sanitizeRunReport({ results: [result] }, { provenanceIncomplete: true });
    expect(viaOption.results[0]).toMatchObject(kept);
    expect(JSON.stringify(viaOption)).not.toContain(value);
    expect(JSON.stringify(sanitizeRequestResult(result, { provenanceIncomplete: true }))).not.toContain(value);
    // Without the signal nothing marks the value: it is shown, so the withholding above is the option's doing.
    expect(JSON.stringify(sanitizeRunReport({ results: [result] }))).toContain(value);

    const flagged = { ...result, response: { ...result.response, incomplete: true } };
    expect(sanitizeRequestResult(flagged)).toMatchObject(kept);
    expect(sanitizeRunReport({ results: [flagged] }).results[0]).toMatchObject(kept);
    expectAbsent({ request: JSON.stringify(sanitizeRequestResult(flagged)), run: JSON.stringify(sanitizeRunReport({ results: [flagged] })), ...reportDirectly([flagged]) }, [value]);
  });

  it("reads a list part that is a URL with = in its userinfo as a URL before any = split", async () => {
    const value = fake("list-part");
    const nested = [
      `https://u=1:${value}@host.example.test/cb`,
      `//u=1:${value}@host.example.test/cb`,
      `https://u:p=${value}@host.example.test/cb`,
      `http:u=1:${value}@host.example.test/cb`,
    ];
    for (const part of nested) {
      for (const lead of ["", "%20", "%09"]) {
        for (const where of ["?", "#"]) {
          const url = `https://api.example.test/x${where}a=1&${lead}${part}`;
          const redacted = redactUrl(url);
          expect(redacted, url).not.toContain(value);
          expect(redacted, url).toContain(`${where}a=1&`);
          const registry = createCredentialRegistry();
          registry.collectRequest({ url });
          expect(registry.scrub(`echo ${value}`), url).toBe("echo [REDACTED]");
        }
        const body = `a=1&${lead}${part}`;
        const form = { "content-type": "application/x-www-form-urlencoded" };
        expect(redactBody(body, { contentType: form["content-type"] }), body).toMatch(/^a=1&/);
        expect(redactBody(body, { contentType: form["content-type"] }), body).not.toContain(value);
        const registry = createCredentialRegistry();
        registry.collectRequest({ body, headers: form });
        expect(registry.scrub(`echo ${value}`), body).toBe("echo [REDACTED]");
      }
    }
    // A part that is not rooted keeps its parameter reading.
    expect(redactUrl("https://api.example.test/x?page=2&sort=a:b=c")).toBe("https://api.example.test/x?page=2&sort=a:b=c");

    const httpClient: HttpClient = { send: async () => reply(200, `echo ${value}`) };
    const { report, outputs } = await runAndReportAll(
      [request("list-part", { method: "GET", url: `{{baseUrl}}/x?a=1&https://u=1:${value}@host.example.test/cb` }, failing)],
      { environment: "test", allowScripts: true, httpClient },
    );
    expect(report.results[0]).toMatchObject({ status: "failed", statusCode: 200 });
    expectAbsent(outputs, [value]);
  });

  it("masks a credential member's value whatever its JSON type and never registers null or a boolean", async () => {
    expect(redactJsonValue({ password: false, token: null, apiKey: true, ok: false, note: null, limit: 5 })).toEqual({
      password: "[REDACTED]",
      token: "[REDACTED]",
      apiKey: "[REDACTED]",
      ok: false,
      note: null,
      limit: 5,
    });
    expect(redactJsonValue({ fields: [{ name: "password", value: false }, ["token", null], { name: "page", value: true }] })).toEqual({
      fields: [{ name: "password", value: "[REDACTED]" }, ["token", "[REDACTED]"], { name: "page", value: true }],
    });
    // A boolean or null under a credential member is never registered, so the text "false" elsewhere stays.
    const httpClient: HttpClient = {
      send: async () => reply(200, JSON.stringify({ password: false, token: null, ok: false, note: "false", other: "null" }), { "content-type": "application/json" }),
    };
    const { report } = await runAndReportAll([request("json", { method: "GET", url: "{{baseUrl}}/j" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(JSON.parse(report.results[0]!.response!.body)).toEqual({ password: "[REDACTED]", token: "[REDACTED]", ok: false, note: "false", other: "null" });
  });
});

describe("round 17 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const registered = (collect: (registry: ReturnType<typeof createCredentialRegistry>) => void, value: string) => {
    const registry = createCredentialRegistry();
    try {
      collect(registry);
    } catch {
      // An incomplete source still registers what it read before the collection throws.
    }
    return registry.scrub(`echo ${value} end`) !== `echo ${value} end`;
  };
  const failedResult = (url: string, response: Record<string, unknown>, actual: string) => ({
    name: "n",
    status: "failed",
    url,
    response,
    assertions: [{ name: "echo", passed: false, actual }],
  });
  /** The best time per run over three samples, each at least 25 ms, so a timer floor never decides a ratio. */
  const perRun = (work: () => unknown) => {
    let best = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample += 1) {
      let runs = 0;
      const started = performance.now();
      do {
        work();
        runs += 1;
      } while (performance.now() - started < 25);
      best = Math.min(best, (performance.now() - started) / runs);
    }
    return best;
  };

  it("reads a reference as the parser resolves it against its base, and fails closed on a rooted list part", async () => {
    const value = fake("same-scheme");
    // A special scheme without // under a base of that scheme is a path there (https:/token=V is /token=V), not a host.
    const references: Array<[string, string, string]> = [
      ["https://host.example.test/request", `https:/token=${value}/safe?item=2`, "https:/token=[REDACTED]?item=2"],
      ["https://host.example.test/request", `https:token=${value}/safe`, "https:token=[REDACTED]"],
      ["https://host.example.test/request", `HTTPS:/token=${value}`, "https:/token=[REDACTED]"],
      ["ws://host.example.test/socket", `ws:/token=${value}/safe`, "ws:/token=[REDACTED]"],
    ];
    for (const [base, ref, kept] of references) {
      for (const name of ["location", "content-location", "referer"]) {
        expect(redactHeaders({ [name]: ref }, { base }), `${name} ${ref}`).toEqual({ [name]: kept });
        const result = sanitizeRequestResult(failedResult(base, { status: 302, headers: { [name]: ref }, body: `echo ${value}` }, value) as never);
        expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      }
    }
    // Under another scheme the same text is a host, as the parser reads it; the base's host is never copied in.
    expect(redactHeaders({ location: "/cb?page=2" }, { base: `https://${"h".repeat(40)}.example.test/x` })).toEqual({ location: "/cb?page=2" });

    // A list part rooted as a URL once tabs and newlines are removed, or one that does not parse, is never split at =.
    const parts = [`/%09/u=1:${value}@host.example.test/cb`, `/%0A/u=1:${value}@host.example.test`, `https://u=1:${value}@[bad/cb`, `https://u:p=${value}@[bad`];
    for (const part of parts) {
      for (const where of ["?", "#"]) {
        const url = `https://api.example.test/x${where}a=1&${part}`;
        const redacted = redactUrl(url);
        expect(redacted, url).not.toContain(value);
        expect(redacted, url).toContain(`${where}a=1&`);
        expect(registered((registry) => registry.collectRequest({ url }), value), url).toBe(true);
      }
      const body = `a=1&${part}`;
      const form = "application/x-www-form-urlencoded";
      expect(redactBody(body, { contentType: form }), body).toMatch(/^a=1&/);
      expect(redactBody(body, { contentType: form }), body).not.toContain(value);
      expect(registered((registry) => registry.collectRequest({ body, headers: { "content-type": form } }), value), body).toBe(true);
    }

    const httpClient: HttpClient = { send: async () => reply(302, `echo ${value}`, { location: `https:/token=${value}/safe?item=2` }) };
    const { report, outputs } = await runAndReportAll(
      [request("same-scheme", { method: "GET", url: `{{baseUrl}}/x?a=1&/%09/u=1:${value}@host.example.test/cb` }, failing)],
      { environment: "test", allowScripts: true, httpClient },
    );
    expect(report.results[0]).toMatchObject({ status: "failed", statusCode: 302 });
    expect(report.results[0]?.response?.headers).toEqual({ location: "https:/token=[REDACTED]?item=2" });
    expectAbsent(outputs, [value]);
  });

  it("masks every value the base text rule masked, inside a URL token too, and stays idempotent", async () => {
    // An opaque value (a digit), so code keys register it too.
    const value = `${fake("base-parity")}9Z`;
    const keys = ["apiKey", "api_key", "authorization", "bearer", "code", "handoffCode", "otp", "password", "refreshToken", "sessionToken", "token"];
    const shapes = (key: string) => [
      `see https://h.example.test/x/a=1&${key}=${value}#top`,
      `see https://h.example.test/x/a=1,${key}=${value}?q`,
      `see https://h.example.test/x;a=1&${key}=${value}#f`,
      `foo:a=1,${key}=${value}?x`,
      `see https://${key}=${value}/path?x=y`,
    ];
    for (const key of keys) {
      for (const text of shapes(key)) {
        const once = redactBody(text, { contentType: "text/plain" })!;
        expect(once, text).not.toContain(value);
        expect(redactBody(once, { contentType: "text/plain" }), text).toBe(once);
        expect(registered((registry) => registry.collectRequest({ body: text, headers: { "content-type": "text/plain" } }), value), text).toBe(true);
      }
    }
    for (const text of ["see https://h.example.test/x/a=1&page=2#top", "see https://h.example.test/x?token=[REDACTED]&page=2#top"]) {
      expect(redactBody(text, { contentType: "text/plain" })).toBe(text);
    }

    const httpClient: HttpClient = { send: async () => reply(500, shapes("token").join("\n"), { "content-type": "text/plain" }) };
    const { report, outputs } = await runAndReportAll([request("text", { method: "GET", url: "{{baseUrl}}/t" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ statusCode: 500 });
    expectAbsent(outputs, [value]);
  });

  it("captures each value a structured position masks on its own: every keyed segment and a reported hop's own URL", async () => {
    const first = fake("first-segment");
    const value = fake("second-segment");
    for (const url of [`https://h.example.test/password=${first}/access_token=${value}/x`, `https://h.example.test/token=${first};sid=${value}/x`]) {
      const result = sanitizeRequestResult(failedResult(url, { status: 200, headers: {}, body: `echo ${value}` }, `echo ${value}`) as never);
      expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [first, value]);
    }

    for (const hop of [`https://api.example.test/cb?access_token=${value}`, `https://u:${value}@api.example.test/cb`, `https://api.example.test/token=${value}/cb`]) {
      const httpClient: HttpClient = {
        send: async (req) => {
          req.onReceived?.({ url: hop, status: 302, headers: {} } as never);
          return reply(200, `echo ${value}`);
        },
      };
      const { report, outputs } = await runAndReportAll([request("hop", { method: "GET", url: "{{baseUrl}}/x" }, failing)], { environment: "test", allowScripts: true, httpClient });
      expect(report.results[0], hop).toMatchObject({ status: "failed", statusCode: 200 });
      expectAbsent(outputs, [value]);
    }
  });

  it("observes every route a script has to req.headers, and taints the report when an assigned object may hide a write", async () => {
    const value = fake("descriptor-route");
    const v = JSON.stringify(value);
    const sent: Array<Record<string, string>> = [];
    const httpClient: HttpClient = { send: async (req) => (sent.push({ ...req.headers }), reply(200, "ok")) };
    const run = async (name: string, pre: string) => {
      sent.length = 0;
      return runAndReportAll([request(name, { method: "GET", url: "{{baseUrl}}/s" }, { runtime: { scripts: [{ type: "pre-request", code: pre }] } })], { environment: "test", allowScripts: true, httpClient });
    };
    const cases: Array<{ name: string; pre: string; tainted: boolean }> = [
      { name: "descriptor", pre: `const h = Object.getOwnPropertyDescriptor(req, "headers").value; h["x-api-key"] = ${v}; delete h["x-api-key"]; throw new Error("x " + ${v});`, tainted: false },
      { name: "descriptors", pre: `const h = Object.getOwnPropertyDescriptors(req).headers.value; h.authorization = "Bearer " + ${v}; delete h.authorization; throw new Error("x " + ${v});`, tainted: false },
      { name: "alias", pre: `const h = {}; req.headers = h; h["x-api-key"] = ${v}; delete h["x-api-key"]; throw new Error("x " + ${v});`, tainted: true },
    ];
    for (const item of cases) {
      const { report, outputs } = await run(item.name, item.pre);
      expect(report.results[0], item.name).toMatchObject({ status: "error" });
      expect(sent, item.name).toHaveLength(0);
      expect(report.results[0]?.warnings?.includes(PROVENANCE_WARNINGS.collection) ?? false, item.name).toBe(item.tainted);
      expectAbsent(outputs, [value]);
    }

    // Scripts the base runs keep their outcome and their send; only a write the observer could not see taints the report.
    const kept: Array<{ name: string; pre: string; header: [string, string]; tainted: boolean }> = [
      // Any writable object a script assigns may still be written through a reference it holds (round 18): only a frozen one keeps provenance.
      { name: "assigned", pre: `req.headers = { "x-trace": "t1" };`, header: ["x-trace", "t1"], tainted: true },
      { name: "frozen", pre: `req.headers = Object.freeze({ "x-trace": "t1" });`, header: ["x-trace", "t1"], tainted: false },
      { name: "changed-alias", pre: `const h = {}; req.headers = h; h["x-trace"] = "t2";`, header: ["x-trace", "t2"], tainted: true },
      {
        name: "script-proxy",
        pre: `let n = 0; req.headers = new Proxy({ "x-trace": "t3" }, { ownKeys(t) { n += 1; return Reflect.ownKeys(t); } }); if (n !== 0) throw new Error("observer ran a trap");`,
        header: ["x-trace", "t3"],
        tainted: true,
      },
    ];
    for (const item of kept) {
      const { report } = await run(item.name, item.pre);
      expect([item.name, report.results[0]?.status]).toEqual([item.name, "passed"]);
      expect(sent, item.name).toHaveLength(1);
      expect(sent[0]![item.header[0]], item.name).toBe(item.header[1]);
      expect(report.results[0]?.warnings?.includes(PROVENANCE_WARNINGS.collection) ?? false, item.name).toBe(item.tainted);
    }
  });

  it("registers only generated-looking values under weak names: digit identifiers, counts and cookie words", () => {
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const json = { "content-type": "application/json" };
    for (const code of ["ERR42_BAD_REQUEST", "OAUTH2_ERROR", "SHA256_MISMATCH", "E2E_TEST"]) {
      expect(registered((registry) => registry.collectRequest({ url: `https://h.example.test/errors?code=${code}` }), code), code).toBe(false);
      expect(registered((registry) => registry.collectRequest({ body: `grant_type=client_credentials&code=${code}`, headers: form }), code), code).toBe(false);
      expect(registered((registry) => registry.collectResponse({ headers: json, body: JSON.stringify({ code }) }), code), code).toBe(false);
      expect(registered((registry) => registry.collectResponse({ headers: { code } }), code), code).toBe(false);
      // In a code exchange a code is the credential whatever it looks like.
      expect(registered((registry) => registry.collectRequest({ body: `grant_type=authorization_code&code=${code}`, headers: form }), code), code).toBe(true);
    }
    for (const code of ["ERR40401", `${fake("opaque")}7Q`]) {
      expect(registered((registry) => registry.collectRequest({ url: `https://h.example.test/errors?code=${code}` }), code), code).toBe(true);
    }
    expect(registered((registry) => registry.collectResponse({ headers: { "x-ratelimit-remaining-tokens": "149984" } }), "149984")).toBe(false);
    expect(registered((registry) => registry.collectResponse({ headers: { "x-ratelimit-limit-tokens": "200000" } }), "200000")).toBe(false);
    expect(registered((registry) => registry.collectRequest({ headers: { authorization: "12345678" } }), "12345678")).toBe(true);
    expect(registered((registry) => registry.collectRequest({ headers: { "x-api-key": "87654321" } }), "87654321")).toBe(true);
    for (const [header, cookie, value, expected] of [
      ["set-cookie", "sidebar_state=collapsed", "collapsed", false],
      ["cookie", "sidebar=expanded", "expanded", false],
      ["set-cookie", "sid=plainvalue", "plainvalue", true],
      ["cookie", "sessionid=plainsession", "plainsession", true],
      ["cookie", "auth_token=plaintoken", "plaintoken", true],
      ["cookie", "connect.sid=plainconnect", "plainconnect", true],
    ] as const) {
      expect(registered((registry) => registry.collectResponse({ headers: { [header]: cookie } }), value), cookie).toBe(expected);
    }
  });

  it("keeps URL work linear in internal space and control runs and in a base host's length", () => {
    for (const filler of [" ", "\u0001"]) {
      const url = (n: number) => `https://h.example.test/a${filler.repeat(n)}b?page=2&token=${fake("run")}`;
      expect(perRun(() => redactUrl(url(16_000))) / perRun(() => redactUrl(url(4_000))), JSON.stringify(filler)).toBeLessThan(10);
      const text = (n: number) => `see ${url(n)} end`;
      expect(perRun(() => redactText(text(16_000))) / perRun(() => redactText(text(4_000))), JSON.stringify(filler)).toBeLessThan(10);
    }
    const value = fake("long-host");
    // N relative fields against a host of length H: 4x both is about 4x linear work, 16x for O(N * H).
    const input = (scale: number) => {
      const headers = Array.from({ length: 250 * scale }, (_, index) => ["location", index % 2 ? `https:/token=${value}` : `/cb?code=${value}`]);
      return { headers, base: `https://${"h".repeat(500 * scale)}.example.test/x` };
    };
    const small = input(1);
    const large = input(4);
    const work = (item: ReturnType<typeof input>) => JSON.stringify(redactHeaders(item.headers as never, { base: item.base }));
    expect(perRun(() => work(large)) / perRun(() => work(small))).toBeLessThan(10);
    const output = work(large);
    expect(output).not.toContain(value);
    expect(output).not.toContain("hhhh");
    expect(output.length).toBeLessThan(2 * JSON.stringify(large.headers).length);
  });
});

describe("round 18 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const registered = (collect: (registry: ReturnType<typeof createCredentialRegistry>) => void, value: string) => {
    const registry = createCredentialRegistry();
    try {
      collect(registry);
    } catch {
      // An incomplete source still registers what it read before the collection throws.
    }
    return registry.scrub(`echo ${value} end`) !== `echo ${value} end`;
  };
  const failedResult = (url: string, response: Record<string, unknown>, actual: string, expected?: string) => ({
    name: "n",
    status: "failed",
    url,
    response,
    assertions: [{ name: "echo", passed: false, actual, ...(expected === undefined ? {} : { expected }) }],
  });
  /** The best time per run over three samples, each at least 25 ms, so a timer floor never decides a ratio. */
  const perRun = (work: () => unknown) => {
    let best = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample += 1) {
      let runs = 0;
      const started = performance.now();
      do {
        work();
        runs += 1;
      } while (performance.now() - started < 25);
      best = Math.min(best, (performance.now() - started) / runs);
    }
    return best;
  };

  it("captures what a capped nested chain or a keyed-segment tail masks, or withholds what it cannot read", async () => {
    const value = fake("capped-leaf");
    const chain = (depth: number) => {
      let url = `https://in.example.test/cb?access_token=${value}`;
      for (let level = 1; level <= depth; level += 1) url = `https://h${level}.example.test/x?next=${encodeURIComponent(url)}`;
      return url;
    };
    for (const depth of [1, 2, 3, 4, 5]) {
      const result = sanitizeRequestResult(failedResult(chain(depth), { status: 200, headers: {}, body: `echo ${value}` }, value) as never) as { url: string };
      expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      // Within the cap the URL is still reported (sanitized); past it the source is incomplete and withheld.
      if (depth <= 3) expect(result.url, String(depth)).toContain(`https://h${depth}.example.test/x?next=`);
      else expect(result.url, String(depth)).toBe(WITHHELD);
    }

    const tails = [
      `https://h.example.test/token=a&client_secret=${value}`,
      `https://h.example.test/token=https://u:${value}@o.example.test/cb`,
      `https://h.example.test/token=a/next=%2Fcb%3Faccess_token%3D${value}`,
      `https://h.example.test/token=a/b=1/next=%2Fcb%3Faccess_token%3D${value}`,
    ];
    for (const url of tails) {
      const result = sanitizeRequestResult(failedResult(url, { status: 200, headers: {}, body: `echo ${value}` }, value) as never) as { url: string };
      expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      // The cut keeps the URL readable: a tail that is a URL never registers its scheme.
      expect(result.url, url).toBe("https://h.example.test/token=[REDACTED]");
    }

    const httpClient: HttpClient = { send: async (req) => reply(200, `echo ${new URL(req.url).pathname.split("client_secret=")[1]}`) };
    const { report, outputs } = await runAndReportAll([request("tail", { method: "GET", url: `{{baseUrl}}/token=a&client_secret=${value}` }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ status: "failed", statusCode: 200 });
    expectAbsent(outputs, [value]);
  });

  it("counts a value as masked only when a marker is all of it, and masks text after a marker", async () => {
    const value = fake("after-marker");
    const shapes = [
      `see https://h.example.test/x/a=1,token=[REDACTED]${value}#f`,
      `see https://h.example.test/x/a=1&token=[REDACTED]${value}`,
      `token=[REDACTED]${value}`,
      `password=[REDACTED]${value}&page=2`,
    ];
    for (const text of shapes) {
      const once = redactBody(text, { contentType: "text/plain" })!;
      expect(once, text).not.toContain(value);
      expect(redactBody(once, { contentType: "text/plain" }), text).toBe(once);
      expect(registered((registry) => registry.collectRequest({ body: text, headers: { "content-type": "text/plain" } }), value), text).toBe(true);
    }
    for (const text of ["see https://h.example.test/x?token=[REDACTED] now", "see https://h.example.test/x?code=[REDACTED]&page=2", "see https://h.example.test/token=[REDACTED]"]) {
      expect(redactBody(text, { contentType: "text/plain" }), text).toBe(text);
    }

    const httpClient: HttpClient = { send: async () => reply(500, shapes.join("\n"), { "content-type": "text/plain" }) };
    const { report, outputs } = await runAndReportAll([request("marker", { method: "GET", url: "{{baseUrl}}/m" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ statusCode: 500 });
    expectAbsent(outputs, [value]);
  });

  it("classifies a reference from its own syntax, never its resolved host, and keeps a masked base's scheme", async () => {
    const value = fake("standin-ref");
    const base = "https://h.example.test/x";
    for (const name of ["location", "content-location", "referer"]) {
      const out = redactHeaders({ [name]: `https://redaction.invalid/cb?code=${value}` }, { base });
      expect(out[name], name).toBe("https://redaction.invalid/cb?code=[REDACTED]");
      expect(redactHeaders({ [name]: `//redaction.invalid/cb?code=${value}` }, { base })[name], name).toBe("https://redaction.invalid/cb?code=[REDACTED]");
      expect(redactHeaders({ [name]: `https://target.example.test/cb?code=${value}` }, { base })[name], name).toBe("https://target.example.test/cb?code=[REDACTED]");
      // A relative reference stays relative; a second pass changes nothing.
      for (const ref of [`https:/cb?code=${value}`, `/cb?code=${value}`, `?code=${value}`]) {
        const once = redactHeaders({ [name]: ref }, { base })[name]!;
        expect(once, ref).toBe(ref.replace(value, "[REDACTED]"));
        expect(redactHeaders({ [name]: once }, { base })[name], ref).toBe(once);
      }
    }
    // A masked or unparseable http base keeps its scheme: http:/token=V is a path under it, not a host.
    for (const masked of ["http://[REDACTED]/x", "http://[REDACTED]:8080/x"]) {
      const once = redactHeaders({ location: `http:/token=${value}` }, { base: masked });
      expect(once.location, masked).toBe("http:/token=[REDACTED]");
      expect(redactHeaders(once, { base: masked }), masked).toEqual(once);
    }

    const httpClient: HttpClient = { send: async () => reply(302, `moved ${value}`, { location: `https://redaction.invalid/cb?access_token=${value}` }) };
    const { report, outputs } = await runAndReportAll([request("standin", { method: "GET", url: "{{baseUrl}}/r" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(JSON.stringify(report.results[0])).toContain("https://redaction.invalid/cb?access_token=[REDACTED]");
    expectAbsent(outputs, [value]);
  });

  it("keeps identifiers with digits under a generic code name, and still registers generated-looking values", () => {
    for (const code of ["ERR_2FA_REQUIRED", "AUTH_3DS_FAILED", "ERR_5XX_UPSTREAM", "Http404Error", "OAuth2Error", "Sha256Mismatch", "InProgress"]) {
      const url = `https://h.example.test/errors?code=${code}`;
      expect(registered((registry) => registry.collectRequest({ url }), code), code).toBe(false);
      expect(registered((registry) => registry.collectResponse({ headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) }), code), code).toBe(false);
      const result = sanitizeRequestResult(failedResult(url, { status: 400, headers: {}, body: `err ${code}` }, code, code) as never) as { response: { body: string }; assertions: Array<{ actual: string; expected: string }> };
      expect([result.response.body, result.assertions[0]!.actual, result.assertions[0]!.expected], code).toEqual([`err ${code}`, code, code]);
      // In a code exchange a code is the credential whatever it looks like.
      expect(registered((registry) => registry.collectRequest({ body: `grant_type=authorization_code&code=${code}`, headers: { "content-type": "application/x-www-form-urlencoded" } }), code), code).toBe(true);
    }
    // Unseparated letter and digit runs, UUIDs (digits on both sides of their letters) and irregular case stay opaque.
    const hex = `${"5".repeat(3)}e${"8".repeat(4)}-e29b-41d4-a716-${"4".repeat(12)}`;
    for (const code of ["HTTP40400", hex, hex.toUpperCase(), `${fake("opaque")}7Q`, "qWeRtYuIoP"]) {
      expect(registered((registry) => registry.collectRequest({ url: `https://h.example.test/errors?code=${code}` }), code), code).toBe(true);
    }
  });

  it("keeps cookie and multipart passes linear: one classification per cookie name, one boundary check per line", () => {
    const cookie = (n: number) => `${"a".repeat(n)}=v; ${Array.from({ length: n }, (_, index) => `x${index}=y`).join("; ")}`;
    const collect = (n: number) => () => createCredentialRegistry().collectResponse({ url: "https://h.example.test/", headers: { "set-cookie": cookie(n) }, body: "" });
    // 8x the input: about 8x linear work, 64x for O(N^2).
    expect(perRun(collect(2_000)) / perRun(collect(250))).toBeLessThan(24);

    const multipart = (m: number) => `--${"-".repeat(m)}\nname="password"\n\n${"-".repeat(4 * m)}\nend`;
    expect(perRun(() => redactText(multipart(12_000))) / perRun(() => redactText(multipart(3_000)))).toBeLessThan(10);
    const value = fake("part-value");
    // A part still runs to its own boundary line (RFC 2046: at most 70 characters), and a longer one to the end.
    expect(redactText(`--b1\nname="password"\n\n${value}\n--b1\nnext part`)).toMatch(/^--b1\n.*next part$/s);
    expect(redactText(`--b1\nname="password"\n\n${value}\n--b1\nnext part`)).not.toContain(value);
    const long = `--${"b".repeat(80)}`;
    expect(redactText(`${long}\nname="password"\n\n${value}\n${long}\nnext part`)).not.toContain("next part");
  });

  it("taints the report when a script writes through a headers object it assigned, and keeps the send", async () => {
    const value = fake("raw-alias");
    const v = JSON.stringify(value);
    const sent: Array<{ headers: Record<string, string>; body?: string }> = [];
    const httpClient: HttpClient = { send: async (req) => (sent.push({ headers: { ...req.headers }, body: req.body }), reply(200, `echo ${req.body}`)) };
    const pre = `const h = {}; req.headers = h; h.authorization = ${v}; delete h.authorization; req.body = "note " + ${v};`;
    const items = [request("alias", { method: "POST", url: "{{baseUrl}}/s" }, { runtime: { scripts: [{ type: "pre-request", code: pre }, { type: "tests", code: `test("echo", function() { expect(res.body).to.equal("x"); });` }] } })];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ status: "failed", statusCode: 200 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toBe(`note ${value}`);
    expect(sent[0]!.headers.authorization).toBeUndefined();
    expect(report.results[0]?.warnings).toContain(PROVENANCE_WARNINGS.collection);
    expectAbsent(outputs, [value]);
  });
});

describe("round 19 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const registered = (collect: (registry: ReturnType<typeof createCredentialRegistry>) => void, value: string) => {
    const registry = createCredentialRegistry();
    try {
      collect(registry);
    } catch {
      // An incomplete source still registers what it read before the collection throws.
    }
    return registry.scrub(`echo ${value} end`) !== `echo ${value} end`;
  };
  const sanitized = (url: string, value: string, request?: Record<string, string>, response: Record<string, string> = {}) =>
    sanitizeRequestResult({
      name: "n",
      status: "failed",
      url,
      ...(request ? { request: { method: "GET", url, headers: request } } : {}),
      response: { status: 200, headers: response, body: `echo ${value}` },
      assertions: [{ name: "echo", passed: false, actual: value }],
    } as never) as { url: string };

  it("captures every value a structured position masks: nested matrix values, keyed-tail URLs, a top-level URL and extra header tokens", async () => {
    const value = fake("structured-leaf");
    const nested = encodeURIComponent(`https://cb.example.test/x?client_secret=${value}`);
    const urls = [
      `https://h.example.test/a;access_token=${nested}/b`,
      `https://h.example.test/a;next=${nested}/b`,
      `mailto:x@example.test?access_token=${nested}`,
      `https://h.example.test/token=a/https://u:${value}@o.example.test/cb`,
      `https://h.example.test/token=a//u:${value}@o.example.test/cb`,
      `https:alice:${value}@host.example.test/p`,
    ];
    for (const url of urls) {
      const result = sanitized(url, value);
      expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      expect(result.url, url).not.toBe(WITHHELD);
    }
    // The matrix value keeps its key, and a non-credential matrix value loses only its nested credential.
    expect(sanitized(urls[0]!, value).url).toBe("https://h.example.test/a;access_token=[REDACTED]/b");
    expect(decodeURIComponent(sanitized(urls[1]!, value).url)).toBe("https://h.example.test/a;next=https://cb.example.test/x?client_secret=[REDACTED]/b");
    expect(sanitized(urls[5]!, value).url).toBe("https://host.example.test/p");
    for (const header of [`Bearer ${value} extra`, `Bearer ${value} extra words`]) {
      for (const [request, response] of [[{ authorization: header }, {}], [undefined, { authorization: header }]] as const) {
        const result = sanitized("https://h.example.test/x", value, request, response);
        expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      }
    }
    // The scheme of an Authorization header is not a credential, and auth-params stay to their own rule.
    const digest = createCredentialRegistry();
    digest.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Digest username="u", realm="r", extra` } });
    expect(digest.scrub("Digest realm")).toBe("Digest realm");

    const httpClient: HttpClient = { send: async (req) => reply(200, `echo ${decodeURIComponent(req.url).split("client_secret=")[1]?.split("/")[0]} ${req.headers.authorization}`) };
    const items = [request("matrix", { method: "GET", url: `{{baseUrl}}/a;access_token=${nested}/b`, headers: [{ name: "Authorization", value: `Bearer ${value} extra` }] }, failing)];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ status: "failed", statusCode: 200 });
    expectAbsent(outputs, [value]);
  });

  it("masks every base span to & or whitespace, after a value or a literal marker, and stays idempotent", async () => {
    const value = fake("base-extent");
    const shapes: Array<[string, string]> = [];
    for (const delimiter of ["/", ";", ",", "#", "?"]) {
      shapes.push([`see https://h.example.test/x;token=AbC${delimiter}${value}?page=2 now`, "see https://h.example.test/x;token=[REDACTED] now"]);
      shapes.push([`see https://h.example.test/a;token=[REDACTED]${delimiter}${value}#top now`, "see https://h.example.test/a;token=[REDACTED] now"]);
      // Outside a URL token the line keyword rule (unchanged) masks the rest of the line.
      shapes.push([`token=[REDACTED]${delimiter}${value}&page=2`, "token=[REDACTED]"]);
      shapes.push([`note token=AbC${delimiter}${value}`, "note token=[REDACTED]"]);
    }
    for (const [text, expected] of shapes) {
      const once = redactBody(text, { contentType: "text/plain" })!;
      expect(once, text).toBe(expected);
      expect(redactBody(once, { contentType: "text/plain" }), text).toBe(once);
    }
    // What follows a marker is captured on its own (here under a strong name, which the weak-name gate never holds back).
    for (const delimiter of ["/", ";", "#"]) {
      expect(registered((registry) => registry.collectRequest({ body: `password=[REDACTED]${delimiter}${value}#top`, headers: { "content-type": "text/plain" } }), value), delimiter).toBe(true);
    }

    const httpClient: HttpClient = { send: async () => reply(500, shapes.map(([text]) => text).join("\n"), { "content-type": "text/plain" }) };
    const { report, outputs } = await runAndReportAll([request("extent", { method: "GET", url: "{{baseUrl}}/m" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]).toMatchObject({ statusCode: 500 });
    expectAbsent(outputs, [value]);
  });

  it("emits a relative reference that resolves against its hop to the original target", async () => {
    const value = fake("dot-ref");
    const hop = "https://example.test/a/b/c/d";
    const refs = [
      `../callback?access_token=${value}&page=2`,
      `./x/../cb?code=${value}&page=2`,
      `../../cb?code=${value}`,
      `../x/../../cb?code=${value}`,
      `./?code=${value}`,
      `.?code=${value}`,
      `..?code=${value}`,
      `cb?code=${value}`,
    ];
    for (const name of ["location", "content-location", "referer"]) {
      for (const ref of refs) {
        const once = redactHeaders({ [name]: ref }, { base: hop })[name]!;
        expect(once, ref).not.toContain(value);
        expect(new URL(once, hop).pathname, `${name} ${ref} -> ${once}`).toBe(new URL(ref, hop).pathname);
        expect(redactHeaders({ [name]: once }, { base: hop })[name], ref).toBe(once);
      }
    }
    expect(redactHeaders({ location: refs[0]! }, { base: hop }).location).toBe("../callback?access_token=[REDACTED]&page=2");

    const httpClient: HttpClient = { send: async () => reply(302, `moved ${value}`, { location: refs[0] }) };
    const { report, outputs } = await runAndReportAll([request("dots", { method: "GET", url: "{{baseUrl}}/a/b/c" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(JSON.stringify(report.results[0])).toContain("../callback?access_token=[REDACTED]&page=2");
    expectAbsent(outputs, [value]);
  });

  it("keeps interleaved registry adds and scrubs near linear in the values registered", () => {
    const run = (n: number) => {
      const registry = createCredentialRegistry();
      for (let i = 0; i < n; i += 1) {
        registry.add(`credential-${i}-${fake("grow")}`);
        registry.scrub(`fixed diagnostic text ${i}`);
      }
      return registry;
    };
    const timed = (n: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 3; sample += 1) {
        const started = performance.now();
        run(n);
        best = Math.min(best, performance.now() - started);
      }
      return Math.max(best, 1);
    };
    // 4x the values: about 4-5x for O(n log n), 16x for a rebuild per scrub.
    expect(timed(2_048) / timed(512)).toBeLessThan(9);
    // Every value stays known across the levels the registry merges.
    const registry = run(300);
    for (const i of [0, 1, 127, 128, 255, 299]) expect(registry.scrub(`x credential-${i}-${fake("grow")} y`), String(i)).toBe("x [REDACTED] y");
    expect(registry.scrub("x credential-300 y")).toBe("x credential-300 y");
  });
});

describe("round 20 boundary families", () => {
  const reply = (status: number, body: string, headers: unknown = {}): HttpClientResponse => ({ status, headers: headers as Record<string, string>, body, size: body.length, duration: 1 });
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const sanitized = (url: string, value: string, request?: Record<string, string>, response: Record<string, string> = {}) =>
    sanitizeRequestResult({
      name: "n",
      status: "failed",
      url,
      ...(request ? { request: { method: "GET", url, headers: request } } : {}),
      response: { status: 200, headers: response, body: `echo ${value}` },
      assertions: [{ name: "echo", passed: false, actual: value }],
    } as never) as { url: string };

  it("captures each credential component of a strong header and of matrix and opaque path parts", async () => {
    const value = fake("component");
    const basic = Buffer.from(`alice:${value}`).toString("base64");
    const headers: Array<[string, string]> = [
      ["authorization", `Bearer key=${value} extra`],
      ["authorization", `Basic ${basic} extra`],
      ["authorization", `Digest username="u", response="${value}`],
      ["authorization", `Bearer "${value}"`],
      ["authorization", `Custom proof=${value}`],
      ["proxy-authorization", `Basic ${basic} extra`],
      ["x-api-key", `${value} second`],
    ];
    for (const [name, header] of headers) {
      for (const [request, response] of [[{ [name]: header }, {}], [undefined, { [name]: header }]] as const) {
        const result = sanitized("https://h.example.test/x", value, request, response);
        expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      }
    }
    const encoded = encodeURIComponent(`https://u:${value}@o.example.test/cb`);
    const urls: Array<[string, string]> = [
      [`https://h.example.test/a;access_token=https://u:${value}@o.example.test/b`, "https://h.example.test/a;access_token=[REDACTED]"],
      [`custom:https://u:${value}@o.example.test/cb`, "custom:https://o.example.test/cb"],
      [`https://h.example.test/a;${encoded}/b`, `https://h.example.test/a;${encodeURIComponent("https://o.example.test/cb")}/b`],
      [`https://h.example.test/a;=${encoded}/b`, `https://h.example.test/a;=${encodeURIComponent("https://o.example.test/cb")}/b`],
      [`urn:x:client_secret=${value};x=1`, "urn:x:client_secret=[REDACTED]"],
      [`urn:x:token=${value};client_secret=other-component-value`, "urn:x:token=[REDACTED]"],
    ];
    for (const [url, expected] of urls) {
      const result = sanitized(url, value);
      expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      expect(result.url, url).toBe(expected);
    }
    // A bare scheme is URL syntax, never a registered value: the report URL keeps its own scheme and host.
    const registry = createCredentialRegistry();
    registry.add("https:");
    expect(registry.scrub("https://h.example.test/x")).toBe("https://h.example.test/x");
    // A URL-valued or single-count header keeps its weak-name gate, and descriptive Digest params are not registered.
    const digest = createCredentialRegistry();
    digest.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Digest realm="api.example.test", qop=auth, response="${value}"` } });
    expect(digest.scrub(`realm api.example.test qop ${value}`)).toBe("realm api.example.test qop [REDACTED]");
    for (const [name, header] of [["x-auth-request-redirect", "https://a.example.test/cb?state=pending"], ["x-ratelimit-remaining-tokens", "149984"]]) {
      const weak = createCredentialRegistry();
      weak.collectResponse({ headers: { [name!]: header! } });
      expect(weak.scrub("pending 149984"), name).toBe("pending 149984");
    }

    const httpClient: HttpClient = { send: async (req) => reply(200, `echo ${value} ${req.headers.authorization}`) };
    const items = [
      request("header", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "Authorization", value: `Basic ${basic} extra` }] }, failing),
      request("matrix", { method: "GET", url: `{{baseUrl}}/a;access_token=https://u:${value}@o.example.test/b` }, failing),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results.map((result) => result.status)).toEqual(["failed", "failed"]);
    expect(report.results[1]!.url).toMatch(/^https:\/\/[^/]+\/a;access_token=\[REDACTED\]$/);
    expectAbsent(outputs, [value]);
  });

  it("emits a relative reference as its own text with only the masked spans replaced", async () => {
    const value = fake("span-ref");
    const hop = "https://host.example.test/a/b/c";
    const paths = [".//callback", "a//b", "../redaction.invalid-dir/", "redaction.invalid-dir/x", "../", "./x/../", "../../", "../x/../../", "./", ".", "..", "cb", "/abs//x"];
    for (const name of ["location", "content-location", "referer"]) {
      for (const path of paths) {
        const ref = `${path}?access_token=${value}&page=2#top`;
        const once = redactHeaders({ [name]: ref }, { base: hop })[name]!;
        expect(once, `${name} ${ref}`).toBe(`${path}?access_token=[REDACTED]&page=2#top`);
        expect(new URL(once, hop).pathname, `${name} ${ref}`).toBe(new URL(ref, hop).pathname);
        expect(redactHeaders({ [name]: once }, { base: hop })[name], ref).toBe(once);
      }
    }
    const httpClient: HttpClient = { send: async () => reply(302, `moved ${value}`, { location: `.//callback?access_token=${value}` }) };
    const { report, outputs } = await runAndReportAll([request("span", { method: "GET", url: "{{baseUrl}}/a/b/c" }, failing)], { environment: "test", allowScripts: true, httpClient });
    expect(report.results[0]!.response?.headers.location).toBe(".//callback?access_token=[REDACTED]");
    expectAbsent(outputs, [value]);
  });
});

describe("round 21 boundary families", () => {
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const sanitized = (value: string, request: Record<string, string> | undefined, response: { headers?: Record<string, string>; body?: string }) =>
    sanitizeRequestResult({
      name: "n",
      status: "failed",
      url: "https://h.example.test/x",
      ...(request ? { request: { method: "GET", url: "https://h.example.test/x", headers: request } } : {}),
      response: { status: 200, headers: response.headers ?? {}, body: response.body ?? `echo ${value}` },
      assertions: [{ name: "echo", passed: false, actual: value }],
    } as never);

  it("captures what a URL-valued or comma-separated credential header and a text or JSON-leaf body mask", async () => {
    const value = fake("captured");
    const headers: Array<[string, string]> = [
      ["x-api-key", `https://u:${value}@o.example.test/`],
      ["authorization", `https://u:${value}@o.example.test/`],
      ["authorization", `Bearer ${value},extra`],
      ["x-api-key", `other-key-value,${value}`],
    ];
    for (const [name, header] of headers) {
      for (const [request, response] of [[{ [name]: header }, {}], [undefined, { [name]: header }]] as const) {
        const result = sanitized(value, request, { headers: response });
        expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      }
    }
    const bodies: Array<[string, string]> = [
      ["text/plain", `token=${value}\necho ${value}`],
      ["application/json", JSON.stringify({ msg: `token=${value}`, echo: `echo ${value}` })],
      ["application/json", JSON.stringify([{ note: `see https://h.example.test/cb?access_token=${value}` }, `echo ${value}`])],
    ];
    for (const [type, body] of bodies) {
      const result = sanitized(value, undefined, { headers: { "content-type": type }, body });
      expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [value]);
      const requestSide = sanitizeRequestResult({
        name: "n",
        status: "failed",
        url: "https://h.example.test/x",
        request: { method: "POST", url: "https://h.example.test/x", headers: { "content-type": type }, body },
        response: { status: 200, headers: {}, body: `echo ${value}` },
        assertions: [{ name: "echo", passed: false, actual: value }],
      } as never);
      expectAbsent({ result: JSON.stringify(requestSide), ...reportDirectly([requestSide]) }, [value]);
    }
    // A URL-valued credential header is masked whole: its runs are registered (a non-credential query value too, an
    // accepted over-registration), but never its scheme, host or parameter names, and a weak name's value keeps its gate.
    const registry = createCredentialRegistry();
    registry.collectRequest({ url: "https://h.example.test/", headers: { "x-api-key": "https://o.example.test/cb?page=pending-page&state=pending" } });
    expect(registry.scrub("https o.example.test page state pending pending-page")).toBe("https o.example.test page state pending [REDACTED]");
    const weak = createCredentialRegistry();
    weak.collectResponse({ headers: { "x-auth-request-redirect": "https://a.example.test/cb?state=pending" }, body: "status=pending" });
    expect(weak.scrub("pending")).toBe("pending");

    const httpClient: HttpClient = {
      send: async (req) =>
        req.url.endsWith("/text")
          ? { status: 200, headers: { "content-type": "text/plain" }, body: `token=${value}\necho ${value}`, size: 1, duration: 1 }
          : { status: 200, headers: {}, body: `echo ${value}`, size: 1, duration: 1 },
    };
    const items = [
      request("url-key", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "X-Api-Key", value: `https://u:${value}@o.example.test/` }] }, failing),
      request("comma", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "Authorization", value: `Bearer ${value},extra` }] }, failing),
      request("text", { method: "GET", url: "{{baseUrl}}/text" }, failing),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results.map((result) => result.status)).toEqual(["failed", "failed", "failed"]);
    expectAbsent(outputs, [value]);
  });

  it("keeps a query or fragment that starts with its own delimiter on every absolute URL position", () => {
    const value = fake("delimiter");
    const urls = [`https://o.example.test/cb??access_token=${value}&page=2`, `https://o.example.test/cb?x=1##access_token=${value}`, `https://o.example.test/cb?#?access_token=${value}`];
    const same = (emitted: string, original: string) => {
      const [left, right] = [new URL(emitted), new URL(original)];
      expect([...left.searchParams.keys()], emitted).toEqual([...right.searchParams.keys()]);
      expect(left.hash.slice(0, 2), emitted).toBe(right.hash.slice(0, 2));
      expect(emitted, original).not.toContain(value);
    };
    for (const url of urls) {
      const once = redactUrl(url);
      same(once, url);
      expect(redactUrl(once), url).toBe(once);
      const result = sanitizeRequestResult({
        name: "n",
        status: "failed",
        url,
        request: { method: "GET", url, headers: { referer: url } },
        response: { status: 200, headers: { location: url, "content-location": url }, body: "b", redirects: [{ url, status: 302, location: url }] },
        assertions: [],
      } as never) as unknown as { url: string; request: { url: string; headers: Record<string, string> }; response: { headers: Record<string, string>; redirects: Array<{ url: string; location: string }> } };
      for (const emitted of [result.url, result.request.url, result.request.headers.referer!, result.response.headers.location!, result.response.headers["content-location"]!, result.response.redirects[0]!.url, result.response.redirects[0]!.location]) {
        same(emitted, url);
      }
      for (const name of ["location", "content-location", "referer"]) {
        const header = redactHeaders({ [name]: url }, { base: "https://h.example.test/a" })[name]!;
        expect(header, name).toBe(once);
        expect(redactHeaders({ [name]: header }, { base: "https://h.example.test/a" })[name], name).toBe(header);
      }
    }
  });

  it("splits a credential header with a long comma run in linear time", () => {
    const run = (n: number) => {
      const registry = createCredentialRegistry();
      registry.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Bearer a ${",".repeat(n)}x` } });
    };
    const timed = (n: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 3; sample += 1) {
        const started = performance.now();
        run(n);
        best = Math.min(best, performance.now() - started);
      }
      return Math.max(best, 1);
    };
    // 8x the commas (under the 64 KiB value cap): about 8x when linear, 27x or more for the backtracking trim.
    expect(timed(64_000) / timed(8_000)).toBeLessThan(16);
    // Over the cap the masked value cannot be registered whole: its source is incomplete.
    expect(() => run(80_000)).toThrow();
  });
});

describe("round 22 boundary families", () => {
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const sanitized = (echo: string, request: Record<string, string> | undefined, response: Record<string, string> | undefined) =>
    sanitizeRequestResult({
      name: "n",
      status: "failed",
      url: "https://h.example.test/x",
      ...(request ? { request: { method: "GET", url: "https://h.example.test/x", headers: request } } : {}),
      response: { status: 200, headers: response ?? {}, body: `echo ${echo}` },
      assertions: [{ name: "echo", passed: false, actual: echo }],
    } as never);

  it("reads every piece of a credential header (URL, JSON, quoted and comma pieces) through one collector", async () => {
    const value = fake("piece");
    const other = fake("piece-other");
    // [header, value, what a body echo and the assertion actual repeat, what must not appear]
    const cases: Array<[string, string, string, string[]]> = [
      ["authorization", `Bearer https://u:${value}@o.example.test/`, value, [value]],
      ["x-api-key", `other-key-value https://u:${value}@o.example.test/`, value, [value]],
      ["x-api-key", `prefix-key-value,https://u:${value}@o.example.test/`, value, [value]],
      ["authorization", `Custom proof="https://u:${value}@o.example.test/"`, value, [value]],
      ["x-api-key", JSON.stringify({ access_token: value }), value, [value]],
      ["authorization", `Custom {"access_token": "${value}", "x": 1}`, value, [value]],
      ["x-api-key", `"${value},${other}" second`, `${value},${other}`, [value, other]],
      ["authorization", "Bearer abc,def extra", "abc,def", ["abc,def"]],
    ];
    for (const [name, header, echo, secrets] of cases) {
      for (const [request, response] of [[{ [name]: header }, undefined], [undefined, { [name]: header }]] as const) {
        const result = sanitized(echo, request, response);
        expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, secrets);
      }
    }
    // The gates hold: a count and a weak name's text stay known text (a credential header's JSON leaves are registered
    // whatever their key since round 23).
    const registry = createCredentialRegistry();
    registry.collectRequest({ url: "https://h.example.test/", headers: { "x-ratelimit-remaining-tokens": "149984" } });
    expect(registry.scrub("page pending-page 149984")).toBe("page pending-page 149984");
    const weak = createCredentialRegistry();
    weak.collectResponse({ headers: { "x-auth-request-redirect": "https://a.example.test/cb?state=pending" } });
    expect(weak.scrub("pending")).toBe("pending");
    // A whole value that starts like JSON but does not parse is covered by its runs (nothing in it is parsed).
    const open = createCredentialRegistry();
    expect(() => open.collectRequest({ headers: { "x-api-key": `{"access_token": "${value}` } })).not.toThrow();
    expect(open.scrub(`echo ${value}`)).toBe("echo [REDACTED]");

    const httpClient: HttpClient = { send: async (req) => ({ status: 200, headers: {}, body: `echo ${req.url.endsWith("/quoted") ? `${value},${other}` : value}`, size: 1, duration: 1 }) };
    const items = [
      request("url-token", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "Authorization", value: `Bearer https://u:${value}@o.example.test/` }] }, failing),
      request("json", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "X-Api-Key", value: JSON.stringify({ access_token: value }) }] }, failing),
      request("quoted", { method: "GET", url: "{{baseUrl}}/quoted", headers: [{ name: "X-Api-Key", value: `"${value},${other}" second` }] }, failing),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results.map((result) => result.status)).toEqual(["failed", "failed", "failed"]);
    expectAbsent(outputs, [value, other]);
  });

  it("keeps an opaque URL's explicit empty query and fragment on every URL position", () => {
    const value = fake("opaque");
    const cases: Array<[string, string]> = [
      [`custom:token=${value}?#`, "custom:token=[REDACTED]?#"],
      [`custom:token=${value}?`, "custom:token=[REDACTED]?"],
      [`custom:token=${value}#`, "custom:token=[REDACTED]#"],
      [`custom:token=${value}?#access_token=${value}`, "custom:token=[REDACTED]?#access_token=[REDACTED]"],
    ];
    for (const [url, expected] of cases) {
      expect(redactUrl(url), url).toBe(expected);
      expect(redactUrl(expected), url).toBe(expected);
      const result = sanitizeRequestResult({
        name: "n",
        status: "failed",
        url,
        request: { method: "GET", url, headers: { referer: url } },
        response: { status: 200, headers: { location: url, "content-location": url }, body: "b", redirects: [{ url, status: 302, location: url }] },
        assertions: [],
      } as never) as unknown as { url: string; request: { url: string; headers: Record<string, string> }; response: { headers: Record<string, string>; redirects: Array<{ url: string; location: string }> } };
      for (const emitted of [result.url, result.request.url, result.request.headers.referer, result.response.headers.location, result.response.headers["content-location"], result.response.redirects[0]!.url, result.response.redirects[0]!.location]) {
        expect(emitted, url).toBe(expected);
      }
      for (const name of ["location", "content-location", "referer"]) {
        expect(redactHeaders({ [name]: url }, { base: "https://h.example.test/a" })[name], name).toBe(expected);
      }
    }
  });

  it("unquotes a whitespace-padded credential header in linear time", () => {
    const timed = (n: number, newline: boolean, response: boolean) => {
      const header = { "x-api-key": `"${" ".repeat(n)}${newline ? "\n" : ""}x` };
      let best = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 3; sample += 1) {
        const registry = createCredentialRegistry();
        const started = performance.now();
        if (response) registry.collectResponse({ headers: header });
        else registry.collectRequest({ url: "https://h.example.test/", headers: header });
        best = Math.min(best, performance.now() - started);
      }
      return Math.max(best, 1);
    };
    // 8x the spaces: about 8x when linear, 64x for the lazy unquote regex.
    for (const newline of [false, true]) for (const response of [false, true]) expect(timed(64_000, newline, response) / timed(8_000, newline, response), `${newline} ${response}`).toBeLessThan(16);
  });
});

describe("round 23 boundary families", () => {
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const sanitized = (echo: string, request: Record<string, string> | undefined, response: Record<string, string> | undefined) =>
    sanitizeRequestResult({
      name: "n",
      status: "failed",
      url: "https://h.example.test/x",
      ...(request ? { request: { method: "GET", url: "https://h.example.test/x", headers: request } } : {}),
      response: { status: 200, headers: response ?? {}, body: `echo ${echo}` },
      assertions: [{ name: "echo", passed: false, actual: echo }],
    } as never);

  it("registers every value of a credential header as the union of a plain and a quote-aware reading", async () => {
    const value = fake("union");
    const other = fake("union-other");
    // [header, value, what a body echo and the assertion actual repeat, what must not appear]
    const cases: Array<[string, string, string, string]> = [
      ["x-api-key", `x"y ${value}`, value, value],
      ["authorization", `Bearer x"y ${value}`, value, value],
      ["x-api-key", `"unclosed ${value}`, value, value],
      ["authorization", `Bearer "${value},${other}" extra`, value, value],
      ["authorization", `Bearer "${value},${other}" extra`, other, other],
      ["authorization", `Bearer "${value},${other}" extra`, `${value},${other}`, value],
      ["x-api-key", `"xxxx,https://u:${value}@o.example.test/" y`, value, value],
      ["authorization", `Custom aaaa bbbb {"access_token": "${value}",`, value, value],
      ["x-api-key", `"${value}\\\\" second`, `${value}\\`, value],
      ["authorization", `Custom ["${value}"]`, value, value],
      ["x-api-key", JSON.stringify({ note: value }), value, value],
      ["x-api-key", `${other};${value}`, value, value],
    ];
    for (const [name, header, echo, secret] of cases) {
      for (const [request, response] of [[{ [name]: header }, undefined], [undefined, { [name]: header }]] as const) {
        const result = sanitized(echo, request, response);
        expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [secret]);
      }
    }
    // Nothing in a masked value is parsed: an unclosed JSON container is covered by its runs, a closed one too.
    for (const header of [{ authorization: `Custom aaaa bbbb {"access_token": "${value}",` }, { "x-api-key": `a {"note": "${value}", "x": 1} b` }]) {
      const registry = createCredentialRegistry();
      expect(() => registry.collectRequest({ headers: header })).not.toThrow();
      expect(registry.scrub(`echo ${value}`)).toBe("echo [REDACTED]");
    }
    // The weak gates hold.
    const weak = createCredentialRegistry();
    weak.collectRequest({ url: "https://h.example.test/", headers: { "x-ratelimit-remaining-tokens": "149984" } });
    weak.collectResponse({ headers: { "x-auth-request-redirect": "https://a.example.test/cb?state=pending" } });
    expect(weak.scrub("pending 149984")).toBe("pending 149984");
    const digest = createCredentialRegistry();
    digest.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Digest realm="api.example.test", uri="/x", response="${value}"` } });
    expect(digest.scrub(`api.example.test /x ${value}`)).toBe("api.example.test /x [REDACTED]");

    const httpClient: HttpClient = { send: async (req) => ({ status: 200, headers: {}, body: `echo ${req.url.endsWith("/w") ? other : value}`, size: 1, duration: 1 }) };
    const items = [
      request("stray", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "X-Api-Key", value: `x"y ${value}` }] }, failing),
      request("quoted", { method: "GET", url: "{{baseUrl}}/w", headers: [{ name: "Authorization", value: `Bearer "${value},${other}" extra` }] }, failing),
      request("json", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "X-Api-Key", value: JSON.stringify({ note: value }) }] }, failing),
      request("semicolon", { method: "GET", url: "{{baseUrl}}/w", headers: [{ name: "X-Api-Key", value: `${value};${other}` }] }, failing),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results.map((result) => result.status)).toEqual(["failed", "failed", "failed", "failed"]);
    expectAbsent(outputs, [value, other]);
  });

  it("reads a credential header of stray quotes, short tokens and open containers in linear time", () => {
    const shapes: Array<(n: number) => string> = [(n) => 'x"y '.repeat(n), (n) => '"a '.repeat(n), (n) => '{"a" [1 '.repeat(n), (n) => "a;b,".repeat(n)];
    for (const shape of shapes) {
      const timed = (n: number) => {
        const header = { "x-api-key": shape(n) };
        let best = Number.POSITIVE_INFINITY;
        for (let sample = 0; sample < 3; sample += 1) {
          const registry = createCredentialRegistry();
          const started = performance.now();
          try {
            registry.collectRequest({ url: "https://h.example.test/", headers: header });
          } catch {
            // An open container leaves provenance incomplete; only the time matters here.
          }
          best = Math.min(best, performance.now() - started);
        }
        return Math.max(best, 1);
      };
      // 8x the length: about 8x when linear, 64x when quadratic.
      expect(timed(16_000) / timed(2_000), shape(1)).toBeLessThan(16);
    }
  });
});

describe("round 24 boundary families", () => {
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  const sanitized = (echo: string, request: Record<string, string> | undefined, response: Record<string, string> | undefined) =>
    sanitizeRequestResult({
      name: "n",
      status: "failed",
      url: "https://h.example.test/x",
      ...(request ? { request: { method: "GET", url: "https://h.example.test/x", headers: request } } : {}),
      response: { status: 200, headers: response ?? {}, body: `echo ${echo}` },
      assertions: [{ name: "echo", passed: false, actual: echo }],
    } as never);
  const best = (work: () => void) => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample += 1) {
      const started = performance.now();
      try {
        work();
      } catch {
        // Past the URL-start cap provenance is incomplete; only the time matters here.
      }
      fastest = Math.min(fastest, performance.now() - started);
    }
    return Math.max(fastest, 1);
  };

  it("reads a keyed tail of many URL starts in linear time on every URL position", () => {
    const positions: Array<[string, (url: string) => void]> = [
      ["url", (url) => createCredentialRegistry().collectRequest({ url, headers: {} })],
      ["location", (url) => createCredentialRegistry().collectResponse({ url: "https://h.example.test/", headers: { location: url } })],
      ["referer", (url) => createCredentialRegistry().collectRequest({ url: "https://h.example.test/", headers: { referer: url } })],
    ];
    // [repeated shape, its form with no keyed segment (the plain-path baseline), repeats]
    const shapes: Array<[string, string, number]> = [
      ["/https:/token=a", "/https:/plain-a", 40],
      ["//h.example.test/token=a", "//h.example.test/plain-a", 50],
    ];
    for (const [name, collect] of positions) {
      for (const [shape, plain, n] of shapes) {
        const url = (piece: string, count: number) => `https://h.example.test/token=a${piece.repeat(count)}`;
        // The keyed tail costs a small multiple of the same path read without a key, and 4x the length about 4x.
        const keyed = best(() => collect(url(shape, n)));
        expect(keyed / best(() => collect(url(plain, n))), `${name} ${shape}`).toBeLessThan(25);
        expect(best(() => collect(url(shape, 4 * n))) / keyed, `${name} ${shape}`).toBeLessThan(12);
      }
    }
    // Each start's URL is still read to its own end: userinfo and keyed segments in it are captured.
    const value = fake("tail-start");
    const registry = createCredentialRegistry();
    registry.collectRequest({ url: `https://h.example.test/token=a/https://u:${value}@o.example.test/cb/https:/x//h.example.test/password=${value}-2/c`, headers: {} });
    expect(registry.scrub(`${value} ${value}-2`)).toBe("[REDACTED] [REDACTED]");
  });

  it("registers every run of credential characters in a credential header", async () => {
    const value = fake("run");
    const other = fake("run-other");
    // [header, value, what a body echo and the assertion actual repeat]
    const cases: Array<[string, string, string]> = [
      ["authorization", `Custom {access_token:${value}}`, value],
      ["authorization", `Custom key='${value}'`, value],
      ["x-api-key", `(${value}) second`, value],
      ["x-api-key", `<${value}> second`, value],
      ["authorization", `Bearer ${value}|${other}`, other],
      ["x-api-key", `${value}:${other}`, other],
    ];
    for (const [name, header, echo] of cases) {
      for (const [request, response] of [[{ [name]: header }, undefined], [undefined, { [name]: header }]] as const) {
        const result = sanitized(echo, request, response);
        expectAbsent({ result: JSON.stringify(result), ...reportDirectly([result]) }, [echo]);
      }
    }
    // A name is not a value: the key before =' is never registered, nor the skipped scheme (a key before : is a run,
    // an accepted over-registration, so V:W registers V); the weak gates hold.
    const names = createCredentialRegistry();
    names.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Bearer {access_token:${value}} key='${other}'` } });
    expect(names.scrub(`Bearer key= ${value} ${other}`)).toBe("Bearer key= [REDACTED] [REDACTED]");
    const weak = createCredentialRegistry();
    weak.collectRequest({ url: "https://h.example.test/", headers: { "x-ratelimit-remaining-tokens": "149984" } });
    weak.collectResponse({ headers: { "x-auth-request-redirect": "https://a.example.test/cb?state=pending" } });
    expect(weak.scrub("pending 149984")).toBe("pending 149984");
    // One linear scan: 8x the runs, about 8x the time.
    const runs = (n: number) => best(() => createCredentialRegistry().collectRequest({ url: "https://h.example.test/", headers: { "x-api-key": "ab|cd:".repeat(n) } }));
    expect(runs(16_000) / runs(2_000)).toBeLessThan(16);

    const httpClient: HttpClient = { send: async (req) => ({ status: 200, headers: {}, body: `echo ${req.url.endsWith("/w") ? other : value}`, size: 1, duration: 1 }) };
    const items = [
      request("braced", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "Authorization", value: `Custom {access_token:${value}}` }] }, failing),
      request("angle", { method: "GET", url: "{{baseUrl}}/x", headers: [{ name: "X-Api-Key", value: `<${value}> second` }] }, failing),
      request("pipe", { method: "GET", url: "{{baseUrl}}/w", headers: [{ name: "Authorization", value: `Bearer ${value}|${other}` }] }, failing),
      request("colon", { method: "GET", url: "{{baseUrl}}/w", headers: [{ name: "X-Api-Key", value: `${value}:${other}` }] }, failing),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results.map((result) => result.status)).toEqual(["failed", "failed", "failed", "failed"]);
    expectAbsent(outputs, [value, other]);
  });

  it("never sends a request whose read failed, whatever the read threw", async () => {
    const value = fake("read-failed");
    const v = JSON.stringify(value);
    let sends = 0;
    const httpClient: HttpClient = { send: async () => ((sends += 1), { status: 200, headers: {}, body: `echo ${value}`, size: 1, duration: 1 }) };
    const pre = (code: string) => ({ runtime: { scripts: [{ type: "pre-request" as const, code: `req.headers.authorization = "Bearer " + ${v}; ${code}` }] } });
    const cases: Array<[string, string]> = [
      ["body-undefined", `Object.defineProperty(req, "body", { get() { throw undefined; }, enumerable: true, configurable: true });`],
      ["body-null", `Object.defineProperty(req, "body", { get() { throw null; }, enumerable: true, configurable: true });`],
      ["header-undefined", `Object.defineProperty(req.headers, "x-sig", { get() { throw undefined; }, enumerable: true, configurable: true });`],
      ["proxy-undefined", `req.headers = new Proxy({ authorization: "Bearer " + ${v} }, { ownKeys() { throw undefined; } });`],
      ["header-false", `Object.defineProperty(req.headers, "x-sig", { get() { throw false; }, enumerable: true, configurable: true });`],
    ];
    for (const [name, code] of cases) {
      sends = 0;
      const { report, outputs } = await runAndReportAll([request(name, { method: "GET", url: "{{baseUrl}}/r" }, pre(code))], {
        environment: "test",
        allowScripts: true,
        httpClient,
        retries: 1,
      });
      expect([name, sends]).toEqual([name, 0]);
      const result = report.results[0]!;
      expect([name, result.status]).toEqual([name, "error"]);
      expect(result.response, name).toBeUndefined();
      expect(result.warnings?.includes(PROVENANCE_WARNINGS.collection), name).toBe(true);
      expectAbsent(outputs, [value]);
    }
  });
});

describe("architecture reset: capture follows masking (round 25)", () => {
  const failing = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
  const expectAbsent = (outputs: Record<string, string>, values: string[]) => {
    for (const [name, text] of Object.entries(outputs)) for (const value of values) expect(text, `${name} ${value}`).not.toContain(value);
  };
  /** A fixed-seed generator (mulberry32), so every run draws the same cases. */
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const best = (work: () => void) => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample += 1) {
      const started = performance.now();
      try {
        work();
      } catch {
        // Only the time matters here.
      }
      fastest = Math.min(fastest, performance.now() - started);
    }
    return Math.max(fastest, 1);
  };
  const unicodeEscaped = (text: string) => [...text].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  const percentAll = (text: string) => [...text].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()}`).join("");

  it("scrubs a body echo and the assertion actual of every value a strong header or URL position masks (seeded fuzz)", () => {
    const random = seeded(41_025);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_~";
    // Printable ASCII outside the credential class, quotes, brackets and braces among them.
    const SEPARATORS = [..." !\"#$&'()*,:;<>?@[\\]^`{|}"];
    const wrappers: Array<(value: string) => string> = [
      (v) => v, (v) => `"${v}"`, (v) => `'${v}'`, (v) => `[${v}]`, (v) => `{${v}}`, (v) => `(${v})`, (v) => `<${v}>`,
      (v) => `[true,"${v}"]`, (v) => `[null,"${v}"]`, (v) => `[false,"${v}"`, (v) => `{"k":"${v}"}`, (v) => `{k:${v}}`,
      (v) => `key=${v}`, (v) => `key='${v}'`, (v) => `key="${v}"`, (v) => `"${unicodeEscaped(v)}"`, (v) => `[true,"${unicodeEscaped(v)}"]`, (v) => percentAll(v),
    ];
    const word = () => Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick([...LETTERS])).join("");
    const around = (inner: string) => `${random() < 0.6 ? word() + pick(SEPARATORS) : ""}${inner}${random() < 0.6 ? pick(SEPARATORS) + word() : ""}`;
    const URL_FORMS: Array<(encoded: string) => string> = [
      (e) => `https://u:${e}@o.example.test/p`,
      (e) => `https://o.example.test/cb?page=1&access_token=${e}&x=1`,
      (e) => `https://o.example.test/a;jsessionid=${e};v=2/b`,
      (e) => `https://o.example.test/a/token=${e}/rest`,
    ];
    const positions = ["authorization", "x-api-key", "x-custom-credential", "url", "location", "content-location", "referer", "hop"] as const;
    const failures: string[] = [];
    let cases = 0;
    for (let i = 0; i < 2_400; i += 1) {
      // A value of credential characters, at least 8 long, with a digit and both cases (generated-looking under any gate).
      const value = `Fz${Array.from({ length: 8 + Math.floor(random() * 9) }, () => pick([...LETTERS])).join("")}9q`;
      const where = positions[i % positions.length]!;
      const wrapped = pick(wrappers)(value);
      const request: Record<string, unknown> = { method: "GET", url: "https://h.example.test/x", headers: {} as Record<string, string> };
      const response: Record<string, unknown> = { status: 200, headers: {} as Record<string, string>, body: `echo ${value}` };
      let input: string;
      if (where === "authorization" || where === "x-api-key" || where === "x-custom-credential") {
        input = `${where === "authorization" ? pick(["Bearer ", "Custom ", "", "Basic "]) : ""}${around(wrapped)}`;
        ((random() < 0.5 ? request : response).headers as Record<string, string>)[where] = input;
      } else {
        input = pick(URL_FORMS)(encodeURIComponent(around(wrapped)));
        if (where === "url") request.url = input;
        else if (where === "referer") (request.headers as Record<string, string>).referer = input;
        else if (where === "hop") response.redirects = [{ status: 302, url: input, location: "https://o.example.test/next" }];
        else (response.headers as Record<string, string>)[where] = input;
      }
      const result = sanitizeRequestResult(
        { name: "n", status: "failed", url: request.url, request, response, assertions: [{ name: "echo", passed: false, actual: value }] } as never,
        { redactHeaders: ["x-custom-credential"] },
      );
      cases += 1;
      if (JSON.stringify(result).includes(value)) failures.push(`${where} ${input.split(value).join("<V>")}`);
    }
    expect(cases).toBeGreaterThanOrEqual(2_000);
    expect(failures).toEqual([]);
  }, 30_000);

  it("captures the keyed-tail authority and JSON literal shapes end to end", async () => {
    const value = fake("reset-shape");
    const ui = `${["u", value].join(":")}@`;
    const tails = [`/token=a/https:/${ui}o.example.test/x`, `/token=a/https:\\${ui}o.example.test/x`, `/token=a///${ui}o.example.test/x`];
    const escaped = unicodeEscaped(value);
    const headers: Array<[string, string]> = [["Authorization", `Custom [true,"${escaped}"]`], ["Authorization", `Custom [null,"${escaped}"]`], ["X-Api-Key", `[false,"${escaped}"]`], ["X-Api-Key", `[true,"${escaped}"`]];
    const httpClient: HttpClient = {
      send: async (req) => {
        const path = new URL(req.url).pathname;
        const location = path.startsWith("/loc") ? { location: `https://api.example.test${tails[Number(path.slice(4))]}` } : {};
        return { status: 200, headers: location, body: `echo ${value}`, size: 1, duration: 1 };
      },
    };
    const items = [
      ...tails.map((tail, index) => request(`url-${index}`, { method: "GET", url: `{{baseUrl}}${tail}` }, failing)),
      ...tails.map((tail, index) => request(`referer-${index}`, { method: "GET", url: "{{baseUrl}}/r", headers: [{ name: "Referer", value: `https://api.example.test${tail}` }] }, failing)),
      ...tails.map((_tail, index) => request(`location-${index}`, { method: "GET", url: `{{baseUrl}}/loc${index}` }, failing)),
      ...headers.map(([name, header], index) => request(`header-${index}`, { method: "GET", url: "{{baseUrl}}/h", headers: [{ name, value: header }] }, failing)),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    expect(report.results.every((result) => result.status === "failed")).toBe(true);
    expectAbsent(outputs, [value]);
  }, 30_000);

  it("collects with one emitter pass per field: linear on every URL position and a strong header", () => {
    // 8x the input, about 8x the time.
    const collect = (where: string, text: string) => () => {
      const registry = createCredentialRegistry();
      if (where === "url") registry.collectRequest({ url: text, headers: {} });
      else if (where === "referer") registry.collectRequest({ url: "https://h.example.test/", headers: { referer: text } });
      else if (where === "location") registry.collectResponse({ url: "https://h.example.test/", headers: { location: text } });
      else registry.collectRequest({ url: "https://h.example.test/", headers: { "x-api-key": text } });
    };
    for (const where of ["url", "referer", "location", "header"]) {
      for (const unit of ["/https:/u:p@o", "/a;sid=x", "/%41b", "?a=1&access_token=x", ' "x" [true,'] ) {
        const text = (n: number) => `https://h.example.test/token=a${unit.repeat(n)}`;
        expect(best(collect(where, text(4_000))) / best(collect(where, text(500))), `${where} ${unit}`).toBeLessThan(16);
      }
    }
  }, 60_000);
});

describe("PR round 1 capture families", () => {
  const letters = (label: string) => ["test", label, "letters"].join("").replace(/[^a-z]/g, "");
  const reply = (body: string, headers: Record<string, string> = {}): HttpClientResponse => ({ status: 200, headers, body, size: body.length, duration: 1 });
  const absent = (outputs: Record<string, string>, values: string[]) => {
    for (const [where, text] of Object.entries(outputs)) for (const value of values) expect(text.includes(value), `${where} ${value}`).toBe(false);
  };
  const captured = (collect: (registry: ReturnType<typeof createCredentialRegistry>) => void, value: string, names: string[] = []) => {
    const registry = createCredentialRegistry(names);
    let incomplete = false;
    try {
      collect(registry);
    } catch {
      incomplete = true;
    }
    return { scrubbed: registry.scrub(`echo ${value}`) !== `echo ${value}`, incomplete };
  };

  it("registers what every structured position masks, or makes provenance incomplete", () => {
    const value = letters("nestedpassword");
    for (const url of [`https://h.example.test/a;next=https://u:${value}@o.example.test/x`, `https://h.example.test/a;=https://u:${value}@o.example.test/x`, `https://h.example.test/next=https://u:${value}@o.example.test/x`]) {
      expect(redactUrl(url), url).not.toContain(value);
      expect(captured((registry) => registry.collectRequest({ url }), value), url).toEqual({ scrubbed: true, incomplete: false });
    }
    expect(redactUrl("https://h.example.test/a;next=https://o.example.test/x")).toBe("https://h.example.test/a;next=https://o.example.test/x");
    // A short value is matched as a whole word; a marker's own words are values too, but a marker is never scrubbed.
    const short = createCredentialRegistry();
    short.collectRequest({ url: "https://h.example.test/?access_token=abc", headers: { authorization: "Bearer because" } });
    expect(short.scrub("echo abc xabcx because")).toBe("echo [REDACTED] xabcx [REDACTED]");
    expect(short.scrub(`${WITHHELD} [REDACTED: nesting too deep]`)).toBe(`${WITHHELD} [REDACTED: nesting too deep]`);
    const upgraded = createCredentialRegistry();
    upgraded.add(12345.678);
    upgraded.add("12345.678");
    expect(upgraded.scrub("x12345.678y")).toBe("x[REDACTED]y");
    const cookie = letters("sessionvalue");
    expect(captured((registry) => registry.collectResponse({ headers: { "set-cookie": `theme=blue; sid=${cookie}` } }), cookie)).toEqual({ scrubbed: true, incomplete: false });
    expect(captured((registry) => registry.collectResponse({ headers: { "set-cookie": `bad name=x; theme=${cookie}` } }), cookie).scrubbed).toBe(true);
    expect(captured((registry) => registry.collectResponse({ headers: { code: "482913" } }), "482913", ["Code"]).scrubbed).toBe(true);
    const punctuation = ["!@#", "$^&"].join("");
    for (const authorization of [`Custom {"client_secret":"${punctuation}"}`, `Digest username="u", realm="api.example.test", response="${punctuation}"`]) {
      expect(captured((registry) => registry.collectRequest({ headers: { authorization } }), punctuation).scrubbed, authorization).toBe(true);
    }
    expect(captured((registry) => registry.collectRequest({ headers: { authorization: 'Digest realm="api.example.test"' } }), "api.example.test").scrubbed).toBe(false);
    const leaf = fake("duplicate-container");
    for (const body of [`{"access_token":["${leaf}"],"access_token":"x"}`, `{"access_token":{"v":"${leaf}"},"access_token":"x"}`]) {
      // A dropped container is walked as a kept one is (PR round 2): its credential leaves are recorded.
      expect(captured((registry) => registry.collectResponse({ body }), leaf), body).toEqual({ scrubbed: true, incomplete: false });
    }
    const shared = { k: ["tok" + "Ab9x".repeat(4)] };
    expect(captured((registry) => registry.collectResponse({ body: { meta: shared, password: shared } }), shared.k[0]).scrubbed).toBe(true);
    expect(captured((registry) => registry.collectRequest({ body: { grant_type: "authorization_code", code: "plainword" } }), "plainword").scrubbed).toBe(true);
  });

  it("emits a relative URL header at its dot-resolved target when the cut segment is climbed out of", () => {
    const value = fake("dot-segment");
    for (const [ref, out] of [[`/token=${value}/../../safe`, "/safe"], [`token=${value}/../../safe`, "../safe"], [`x/token=${value}/../y?q=1`, "x/y?q=1"]]) {
      const headers = redactHeaders({ location: ref, "content-location": ref, referer: ref }, { base: "https://h.example.test/a/b/c" });
      expect(headers, ref).toEqual({ location: out, "content-location": out, referer: out });
      expect(new URL(out, "https://h.example.test/a/b/c").href, ref).toBe(new URL(ref, "https://h.example.test/a/b/c").href);
    }
    expect(captured((registry) => registry.collectResponse({ url: "https://h.example.test/a/b/c", headers: { location: `/token=${value}/../../safe` } }), value).scrubbed).toBe(true);
  });

  it("trims slash runs of a credential run in linear time", () => {
    const time = (n: number) => {
      const header = { authorization: `Bearer a${"/".repeat(n)}b` };
      let best = Infinity;
      for (let i = 0; i < 3; i += 1) {
        const start = performance.now();
        createCredentialRegistry().collectRequest({ headers: header });
        best = Math.min(best, performance.now() - start);
      }
      return Math.max(best, 1);
    };
    expect(time(32_000) / time(4_000)).toBeLessThan(16);
  });

  it("covers every output: a configured Code header, a cookie pair, a nested URL, a later reveal and script state", async () => {
    const code = "482913";
    const cookie = letters("cookiesession");
    const nested = letters("nestedsecret");
    const later = fake("later-reveal");
    const scripted = fake("script-defined");
    const sent: string[] = [];
    const httpClient: HttpClient = {
      async send(req) {
        sent.push(req.url);
        if (req.url.includes("/first")) return reply(`echo ${later}`);
        return reply(`echo ${code} ${cookie} ${nested}`, { code, "set-cookie": `theme=blue; sid=${cookie}` });
      },
    };
    const echo = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
    const items = [
      request("first", { method: "GET", url: "{{baseUrl}}/first" }),
      request("second", { method: "GET", url: `{{baseUrl}}/a;next=https://u:${nested}@o.example.test/x` }, echo),
      request("third", { method: "GET", url: `{{baseUrl}}/third?access_token=${later}` }),
      request("fourth", { method: "GET", url: "{{baseUrl}}/fourth" }, {
        runtime: { scripts: [{ type: "pre-request", code: `Object.defineProperty(env, "api_token", { value: "x", writable: true, configurable: true, enumerable: true }); env.api_token = ${JSON.stringify(scripted)}; const echoed = env.api_token; delete env.api_token; throw new Error("bad " + echoed);` }] },
      }),
      request("fifth", { method: "GET", url: "{{baseUrl}}/fifth" }, {
        runtime: { scripts: [{ type: "pre-request", code: `const h = { "x-a": "1" }; req.headers = h; if (req.headers !== h || Object.getOwnPropertyDescriptor(req, "headers").value !== h) throw new Error("identity");` }] },
      }),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, redactHeaders: ["Code"], httpClient });
    absent(outputs, [code, cookie, nested, later, scripted]);
    const byName = (name: string) => report.results.find((result) => result.name === name)!;
    expect(byName("second").assertions[0]).toMatchObject({ passed: false, actual: "echo [REDACTED] [REDACTED] [REDACTED]" });
    expect(byName("fourth").error).toBe("Pre-request script failed: Error: bad [REDACTED]");
    // A headers object the script assigned keeps its identity on every route, and the request still reaches the client.
    expect(byName("fifth").status).toBe("passed");
    expect(sent.some((url) => url.endsWith("/fifth"))).toBe(true);
  });
});

describe("PR round 1 delta-review families", () => {
  const captured = (collect: (registry: ReturnType<typeof createCredentialRegistry>) => void, value: string) => {
    const registry = createCredentialRegistry();
    let incomplete = false;
    try {
      collect(registry);
    } catch {
      incomplete = true;
    }
    return { scrubbed: registry.scrub(`echo ${value}`) !== `echo ${value}`, incomplete };
  };

  it("scrubs a known value inside marker-shaped input, keeping only the fixed markers", () => {
    const value = fake("marker-shaped");
    const registry = createCredentialRegistry();
    registry.collectRequest({ headers: { authorization: `Bearer ${value}` } });
    expect(registry.scrub(`echo [REDACTED: ${value}] [REDACTED:${value}]`)).not.toContain(value);
    expect(registry.scrub(`${WITHHELD} [REDACTED]`)).toBe(`${WITHHELD} [REDACTED]`);
  });

  it("keeps a dot-resolved relative URL header on its parser target, never a new authority", () => {
    const value = fake("dot-authority");
    const base = "https://h.example.test/a/b/c";
    for (const ref of [`/token=${value}/..//other.example.test/x`, `token=${value}/..//other.example.test/x`, `/x/..//evil.example.test/token=${value}`, `x/..//y/token=${value}`]) {
      const out = redactHeaders({ location: ref }, { base }).location;
      expect(out, ref).not.toContain(value);
      expect(new URL(out, base).href, ref).toBe(new URL(ref.replace(value, "[REDACTED]"), base).href);
    }
  });

  it("cuts a nested scheme-relative or extra-slash URL with userinfo under any key", () => {
    const value = fake("nested-userinfo");
    for (const url of [`https://h.example.test/a;next=//u:${value}@o.example.test/x`, `https://h.example.test/a;next=https:///u:${value}@o.example.test/x`, `https://h.example.test/next=//u:${value}@o.example.test/x`]) {
      expect(redactUrl(url), url).not.toContain(value);
      expect(captured((registry) => registry.collectRequest({ url }), value), url).toEqual({ scrubbed: true, incomplete: false });
    }
  });

  it("finds dropped JSON duplicates per object", () => {
    const value = fake("dropped-member");
    expect(captured((registry) => registry.collectResponse({ body: '[{"id":1,"token":{"kind":"pat"}},{"id":2,"token":{"kind":"pat"}}]' }), "pat").incomplete).toBe(false);
    expect(captured((registry) => registry.collectResponse({ body: '{"a":{"access_token":{"k":1}},"b":{"access_token":{"k":2}},"ok":true}' }), "true").incomplete).toBe(false);
    // A dropped container is walked as a kept one is (PR round 2), so its credential leaves are recorded.
    expect(captured((registry) => registry.collectResponse({ body: `{"data":{"access_token":{"v":"${value}"}},"data":{}}` }), value)).toEqual({ scrubbed: true, incomplete: false });
    // A dropped text under another name (a pair's value) is recorded; a dropped number keeps the body's diagnostics.
    expect(captured((registry) => registry.collectResponse({ body: `{"name":"access_token","value":"${value}","value":"x"}` }), value)).toEqual({ scrubbed: true, incomplete: false });
    expect(captured((registry) => registry.collectResponse({ body: '{"count":1,"count":2}' }), "2").incomplete).toBe(false);
    // The grant check reads data properties only: no getter read is added before the walk's reads, which record it.
    let reads = 0;
    const body = Object.defineProperty({ grant_type: "authorization_code" }, "access_token", { enumerable: true, get: () => ((reads += 1), reads <= 2 ? value : "ordinary") });
    expect(captured((registry) => registry.collectRequest({ body }), value).scrubbed).toBe(true);
  });

  it("reads a nested URL value as the parser does and matches short values in hosts and quoted members", () => {
    const value = fake("parsed-nested");
    const base = "https://h.example.test/a/b/c";
    expect(redactHeaders({ location: "/a;next=custom:/users@example.test/profile" }, { base }).location).toBe("/a;next=custom:/users@example.test/profile");
    const spaced = `https://h.example.test/a;next=%20https://u:${value}@o.example.test/x`;
    expect(redactUrl(spaced)).not.toContain(value);
    expect(captured((registry) => registry.collectRequest({ url: spaced }), value)).toEqual({ scrubbed: true, incomplete: false });
    const registry = createCredentialRegistry();
    registry.collectRequest({ headers: { authorization: "MAC AbC" } });
    expect(redactUrl("https://abc/", { registry })).not.toContain("abc");
    expect(registry.scrub("MAC")).toBe("MAC");
    const mixed = ["test", "!^&*", "more"].join("");
    const quoted = createCredentialRegistry();
    quoted.collectRequest({ headers: { authorization: `Custom proof="${mixed}" extra`, "proxy-authorization": 'Digest realm="&!?@"' } });
    expect(quoted.scrub(`echo ${mixed} &!?@`)).toBe("echo [REDACTED] &!?@");
    for (const cookie of ["bad name=testplainwords", "testplainwords"]) expect(captured((r) => r.collectRequest({ headers: { cookie } }), "testplainwords").scrubbed, cookie).toBe(true);
  });

  it("registers the masked name text of a cookie pair that does not parse", () => {
    const value = fake("cookie-prefix");
    expect(captured((registry) => registry.collectResponse({ headers: { "set-cookie": `bad ${value}=x; theme=blue` } }), value).scrubbed).toBe(true);
    expect(captured((registry) => registry.collectRequest({ headers: { cookie: `a=1; bad ${value}=x` } }), value).scrubbed).toBe(true);
  });

  it("registers a short whitespace token of a credential header as a whole word", () => {
    const registry = createCredentialRegistry();
    registry.collectRequest({ headers: { authorization: "Bearer abc trailing" } });
    expect(registry.scrub("echo abc xabcx")).toBe("echo [REDACTED] xabcx");
  });

  it("gives each reporter callback a copy, so a reporter cannot change the returned report", async () => {
    const value = fake("reporter-write");
    const httpClient: HttpClient = { send: async () => ({ status: 200, headers: {}, body: "ok", size: 2, duration: 1 }) };
    let completed: RunReport | undefined;
    const report = await runCollection(collection([request("one", { method: "GET", url: "{{baseUrl}}/one" })]), {
      environment: "test",
      httpClient,
      reporter: {
        onRequestComplete(result) {
          if (result.response) result.response.body = `echo ${value}`;
          result.error = value;
        },
        onComplete: (done) => (completed = done),
      },
    });
    expect(JSON.stringify(report)).not.toContain(value);
    expect(JSON.stringify(completed)).not.toContain(value);
    expect(resultItemOf(report.results[0])?.name).toBe("one");
  });
});

describe("PR round 2 families", () => {
  const letters = (label: string) => ["test", label, "letters"].join("").replace(/[^a-z]/g, "");
  const reply = (body: string, headers: Record<string, string> = {}): HttpClientResponse => ({ status: 200, headers, body, size: body.length, duration: 1 });
  const captured = (collect: (registry: ReturnType<typeof createCredentialRegistry>) => void, value: string) => {
    const registry = createCredentialRegistry();
    let incomplete = false;
    try {
      collect(registry);
    } catch {
      incomplete = true;
    }
    return { scrubbed: registry.scrub(`echo ${value}`) !== `echo ${value}`, incomplete };
  };

  it("cuts and registers %40 userinfo under an empty or non-credential path key", () => {
    const value = letters("encodedat");
    for (const url of [`https://h.example.test/a;next=https://u:${value}%40o.example.test/x`, `https://h.example.test/a;=https://u:${value}%40o.example.test/x`, `https://h.example.test/next=https://u:${value}%40o.example.test/x`]) {
      expect(redactUrl(url), url).not.toContain(value);
      expect(captured((registry) => registry.collectRequest({ url }), value), url).toEqual({ scrubbed: true, incomplete: false });
    }
  });

  it("cuts a %2F password as written and bounds nested URL readings", () => {
    const value = letters("slashedpassword");
    const url = `https://h.example.test/a;next=https://u:${value}%2Fmore%40o.example.test/x`;
    // Neither reading parses the authority: it is cut whole and the source is incomplete (its diagnostics withheld).
    expect(redactUrl(url)).not.toContain(value);
    expect(captured((registry) => registry.collectRequest({ url }), value).incomplete).toBe(true);
    // Read as written, the password is V/z: masked, and registered whole.
    const plain = `https://h.example.test/a;next=https://u:${value}%2Fz@o.example.test/x`;
    expect(redactUrl(plain)).not.toContain(value);
    expect(captured((registry) => registry.collectRequest({ url: plain }), `${value}/z`)).toEqual({ scrubbed: true, incomplete: false });
    const nested = (n: number) => `https://h.example.test${`/a;n=https://u:${value}@o.example.test`.repeat(n)}/end`;
    expect(redactUrl(nested(64))).not.toContain(value);
    const timed = (text: string) => {
      const started = performance.now();
      for (let run = 0; run < 3; run += 1) redactUrl(text);
      return Math.max(performance.now() - started, 1);
    };
    expect(timed(nested(2_000)) / timed(nested(250))).toBeLessThan(16);
  });

  it("keeps a nested URL's host and path under a non-credential path key, redacting its userinfo", () => {
    const value = fake("nested-safe");
    const base = "https://h.example.test/a/b/c";
    const out = redactHeaders({ location: `/a;next=https://u:${value}@o.example.test/safe?q=1` }, { base }).location;
    expect(out).not.toContain(value);
    expect(out).toContain("o.example.test/safe?q=1");
    // A dot-resolved relative reference keeps a leading space in its path (the parser strips it at the start of input).
    for (const ref of [`token=${value}/../ report`, `token=${value}/../%20report`]) {
      const emitted = redactHeaders({ location: ref }, { base }).location;
      expect(emitted, ref).not.toContain(value);
      expect(new URL(emitted, base).href, ref).toBe(new URL(ref.replace(value, "[REDACTED]"), base).href);
    }
  });

  it("records dropped JSON members as a kept member's walk would, and whole numbers", () => {
    const value = fake("dropped-pair");
    const json = (body: string) => (registry: ReturnType<typeof createCredentialRegistry>) => registry.collectResponse({ body, headers: { "content-type": "application/json" } });
    expect(captured(json('{"otp":123456e1,"otp":"replaced"}'), "1234560")).toEqual({ scrubbed: true, incomplete: false });
    expect(captured(json('{"otp":1234.5,"otp":"replaced"}'), "1234.5")).toEqual({ scrubbed: true, incomplete: false });
    expect(captured(json(`{"name":"access_token","value":"${value}","name":"unrelated"}`), value)).toEqual({ scrubbed: true, incomplete: false });
    expect(captured(json(`{"name":"access_token","value":"${value}","value":"x"}`), value)).toEqual({ scrubbed: true, incomplete: false });
    expect(captured(json(`{"data":{"access_token":"${value}"},"data":{}}`), value)).toEqual({ scrubbed: true, incomplete: false });
    // A dropped member under another name that is no pair registers nothing and keeps the body's diagnostics.
    expect(captured(json('{"message":"ordinary","message":"later","detail":"ordinary"}'), "ordinary")).toEqual({ scrubbed: false, incomplete: false });
    expect(captured(json('{"message":{"a":1},"message":"later"}'), "later")).toEqual({ scrubbed: false, incomplete: false });
    // Both halves of a pair dropped, in either order: each value pairs with the credential name.
    for (const body of [`{"name":"access_token","value":"${value}","name":"ordinary","value":"safe"}`, `{"value":"${value}","name":"access_token","value":"x","name":"y"}`]) {
      expect(captured(json(body), value), body).toEqual({ scrubbed: true, incomplete: false });
    }
  });

  it("scans many duplicates of one key beside a long value in linear time", () => {
    const body = (n: number) => `{"note":"${"n".repeat(n)}",${'"k":1,'.repeat(n)}"k":2}`;
    const timed = (text: string) => {
      const samples: number[] = [];
      for (let sample = 0; sample < 5; sample += 1) {
        const started = performance.now();
        createCredentialRegistry().collectResponse({ body: text });
        samples.push(performance.now() - started);
      }
      return Math.max(samples.sort((a, b) => a - b)[2], 1);
    };
    expect(timed(body(80_000)) / timed(body(10_000))).toBeLessThan(16);
  });

  it("scans duplicate members in linear time on an adversarial string", () => {
    const body = (n: number) => JSON.stringify({ a: `"\\a${'\\"\\a'.repeat(n)}`, a2: "x" });
    const timed = (text: string) => {
      const registry = createCredentialRegistry();
      registry.collectResponse({ body: text });
      const samples: number[] = [];
      for (let sample = 0; sample < 5; sample += 1) {
        const started = performance.now();
        createCredentialRegistry().collectResponse({ body: text });
        samples.push(performance.now() - started);
      }
      return Math.max(samples.sort((a, b) => a - b)[2], 1);
    };
    expect(timed(body(200_000)) / timed(body(25_000))).toBeLessThan(16);
  });

  it("registers escaped quoted auth-param values in both spellings and keeps a spaced descriptive realm", () => {
    const head = letters("escapedproof");
    const registry = createCredentialRegistry();
    registry.collectRequest({ headers: { authorization: `Digest username="ops", response="${head}\\"!&?", realm${" ".repeat(40)}=  "api.example.test"` } });
    expect(registry.scrub(`echo ${head}"!&? end`)).toBe("echo [REDACTED] end");
    expect(registry.scrub(`echo ${head}\\"!&? end`)).toBe("echo [REDACTED] end");
    expect(registry.scrub("echo api.example.test")).toBe("echo api.example.test");
  });

  it("registers an open-quote cookie value with no cookie-name gate", () => {
    const value = letters("openquoteplain");
    expect(captured((registry) => registry.collectRequest({ headers: { cookie: `theme="${value}; Path=/` } }), value)).toEqual({ scrubbed: true, incomplete: false });
    expect(captured((registry) => registry.collectResponse({ headers: { "set-cookie": `theme="${value}; Path=/` } }), value)).toEqual({ scrubbed: true, incomplete: false });
    const punctuated = ["test", "!", "open", "!", "quote"].join("");
    expect(captured((registry) => registry.collectResponse({ headers: { "set-cookie": `theme="${punctuated}; Path=/` } }), punctuated)).toEqual({ scrubbed: true, incomplete: false });
  });

  it("registers three-character values from every structured candidate as whole words", () => {
    for (const [collect, short] of [
      [(r: ReturnType<typeof createCredentialRegistry>) => r.collectRequest({ url: "https://h.example.test/x?access_token=mac" }), "mac"],
      [(r: ReturnType<typeof createCredentialRegistry>) => r.collectRequest({ headers: { authorization: "Bearer mac" } }), "mac"],
      [(r: ReturnType<typeof createCredentialRegistry>) => r.collectRequest({ url: ["https://abc", "x@h.example.test/"].join(":") }), "abc"],
      [(r: ReturnType<typeof createCredentialRegistry>) => r.collectRequest({ headers: { authorization: 'Digest username="ops", response="xyz"' } }), "xyz"],
    ] as const) {
      expect(captured(collect, short), short).toEqual({ scrubbed: true, incomplete: false });
    }
    const scheme = createCredentialRegistry();
    scheme.collectRequest({ headers: { authorization: "MAC AbC" } });
    expect(scheme.scrub("MAC")).toBe("MAC");
  });

  it("masks a password element's next-line value when an attribute holds >", () => {
    const value = fake("xml-attribute");
    for (const body of [`<creds><password hint="a>b">\n${value}\n</password></creds>`, `<creds><password hint="x>\n${value}\n</password></creds>`]) {
      expect(redactText(body), body).not.toContain(value);
    }
  });

  it("stops the run at a throwing completion callback and streams a copy that keeps the sanitizer's state", async () => {
    const sent: string[] = [];
    const httpClient: HttpClient = { send: async (req) => (sent.push(req.url), reply("ok")) };
    const items = [request("one", { method: "GET", url: "{{baseUrl}}/one" }), request("two", { method: "GET", url: "{{baseUrl}}/two" }), request("three", { method: "GET", url: "{{baseUrl}}/three" })];
    await expect(runCollection(collection(items), { environment: "test", httpClient, reporter: { onRequestComplete: () => { throw new Error("sink down"); } } })).rejects.toThrow("sink down");
    expect(sent).toEqual(["https://api.example.test/one"]);

    // A callback that forwards its streamed copy (no response body: a capped JSON body is in the final report only)
    // through the public boundary gets the same record back.
    const limit = 10 * 1024 * 1024;
    const big = JSON.stringify({ items: "p".repeat(limit) });
    const forwarded: Array<[unknown, unknown]> = [];
    const report = await runCollection(collection([request("big", { method: "GET", url: "{{baseUrl}}/big" })]), {
      environment: "test",
      httpClient: { send: async () => reply(big, { "content-type": "application/json" }) },
      reporter: { onRequestComplete: (result) => void forwarded.push([sanitizeRequestResult(result), result]) },
    });
    expect(forwarded[0]?.[0]).toEqual(forwarded[0]?.[1]);
    expect(Buffer.byteLength(report.results[0]?.response?.body ?? "", "utf8")).toBeLessThanOrEqual(limit);
  }, 60_000);

  it("stops parallel workers at a throwing callback and streams bail-skipped items", async () => {
    const sent: string[] = [];
    const httpClient: HttpClient = { send: async (req) => (sent.push(req.url), await new Promise((resolve) => setTimeout(resolve, req.url.endsWith("/one") ? 1 : 30)), reply("ok")) };
    const items = ["one", "two", "three", "four"].map((name) => request(name, { method: "GET", url: `{{baseUrl}}/${name}` }));
    await expect(runCollection(collection(items), { environment: "test", httpClient, parallel: true, concurrency: 2, reporter: { onRequestComplete: () => { throw new Error("sink down"); } } })).rejects.toThrow("sink down");
    expect(sent.length).toBe(2);
    const streamed: string[] = [];
    const failing = testScript(`test("fails", function() { expect(1).to.equal(2); });`);
    await runCollection(collection([request("a", { method: "GET", url: "{{baseUrl}}/a" }, failing), request("b", { method: "GET", url: "{{baseUrl}}/b" })]), {
      environment: "test",
      allowScripts: true,
      bail: true,
      httpClient: { send: async () => reply("ok") },
      reporter: { onRequestComplete: (result) => void streamed.push(result.status) },
    });
    expect(streamed).toEqual(["failed", "skipped"]);
  });

  it("streams no response data a later request may reveal; the final report and onComplete hold it scrubbed", async () => {
    const revealed = fake("streamed-reveal");
    const httpClient: HttpClient = { send: async (req) => (req.url.endsWith("/echo") ? reply(`upstream said ${revealed}`) : reply(JSON.stringify({ access_token: revealed }), { "content-type": "application/json" })) };
    const echo = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
    const items = [request("1-echo", { method: "GET", url: "{{baseUrl}}/echo" }, echo), request("2-token", { method: "GET", url: "{{baseUrl}}/token" })];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    for (const [where, text] of Object.entries(outputs)) expect(text.includes(revealed), where).toBe(false);
    expect(report.results[0]?.assertions[0]).toMatchObject({ passed: false, actual: "upstream said [REDACTED]" });
    expect(outputs.console).toContain("echo");
  });

  it("delta review 2: dropped pair containers and names, encoded authorities, spaced open quotes, quoted pairs", () => {
    const value = fake("delta-two");
    const json = (body: string) => (registry: ReturnType<typeof createCredentialRegistry>) => registry.collectResponse({ body, headers: { "content-type": "application/json" } });
    for (const body of [`{"value":{"access_token":"${value}"},"value":"safe"}`, `{"key":{"token":"${value}"},"key":1}`, `{"name":"code","name":"access_token","name":"ordinary","value":"${value}","value":"safe"}`]) {
      expect(captured(json(body), value), body).toEqual({ scrubbed: true, incomplete: false });
    }
    let nested = "{}";
    const wrapped = (n: number) => {
      nested = "{}";
      for (let level = 0; level < n; level += 1) nested = `{"name":${nested},"name":"ordinary"}`;
      return nested;
    };
    const timed = (text: string) => {
      const started = performance.now();
      // Nested dropped values past the body's length fail closed (incomplete), after linear work.
      for (let run = 0; run < 3; run += 1) expect(() => createCredentialRegistry().collectResponse({ body: text })).toThrow();
      return Math.max(performance.now() - started, 1);
    };
    expect(timed(wrapped(2_000)) / timed(wrapped(250))).toBeLessThan(16);
    const encoded = letters("encodedusername");
    const url = `https://h.example.test/a;next=https://u%2F${encoded}%40o.example.test/x`;
    expect(redactUrl(url)).not.toContain(encoded);
    const punctuated = ["test", "!", "cookie", "!", "value"].join("");
    for (const header of [{ cookie: `theme= "${punctuated}; Path=/` }, { "set-cookie": `theme= "${punctuated}; Path=/` }]) {
      expect(captured((registry) => registry.collectResponse({ headers: header }), punctuated), JSON.stringify(header)).toEqual({ scrubbed: true, incomplete: false });
    }
    expect(captured((registry) => registry.collectRequest({ headers: { authorization: 'Digest username="ops", response="x\\!y"' } }), "x!y")).toEqual({ scrubbed: true, incomplete: false });
  });

  it("delta review 2: streamed records withhold assertion names; onComplete renders the final diagnostics", async () => {
    const revealed = fake("named-reveal");
    const httpClient: HttpClient = {
      send: async (req) => {
        if (req.url.endsWith("/down")) throw new Error("connection refused");
        return req.url.endsWith("/echo") ? reply(revealed) : reply(JSON.stringify({ access_token: revealed }), { "content-type": "application/json" });
      },
    };
    const named = testScript(`test(res.body, function() { expect(res.body).to.equal("x"); });`);
    const items = [request("1-echo", { method: "GET", url: "{{baseUrl}}/echo" }, named), request("2-token", { method: "GET", url: "{{baseUrl}}/token" }), request("3-down", { method: "GET", url: "{{baseUrl}}/down" })];
    const logs = logCollector();
    const consoleText: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
    await runCollection(collection(items), {
      environment: "test",
      allowScripts: true,
      httpClient,
      reporter: {
        onRequestComplete: (result) => (logs.reporter.onRequestComplete?.(result), consoleReporter.onRequestComplete?.(result)),
        onComplete: (report) => (logs.reporter.onComplete?.(report as never), consoleReporter.onComplete?.(report)),
      },
    });
    const outputs = { console: consoleText.join(""), logfn: JSON.stringify(logs.records) };
    for (const [where, text] of Object.entries(outputs)) {
      expect(text.includes(revealed), where).toBe(false);
      expect(text, where).toContain("connection refused");
      expect(text, where).toContain("[REDACTED]");
    }
  });

  it("delta review 2: a parallel callback failure stops a sibling's retry", async () => {
    const sent: string[] = [];
    let release: (() => void) | undefined;
    const httpClient: HttpClient = {
      send: async (req) => {
        sent.push(req.url);
        if (req.url.endsWith("/a")) return reply("ok");
        await new Promise<void>((resolve) => (release = resolve));
        return { status: 503, headers: {}, body: "busy", size: 4, duration: 1 };
      },
    };
    const items = [request("a", { method: "GET", url: "{{baseUrl}}/a" }), request("b", { method: "GET", url: "{{baseUrl}}/b" })];
    const run = runCollection(collection(items), { environment: "test", httpClient, parallel: true, concurrency: 2, retries: 1, reporter: { onRequestComplete: (result) => { if (result.statusCode === 200) { setTimeout(() => release?.(), 5); throw new Error("sink down"); } } } });
    await expect(run).rejects.toThrow("sink down");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent.filter((url) => url.endsWith("/b")).length).toBe(1);
  });

  it("PR round 3: a throwing callback stops every later send: a rejected retry, a 503 retry, a queued item's first send", async () => {
    const sent: string[] = [];
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const httpClient: HttpClient = {
      send: async (req) => {
        sent.push(req.url);
        if (req.url.endsWith("/a")) return reply("ok");
        await held;
        if (req.url.endsWith("/reject")) throw new Error("connection reset");
        return { status: 503, headers: {}, body: "busy", size: 4, duration: 1 };
      },
    };
    // Many awaits in a pre-request script: the queued item is still in pre-request work when the callback throws.
    const slow = { runtime: { scripts: [{ type: "pre-request" as const, code: "for (let tick = 0; tick < 2000; tick += 1) await null;" }] } };
    const items = [
      request("a", { method: "GET", url: "{{baseUrl}}/a" }),
      request("reject", { method: "GET", url: "{{baseUrl}}/reject" }),
      request("busy", { method: "GET", url: "{{baseUrl}}/busy" }),
      request("queued", { method: "GET", url: "{{baseUrl}}/queued" }, slow),
    ];
    let calls = 0;
    const onRequestComplete = () => {
      calls += 1;
      setTimeout(() => release?.(), 5);
      throw new Error("sink down");
    };
    const run = runCollection(collection(items), { environment: "test", httpClient, allowScripts: true, parallel: true, concurrency: 4, retries: 2, reporter: { onRequestComplete } });
    await expect(run).rejects.toThrow("sink down");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(1);
    for (const [path, count] of [["/a", 1], ["/reject", 1], ["/busy", 1], ["/queued", 0]] as const) {
      expect(sent.filter((url) => url.endsWith(path)).length, path).toBe(count);
    }
  });

  it("PR round 3: a streamed record keeps outcomes only; a later response naming an earlier URL or body value stays out", async () => {
    const revealed = letters("laterrevealedvalue");
    const httpClient: HttpClient = { send: async (req) => (req.url.endsWith("/token") ? reply(JSON.stringify({ access_token: revealed }), { "content-type": "application/json" }) : reply("ok")) };
    const items = [
      request("1-echo", { method: "POST", url: `{{baseUrl}}/echo/${revealed}`, headers: [{ name: "x-trace", value: revealed }], body: { type: "text", data: `note ${revealed}` } }),
      request("2-token", { method: "GET", url: "{{baseUrl}}/token" }),
    ];
    const streamed: unknown[] = [];
    const logs = logCollector();
    const consoleText: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
    const report = await runCollection(collection(items), {
      environment: "test",
      httpClient,
      reporter: {
        onRequestComplete: (result) => (streamed.push(result), logs.reporter.onRequestComplete?.(result), consoleReporter.onRequestComplete?.(result)),
        onComplete: (done) => (logs.reporter.onComplete?.(done as never), consoleReporter.onComplete?.(done)),
      },
    });
    const outputs = { streamed: JSON.stringify(streamed), console: consoleText.join(""), logfn: JSON.stringify(logs.records), json: JSON.stringify(report) };
    for (const [where, text] of Object.entries(outputs)) expect(text.includes(revealed), where).toBe(false);
    expect(streamed[0]).toMatchObject({ method: "POST", status: "passed", statusCode: 200, request: { headers: {} } });
    expect(report.results[0]?.url).toContain("/echo/[REDACTED]");
  });

  it("PR round 3: dropped members under a credential owner or a nonce pair, an ambiguous XML start tag and a BigInt credential, in every output", async () => {
    const owned = `${fake("owned-dropped")}9Q`;
    const nonce = ["Ab", "C1", "23", "xY", "z7", "89", "Qw"].join("");
    const xml = letters("xmlnextline");
    const stray = letters("xmlstray");
    const digits = String(7_654_321);
    const httpClient: HttpClient = {
      async send(req) {
        if (req.url.endsWith("/login")) return reply(`{"password":{"a":"${owned}","a":"x"},"pair":{"name":"nonce","value":"${nonce}","name":"x","value":"y"},"otp":"${digits}"}`, { "content-type": "application/json" });
        if (req.url.endsWith("/xml")) return reply(`<creds><password hint="a>b\n${xml}\n</password><password a='b>${stray}</password> it's></creds>`, { "content-type": "application/xml" });
        return reply(digits);
      },
    };
    const echo = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
    const big = testScript(`test("actual", function() { expect(BigInt(res.body)).to.equal(BigInt(1)); }); test("expected", function() { expect(BigInt(1)).to.equal(BigInt(res.body)); });`);
    const items = [
      request("1-login", { method: "GET", url: "{{baseUrl}}/login" }),
      request("2-echo", { method: "GET", url: "{{baseUrl}}/echo" }, testScript(`test("echo", function() { expect("${owned} ${nonce}").to.equal("x"); });`)),
      request("3-xml", { method: "GET", url: "{{baseUrl}}/xml" }, echo),
      request("4-big", { method: "GET", url: "{{baseUrl}}/big" }, big),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    for (const [where, text] of Object.entries(outputs)) {
      for (const value of [owned, nonce, xml, stray, digits]) expect(text.includes(value), `${where} ${value}`).toBe(false);
    }
    expect(report.results[3]?.assertions.map((assertion) => assertion.passed)).toEqual([false, false]);
  });

  it("PR round 3: a nested URL under a non-credential or empty matrix key keeps its written host and port", () => {
    const password = letters("nestedport");
    const hop = "https://h.example.test/a/b/c";
    for (const key of ["next", ""]) {
      const original = `https://h.example.test/a;${key}=https://u:${password}@Mixed.Example.TEST:443/Cb/x`;
      const emitted = redactUrl(original);
      expect(emitted, key).not.toContain(password);
      expect(emitted, key).toContain("Mixed.Example.TEST:443/Cb/x");
      expect(new URL(emitted, hop).href, key).toBe(new URL(original.replace(`u:${password}@`, ""), hop).href);
    }
  });

  it("PR round 3 delta: quoted /> and another element's closing tag, a known nested host, a scan that stops keeps what it found", () => {
    const value = letters("xmldelta");
    for (const body of [`<password hint="a/>b">${value}</password>`, `<password hint="a>b </c>\n">\n${value}\n</password>`]) expect(redactText(body), body).not.toContain(value);
    const host = letters("fixturehost");
    const registry = createCredentialRegistry();
    registry.collectRequest({ headers: { authorization: `Bearer ${host}` } });
    const password = letters("hostpassword");
    for (const key of ["next", ""]) {
      const url = `https://h.example.test/${key}=https://demo:${password}@${host.slice(0, 4).toUpperCase()}${host.slice(4)}.example.test:443/cb`;
      const out = sanitizeRequestResult({ name: "n", method: "GET", url, status: "passed", duration: 1, assertions: [], request: { method: "GET", url, headers: {} } }, { registry });
      expect(out.url.toLowerCase(), key).not.toContain(host);
      expect(out.url, key).not.toContain(password);
      expect(out.url, key).toContain(":443/cb");
    }
    const dropped = fake("delta-dropped");
    const json = (body: string) => (target: ReturnType<typeof createCredentialRegistry>) => target.collectResponse({ body, headers: { "content-type": "application/json" } });
    for (const body of [`{"access_token":"${dropped}","access_token":"safe","value":{"x":1,"x":2}}`, `{"access_token":"${dropped}","access_token":"safe","name":"code","value":{"x":1,"x":2}}`]) {
      expect(captured(json(body), dropped), body).toEqual({ scrubbed: true, incomplete: true });
    }
  });

  it("PR round 3 delta 2: CDATA closing-tag text, a quoted empty element, a late credential past the wrapping budget, parser-spelled userinfo", () => {
    const value = letters("cdatadelta");
    expect(redactText(`<password hint="a>b"><![CDATA[x </password>\n${value}]]></password>`)).not.toContain(value);
    expect(redactText(`<password hint="a>b"/>\nordinary diagnostic line`)).toContain("ordinary diagnostic line");
    const late = fake("late-password");
    const body = `{"${"K".repeat(600)}":[${Array.from({ length: 30 }, () => '{"x":0,"x":1}').join(",")}],"password":"${late}","password":"x"}`;
    expect(captured((target) => target.collectResponse({ body, headers: { "content-type": "application/json" } }), late)).toEqual({ scrubbed: true, incomplete: true });
    const secret = ["test", "%2d", "foo:bar"].join("");
    const registry = createCredentialRegistry();
    const url = `https://h.example.test/a;next=https://u:${secret}@o.example.test/x`;
    const actual = new URL(`https://u:${secret}@o.example.test/`).password;
    const out = sanitizeRequestResult({ name: "n", method: "GET", url, status: "failed", duration: 1, assertions: [{ name: "a", passed: false, actual }], request: { method: "GET", url, headers: {} } }, { registry });
    expect(out.assertions[0]?.actual).toBe("[REDACTED]");
    expect(out.url).toBe("https://h.example.test/a;next=https://o.example.test/x");
  });

  it("PR round 3 delta: LogFn completion logs every request's final name and URL, passed and skipped too", async () => {
    const logs = logCollector();
    const failing = testScript(`test("fails", function() { expect(1).to.equal(2); });`);
    await runCollection(collection([request("1-ok", { method: "GET", url: "{{baseUrl}}/ok" }, failing), request("2-skipped", { method: "GET", url: "{{baseUrl}}/skipped" }), request("3-fine", { method: "GET", url: "{{baseUrl}}/fine" })]), {
      environment: "test",
      allowScripts: true,
      bail: true,
      httpClient: { send: async () => reply("ok") },
      reporter: { onRequestComplete: (result) => logs.reporter.onRequestComplete?.(result), onComplete: (done) => logs.reporter.onComplete?.(done as never) },
    });
    const logged = JSON.stringify(logs.records);
    for (const text of ["1-ok", "2-skipped", "3-fine", "https://api.example.test/ok", "/skipped"]) expect(logged, text).toContain(text);
  });

  it("covers every output for the round-2 forms: body echoes and assertion actuals", async () => {
    const encoded = letters("encodedoutput");
    const cookie = letters("openquoteoutput");
    const number = "765432e1";
    const httpClient: HttpClient = {
      async send(req) {
        if (req.url.includes("/login")) return reply(`{"otp":${number},"otp":"x"}`, { "content-type": "application/json", "set-cookie": `theme="${cookie}; Path=/` });
        return reply(`echo ${encoded} ${cookie} 7654320`);
      },
    };
    const echo = testScript(`test("echo", function() { expect(res.body).to.equal("x"); });`);
    const items = [
      request("1-login", { method: "GET", url: `{{baseUrl}}/login;next=https://u:${encoded}%40o.example.test/x` }),
      request("2-echo", { method: "GET", url: "{{baseUrl}}/echo" }, echo),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    for (const [where, text] of Object.entries(outputs)) for (const value of [encoded, cookie, "7654320"]) expect(text.includes(value), `${where} ${value}`).toBe(false);
    expect(report.results[1]?.assertions[0]).toMatchObject({ passed: false, actual: "echo [REDACTED] [REDACTED] [REDACTED]" });
  });
});

describe("PR round 4 families", () => {
  const letters = (label: string) => ["test", label, "letters"].join("").replace(/[^a-z]/g, "");
  const reply = (body: string, headers: Record<string, string> = {}): HttpClientResponse => ({ status: 200, headers, body, size: body.length, duration: 1 });
  const json = { "content-type": "application/json" };

  it("streams and starts with fixed labels only: a later value equal to an unresolved variable, a custom method or an item name stays out", async () => {
    const variable = letters("unresolvedvariable");
    const verb = ["TEST", "VERB", "XQ"].join("");
    const named = letters("itemnamevalue");
    const httpClient: HttpClient = { send: async (req) => (req.url.endsWith("/token") ? reply(JSON.stringify({ access_token: variable, refresh_token: verb, id_token: named }), json) : reply("ok")) };
    const items = [
      request(`1-${named}`, { method: verb, url: `{{baseUrl}}/x/{{${variable}}}` }),
      request("2-token", { method: "GET", url: "{{baseUrl}}/token" }),
    ];
    const early: unknown[] = [];
    const logs = logCollector();
    const consoleText: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
    const report = await runCollection(collection(items), {
      environment: "test",
      httpClient,
      reporter: {
        onRequestStart: (item) => (early.push(item), logs.reporter.onRequestStart?.(item as never), consoleReporter.onRequestStart?.(item)),
        onRequestComplete: (result) => (early.push(result), logs.reporter.onRequestComplete?.(result), consoleReporter.onRequestComplete?.(result)),
      },
    });
    const outputs = { streamed: JSON.stringify(early), logfn: JSON.stringify(logs.records), console: consoleText.join(""), json: JSON.stringify(report) };
    for (const [where, text] of Object.entries(outputs)) for (const value of [variable, verb, named]) expect(text.includes(value), `${where} ${value}`).toBe(false);
    expect(early[1]).toMatchObject({ method: "CUSTOM", status: "passed", request: { method: "CUSTOM" } });
    expect((early[1] as { warnings?: unknown }).warnings).toBeUndefined();
    expect(report.results[0]?.warnings?.[0]).toContain("[REDACTED]");
  });

  it("aborts the redirect chain when the runner's timeout passes: no later hop is reported or sent", async () => {
    const late = letters("latehopvalue");
    const signals: AbortSignal[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      signals.push(init!.signal!);
      if (String(url).endsWith("/start")) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new Response(null, { status: 302, headers: { location: "/next" } });
      }
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(null, { status: 302, headers: { location: `/cb?access_token=${late}` } })), 200);
        init!.signal!.addEventListener("abort", () => (clearTimeout(timer), reject(new Error("aborted"))));
      });
    }) as typeof fetch;
    const received: string[] = [];
    const client = createFetchHttpClient({ fetchImpl });
    const httpClient: HttpClient = { send: (req) => client.send({ ...req, onReceived: (hop) => (received.push(hop.url), req.onReceived?.(hop)) }) };
    const report = await runCollection(collection([request("1-slow", { method: "GET", url: "{{baseUrl}}/start" })]), { environment: "test", httpClient, timeout: 40 });
    expect(report.results[0]).toMatchObject({ status: "error" });
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(received).toHaveLength(1);
    expect(signals).toHaveLength(2);
  });

  it("prints one console result row per request", async () => {
    const consoleText: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
    await runCollection(collection([request("1-a", { method: "GET", url: "{{baseUrl}}/a" }), request("2-b", { method: "GET", url: "{{baseUrl}}/b" })]), {
      environment: "test",
      httpClient: { send: async () => reply("ok") },
      reporter: { onRequestStart: (item) => consoleReporter.onRequestStart?.(item), onRequestComplete: (result) => consoleReporter.onRequestComplete?.(result), onComplete: (done) => consoleReporter.onComplete?.(done) },
    });
    const rows = consoleText.join("").split("\n").filter((line) => line.includes("PASS"));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.trim().split(/\s+/).slice(-2, -1)[0])).toEqual(["1-a", "2-b"]);
  });

  it("registers a credential that only resembles a marker, a configured count-named header and a quoted member after another kind's quote", () => {
    const marked = `${letters("fixture")}[REDACTED${letters("tail")}`;
    const registry = createCredentialRegistry(["X-Credential-Count", "x-proof"]);
    registry.add(marked);
    const once = registry.scrub(`echo ${marked}`);
    expect(once).toBe("echo [REDACTED]");
    expect(registry.scrub(once)).toBe(once);
    const count = String(483_271);
    const proof = ["a", "!^&*", "b"].join("");
    registry.collectResponse({ headers: { "x-credential-count": count, "x-proof": `note='has"quote' proof="${proof}"` } });
    expect(registry.scrub(`echo ${count} ${proof}`)).toBe("echo [REDACTED] [REDACTED]");
    const out = sanitizeRequestResult({ name: "n", method: "GET", url: "https://h.example.test/", status: "failed", duration: 1, assertions: [{ name: "a", passed: false, actual: marked, expected: count }], request: { method: "GET", url: "https://h.example.test/", headers: {} } }, { registry });
    expect(out.assertions[0]).toMatchObject({ actual: "[REDACTED]", expected: "[REDACTED]" });
  });

  it("walks a shared object again under a stronger owner, and fails closed on a dropped member inside an array pair", () => {
    const shared = { value: `${fake("shared-leaf")}9Q` };
    const registry = createCredentialRegistry();
    registry.collectRequest({ body: { code: shared, client_secret: shared } });
    expect(registry.scrub(`echo ${shared.value}`)).toBe("echo [REDACTED]");
    const dropped = `${fake("array-pair")}9Q`;
    const target = createCredentialRegistry();
    let incomplete = false;
    try {
      target.collectResponse({ body: `["access_token",{"a":"${dropped}","a":"x"}]`, headers: json });
    } catch {
      incomplete = true;
    }
    expect(incomplete || target.scrub(dropped) !== dropped).toBe(true);
  });

  it("masks a credential element through its own closing tag, nested elements counted, and fails closed with no close", () => {
    const value = letters("plainvalue");
    for (const body of [`<password>first\n${value}\n</password>`, `<password hint="a>b">first\n<password>inner</password>\n${value}\n</password>`, `<password hint="a>b">${"x\n".repeat(150)}${value}\n</password>`, `<password>first\n${value}`]) {
      expect(redactText(body), body).not.toContain(value);
      expect(redactText(redactText(body)), body).toBe(redactText(body));
    }
    expect(redactText(`<password>${value}</password> after-the-element`)).toBe("<password>[REDACTED]</password> after-the-element");
  });

  it("keeps a script-assigned headers object's identity across the request's scripts", async () => {
    const req = { method: "GET", url: "https://h.example.test/a", headers: {} as Record<string, string> };
    const onAssign = () => undefined;
    expect(await executePreRequestScript({ code: `req.headers = Object.freeze({ "x-a": "1" });`, env: {}, req, onAssign } as never)).toEqual({});
    const assigned = req.headers;
    // A later script on the same request gets the object it assigned, not an observing view of it.
    expect(await executePreRequestScript({ code: `req.seen = req.headers;`, env: {}, req, onAssign } as never)).toEqual({});
    expect((req as unknown as { seen: unknown }).seen).toBe(assigned);
  });

  it("scrubs a nested host in any case on the final pass, after a later response registers it, in every output", async () => {
    const host = letters("nestedcasehost");
    const password = letters("nestedcasepassword");
    const mixed = `${host.slice(0, 6).toUpperCase()}${host.slice(6)}`;
    const httpClient: HttpClient = { send: async (req) => (req.url.endsWith("/token") ? reply(JSON.stringify({ access_token: host }), json) : reply("ok")) };
    const failing = testScript(`test("fails", function() { expect(1).to.equal(2); });`);
    const items = [
      request("1-nested", { method: "GET", url: `{{baseUrl}}/a;next=https://u:${password}@${mixed}.example.test:443/cb` }, failing),
      request("2-token", { method: "GET", url: "{{baseUrl}}/token" }),
    ];
    const { report, outputs } = await runAndReportAll(items, { environment: "test", allowScripts: true, httpClient });
    for (const [where, text] of Object.entries(outputs)) for (const value of [host, password]) expect(text.toLowerCase().includes(value), `${where} ${value}`).toBe(false);
    expect(report.results[0]?.url).toContain(":443/cb");
  });

  it("PR round 4 delta: any slash run before a kept nested host, a quoted /> in a nested element, a configured count member, an array pair slot", () => {
    const host = letters("deltanestedhost");
    const mixed = `${host.slice(0, 5).toUpperCase()}${host.slice(5)}`;
    for (const slashes of ["/", "///", "////"]) {
      const url = `https://h.example.test/a;next=https:${slashes}${mixed}.example.test:443/cb`;
      const result = { name: "n", method: "GET", url, status: "passed" as const, duration: 1, assertions: [], request: { method: "GET", url, headers: {} } };
      const first = sanitizeRequestResult(result, { registry: createCredentialRegistry() });
      const registry = createCredentialRegistry();
      registry.collectResponse({ headers: { authorization: `Bearer ${host}` } });
      const final = sanitizeRequestResult(first, { registry, resanitize: true });
      expect(final.url.toLowerCase(), slashes).not.toContain(host);
      expect(final.url, slashes).toContain(":443/cb");
    }
    const outer = letters("outerelement");
    expect(redactText(`<password><password hint="a/>b">inner</password>${outer}</password> tail`)).not.toContain(outer);
    const count = String(483_271);
    const configured = createCredentialRegistry(["x-credential-count"]);
    configured.collectResponse({ body: `{"x-credential-count":"${count}"}`, headers: json });
    expect(configured.scrub(`echo ${count}`)).toBe("echo [REDACTED]");
    expect(redactBody(`{"x-credential-count":"${count}"}`, { contentType: "application/json", redactHeaders: ["x-credential-count"] })).not.toContain(count);
    const plain = createCredentialRegistry();
    expect(() => plain.collectResponse({ body: `[{"label":"previous","label":"current"}]`, headers: json })).not.toThrow();
  });

  it("PR round 4 delta: a response that arrives after the deadline reports no hop and stores no cookie", async () => {
    const fetchImpl = (async (url: string | URL) => {
      if (String(url).endsWith("/start")) return new Response(null, { status: 302, headers: { location: "/next" } });
      await new Promise((resolve) => setTimeout(resolve, 80));
      return new Response(null, { status: 302, headers: { location: "/again", "set-cookie": "late=test-late-cookie-value; Path=/" } });
    }) as typeof fetch;
    const received: string[] = [];
    const client = createFetchHttpClient({ fetchImpl });
    const httpClient: HttpClient = { send: (req) => client.send({ ...req, onReceived: (hop) => (received.push(hop.url), req.onReceived?.(hop)) }) };
    const report = await runCollection(collection([request("1-slow", { method: "GET", url: "{{baseUrl}}/start" })]), { environment: "test", httpClient, timeout: 30 });
    expect(report.results[0]).toMatchObject({ status: "error" });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(received).toHaveLength(1);
    expect(client.cookieJar.getCookieHeader("https://api.example.test/again")).toBeFalsy();
  });

  it("PR round 4 delta 2: a canonicalized nested host, exact element names, two-element pair slots, a released late body and direct console rows", async () => {
    const host = letters("widehost");
    const wide = [..."TEST"].map((letter) => String.fromCharCode(letter.charCodeAt(0) + 0xfee0)).join("");
    const url = `https://h.example.test/a;next=https://${encodeURIComponent(wide)}${host.slice(4)}.example.test/cb`;
    const result = { name: "n", method: "GET", url, status: "passed" as const, duration: 1, assertions: [], request: { method: "GET", url, headers: {} } };
    const first = sanitizeRequestResult(result, { registry: createCredentialRegistry() });
    const registry = createCredentialRegistry();
    registry.collectResponse({ headers: { authorization: `Bearer ${host}` } });
    const final = sanitizeRequestResult(first, { registry, resanitize: true });
    for (const field of [final.url, final.request.url]) expect(decodeURIComponent(field).normalize("NFKC").toLowerCase()).not.toContain(host);
    const secret = letters("elementclose");
    for (const close of ["</ns:password>", "</Password>"]) expect(redactText(`<password>start${close}${secret}</password> tail`), close).not.toContain(secret);
    const longName = "x".repeat(300);
    const dropped = `${fake("long-name-slot")}9Q`;
    const configured = createCredentialRegistry([longName]);
    let incomplete = false;
    try {
      configured.collectResponse({ body: `["${longName}",{"a":"${dropped}","a":"y"}]`, headers: json });
    } catch {
      incomplete = true;
    }
    expect(incomplete || configured.scrub(dropped) !== dropped).toBe(true);
    expect(() => createCredentialRegistry().collectResponse({ body: `["access_token",{"label":"previous","label":"current"},"ordinary"]`, headers: json })).not.toThrow();
    let cancelled = false;
    const fetchImpl = (async (target: string | URL) => {
      if (String(target).endsWith("/start")) return new Response(null, { status: 302, headers: { location: "/next" } });
      await new Promise((resolve) => setTimeout(resolve, 60));
      return new Response(new ReadableStream({ pull: (controller) => controller.enqueue(new TextEncoder().encode("x")), cancel: () => void (cancelled = true) }), { status: 200 });
    }) as typeof fetch;
    await runCollection(collection([request("1-slow", { method: "GET", url: "{{baseUrl}}/start" })]), { environment: "test", httpClient: createFetchHttpClient({ fetchImpl }), timeout: 20 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(cancelled).toBe(true);
    const consoleText: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
    const echoed = fake("direct-console");
    consoleReporter.onRequestComplete?.({ name: "direct-row", path: "p", method: "GET", url: "https://h.example.test/", status: "failed", duration: 1, assertions: [{ name: "status", passed: false, expected: 200, actual: 500 }], request: { method: "GET", url: "https://h.example.test/", headers: { authorization: `Bearer ${echoed}` } } });
    consoleReporter.onComplete?.({ collectionName: "c", environment: "test", startedAt: "", finishedAt: "", results: [{ name: "direct-row", status: "failed" }], summary: { total: 1, passed: 0, failed: 1, errors: 0, skipped: 0, duration: 1 } } as never);
    const printed = consoleText.join("");
    expect(printed.match(/direct-row/g)).toHaveLength(1);
    expect(printed).toContain("expected: 200, actual: 500");
    expect(printed).not.toContain(echoed);
  });

  it("PR round 4 delta 3: an unset script method, a reused console reporter, an outer pair slot and an attributed closing tag", async () => {
    const unset = request("1-unset", { method: "GET", url: "{{baseUrl}}/a" }, { runtime: { scripts: [{ type: "pre-request", code: `req.method = undefined;` }] } } as never);
    const streamed: unknown[] = [];
    await expect(runCollection(collection([unset]), { environment: "test", allowScripts: true, httpClient: { send: async () => reply("ok") }, reporter: { onRequestComplete: (result) => void streamed.push(result) } })).resolves.toBeDefined();
    expect(streamed[0]).toMatchObject({ method: "CUSTOM" });
    const consoleText: string[] = [];
    const consoleReporter = createConsoleReporter({ write: (text) => consoleText.push(text), color: false });
    consoleReporter.onRequestComplete?.({ name: "direct-first", path: "p", method: "GET", url: "https://h.example.test/", status: "passed", duration: 1, assertions: [], request: { method: "GET", url: "https://h.example.test/", headers: {} } });
    await runCollection(collection([request("2-run-row", { method: "GET", url: "{{baseUrl}}/b" })]), {
      environment: "test",
      httpClient: { send: async () => reply("ok") },
      reporter: { onStart: (c, o) => consoleReporter.onStart?.(c, o), onRequestComplete: (result) => consoleReporter.onRequestComplete?.(result), onComplete: (done) => consoleReporter.onComplete?.(done) },
    });
    expect(consoleText.join("").match(/2-run-row/g)).toHaveLength(1);
    const dropped = `${fake("outer-slot")}9Q`;
    let incomplete = false;
    const registry = createCredentialRegistry();
    try {
      registry.collectResponse({ body: `["access_token",["refresh_token",{"a":"${dropped}","a":"y"},"z"]]`, headers: json });
    } catch {
      incomplete = true;
    }
    expect(incomplete || registry.scrub(dropped) !== dropped).toBe(true);
    const secret = letters("attributedclose");
    expect(redactText(`<password hint="a>b">x</password junk="1">${secret}</password> tail`)).not.toContain(secret);
  });
});
