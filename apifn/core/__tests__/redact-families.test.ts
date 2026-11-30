/**
 * Families inherited from API-41 (PR #507 at 3f9b376) and fixed in this slice: an XML element's span read by one
 * tokenizer, shared JSON objects walked under the capture gate's own policy, and the nested-host comparison only for a
 * host the URL parser reads. Fake values are assembled at runtime, so no committed literal has a detector's shape.
 */
import { describe, expect, it } from "vitest";
import { REDACTED, createCredentialRegistry, redactText, redactUrl, sanitizeRequestResult, sanitizeRunReport } from "../src/index.js";

const fake = (...parts: string[]) => ["test", ...parts, "value"].join("-");

describe("XML credential elements (api41-xml-start-tag-quoted-attribute)", () => {
  const V = fake("xml");

  it.each([
    ["a self-closing own tag", `<root><password>${V}<password/>${V}</password><note>kept diagnostics</note></root>`],
    ["a self-closing own tag with a space", `<root><password>${V}<password />${V}</password><note>kept diagnostics</note></root>`],
    ["a close-like sequence in a quoted attribute", `<root><password>${V}<x hint="</password>">${V}</x></password><note>kept diagnostics</note></root>`],
    ["a close-like sequence in a comment", `<root><password>${V}<!-- </password> -->${V}</password><note>kept diagnostics</note></root>`],
    ["a close-like sequence in CDATA", `<root><password>${V}<![CDATA[</password>]]>${V}</password><note>kept diagnostics</note></root>`],
  ])("masks through the element's own close past %s and keeps the text after it", (_label, text) => {
    const out = redactText(text);
    expect(out).not.toContain(V);
    expect(out).toContain("<note>kept diagnostics</note></root>");
  });

  it.each([
    ["an unterminated quoted attribute", `<password>${V}<x hint="</password> ${V} tail`],
    ["an attributed own close", `<password>${V}</password a="1">${V}</password> tail`],
    ["an open comment", `<password>${V}<!-- </password> ${V} tail`],
  ])("fails closed on %s: the rest of the text is masked", (_label, text) => {
    const out = redactText(text);
    expect(out).not.toContain(V);
    expect(out).not.toContain("tail");
  });
});

describe("shared JSON objects (structured-json-credential-capture)", () => {
  const V = fake("json", "alias", "0001");

  it.each([[["app#code", "code"]], [["code", "app#code"]]])("captures a leaf a configured name aliases with an unconfigured code, members %j", (order) => {
    const shared = { inner: V };
    const out = sanitizeRequestResult(
      {
        name: "aliased",
        path: "aliased.yml",
        status: "failed",
        duration: 1,
        request: { method: "POST", url: "https://h.example.test/x", headers: { "content-type": "application/json" }, body: Object.fromEntries(order.map((key) => [key, shared])) },
        response: { status: 200, headers: {}, body: `echo ${V}` },
        assertions: [{ name: "echo", passed: false, actual: V, expected: "x", error: `expected x, got ${V}` }],
      },
      { redactHeaders: ["code"] },
    );
    expect(JSON.stringify(out)).not.toContain(V);
    expect(out.response.body).toBe(`echo ${REDACTED}`);
  });
});

describe("nested URL hosts in a path (structured-url-credential-provenance)", () => {
  const segment = fake("path", "seg");
  const host = `${fake("host")}.example`;
  const registry = createCredentialRegistry();
  registry.add(segment);
  registry.add(host);
  const SEGMENT = segment.toUpperCase();
  const HOST = host.toUpperCase();

  it.each([
    [`https://h.example.test/files/x:/${SEGMENT}/v`, undefined],
    [`https://h.example.test/files/next=x:/${SEGMENT}/v`, undefined],
    [`../x:/${SEGMENT}/v?a=1`, "https://h.example.test/a/b/c"],
  ])("keeps a case-sensitive segment no parser reads as a host: %s", (ref, base) => {
    // A relative Location stays as written, so it keeps pointing at the same target.
    expect(redactUrl(ref, { registry, base })).toBe(ref);
  });

  it.each([
    [`https://h.example.test/a;next=https://${HOST}/x`, `https://h.example.test/a;next=https://${REDACTED}/x`],
    [`https://h.example.test/a;next=https:/${HOST}:8443/x`, `https://h.example.test/a;next=https:/${REDACTED}:8443/x`],
    [`https://h.example.test/a/next=https:///${HOST}/x`, `https://h.example.test/a/next=https:///${REDACTED}/x`],
    [`https://h.example.test/a/next=HTTPS://${HOST.replace("T", "%54")}/x`, `https://h.example.test/a/next=HTTPS://${REDACTED}/x`],
  ])("masks a known host the parser reads from a nested URL, without case: %s", (ref, expected) => {
    expect(redactUrl(ref, { registry })).toBe(expected);
  });
});

describe("XML credential elements: the own start tag and instructions (api41-xml-start-tag-quoted-attribute)", () => {
  const V = fake("xml", "own");

  it.each([
    ["a quoted > and close-like text in the own start tag", `<password hint="a> </password> b">${V}</password> safe text`],
    ["a close-like sequence in a processing instruction", `<password>${V}<?pi </password> ?>${V}</password> safe text`],
  ])("masks through the real close past %s and keeps the text after it", (_label, text) => {
    const out = redactText(text);
    expect(out).not.toContain(V);
    expect(out.endsWith("</password> safe text")).toBe(true);
    expect(redactText(out)).toBe(out);
  });

  it.each([
    ["an open quote in the own start tag", `<password hint="a> </password> ${V}</password> tail`],
    ["an open processing instruction", `<password>${V}<?pi </password> ${V} tail`],
    ["a declaration in the content", `<password>${V}<!x </password> >${V}</password> tail`],
  ])("fails closed on %s: the rest of the text is masked", (_label, text) => {
    const out = redactText(text);
    expect(out).not.toContain(V);
    expect(out).not.toContain("tail");
  });
});

describe("structured JSON capture: written numbers and masked containers (structured-json-credential-capture)", () => {
  // A number with an exponent: JSON.parse reads it as 1234560, but an echo carries it as written.
  const written = ["123456", "e1"].join("");

  it.each([
    ["a name/value object", `{"name":"access_token","value":${written}}`],
    ["a [name, value] pair", `["access_token",${written}]`],
    ["a credential member", `{"access_token":${written}}`],
  ])("records the written spelling of a masked number in %s", (_label, body) => {
    const registry = createCredentialRegistry();
    registry.collectResponse({ body });
    expect(registry.scrub(`got ${written} and 1234560`)).toBe(`got ${REDACTED} and ${REDACTED}`);
  });

  it("records a punctuated leaf of a masked credential container, not its plain words", () => {
    const leaf = ["test", "auth", "value"].join("!");
    const registry = createCredentialRegistry();
    registry.collectResponse({ body: JSON.stringify({ access_token: { value: leaf, type: "bearer", note: "description" } }) });
    expect(registry.scrub(`echo ${leaf}`)).toBe(`echo ${REDACTED}`);
    expect(registry.scrub("a bearer description")).toBe("a bearer description");
  });

  it("classifies a long inherited credential name once (collection work linear in the body)", () => {
    const body = (n: number) => JSON.stringify({ [`${"x".repeat(n)}_access_token`]: Array.from({ length: n }, () => "abcd1234") });
    const time = (n: number) => {
      const text = body(n);
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now();
        createCredentialRegistry().collectResponse({ body: text });
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    time(500);
    // Eight times the input: quadratic work gives about 64, linear about 8.
    expect(time(8000) / time(1000)).toBeLessThan(24);
  });
});

describe("registered host labels (structured-url-credential-provenance)", () => {
  const label = ["test", "crédential", "value"].join("-");
  const registry = createCredentialRegistry();
  registry.add(label);

  it.each([
    `https://${label}.example.test/x`,
    `https://${label}.example.test/x?access_token=abcd1234`,
    `https://${label.toUpperCase()}.example.test/x?access_token=abcd1234`,
    `https://${encodeURIComponent(label)}.example.test/x?access_token=abcd1234`,
  ])("never emits the label or its Punycode form: %s", (ref) => {
    const out = redactUrl(ref, { registry });
    expect(out).not.toMatch(/cr.?dential|xn--/i);
    expect(out).toContain("/x");
  });
});

describe("bodies cut before the boundary (report-redaction-upstream-truncation)", () => {
  const V = fake("redaction");

  it("drops the end of a body the runner clipped when it begins a known value, on every pass", () => {
    const registry = createCredentialRegistry();
    registry.add(V);
    const result = { name: "clipped", status: "passed", duration: 1, response: { status: 200, headers: {}, body: `ok ${V.slice(0, 7)}`, size: 23 } };
    const once = sanitizeRequestResult(result, { registry, bodyLimit: 10 });
    expect(once.response.body).toBe("ok ");
    expect(sanitizeRequestResult(once, { registry, bodyLimit: 10 }).response.body).toBe("ok ");
  });

  it("keeps a body whose size says it is whole", () => {
    const registry = createCredentialRegistry();
    registry.add(V);
    const body = `ok ${V.slice(0, 7)}`;
    const out = sanitizeRequestResult({ name: "whole", status: "passed", duration: 1, response: { status: 200, headers: {}, body, size: body.length } }, { registry, bodyLimit: 10 });
    expect(out.response.body).toBe(body);
  });
});

describe("free-text base parity (free-text-base-keyword-extent)", () => {
  const V = fake("redaction");

  it.each([
    [`label token=${V}&page=2`, `label token=${REDACTED}&page=2`],
    [`token=${V} healthy`, `token=${REDACTED} healthy`],
    [`x;token=${V}/rest== tail`, `x;token=${REDACTED} tail`],
    [`token=${REDACTED}/${V}#top`, `token=${REDACTED}`],
    // In a URL token too: the base masked a # and what follows it (round 8 and 19 vectors of API-41).
    [`see https://h.example.test/cb?access_token=${V}#top now`, `see https://h.example.test/cb?access_token=${REDACTED} now`],
  ])("masks a base keyword value as far as the base did: %s", (text, expected) => {
    expect(redactText(text)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it("keeps the fail-closed extent for an auth scheme before its credential", () => {
    expect(redactText(`authorization=Bearer ${V} rest`)).not.toContain(V);
  });
});

describe("registry work under interleaved add and scrub (registry-interleaved-rebuild-work)", () => {
  it("does not rebuild every value on each add", () => {
    const time = (n: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const registry = createCredentialRegistry();
        const started = performance.now();
        for (let i = 0; i < n; i += 1) {
          registry.add(fake("interleaved", String(i).padStart(6, "0")));
          registry.scrub("a short report line");
        }
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    time(500);
    // Eight times the adds: a rebuild per add is quadratic (about 64); the log-structured levels stay near 10.
    expect(time(8000) / time(1000)).toBeLessThan(24);
  });
});

describe("local review round 2: capture before emit", () => {
  const V = fake("round", "two", "0002");
  const echoed = (result: unknown): string => JSON.stringify(sanitizeRequestResult(result as never));
  const get = (url: string) => ({ name: "r", status: "error", url, error: `failed ${V}`, request: { method: "GET", url, headers: {} } });

  it.each([
    ["a keyed path segment holding an encoded URL", `https://api.example.test/cb/next=${encodeURIComponent(`https://idp.example.test/x?access_token=${V}`)}`, "/cb/next=https%3A%2F%2Fidp.example.test%2Fx%3Faccess_token%3D"],
    ["a matrix value whose URL spans path segments", `https://api.example.test/cb;next=https:/idp.example.test/x%3Faccess_token%3D${V}/more`, "/cb;next="],
  ])("reads %s as a nested URL and masks its echo (structured-url-credential-provenance)", (_label, url, kept) => {
    const out = echoed(get(url));
    expect(out).not.toContain(V);
    expect(out).toContain(kept);
  });

  it("keeps a keyed path segment holding a URL with nothing to mask", () => {
    const url = `https://api.example.test/cb/next=${encodeURIComponent("https://idp.example.test/x/y")}/z`;
    expect((sanitizeRequestResult(get(url) as never) as { request: { url: string } }).request.url).toBe(url);
  });

  it("never registers URL syntax while collecting diagnostics (the URL is collected structurally)", () => {
    const url = `https://h.example.test/token=https://u:${V}@o.example.test/cb`;
    const out = sanitizeRequestResult({ name: "n", status: "failed", url, response: { status: 200, headers: {}, body: `echo ${V}` }, assertions: [{ name: "echo", passed: false, actual: V }] } as never) as { url: string };
    expect(out.url).toBe(`https://h.example.test/token=${REDACTED}`);
  });

  it("captures a code when any grant_type member makes the body an exchange (structured-json-credential-capture)", () => {
    const body = `{"grant_type":"authorization_code","code":"${V}","grant_type":"client_credentials"}`;
    const result = { name: "r", status: "error", error: `bad ${V}`, request: { method: "POST", url: "https://idp.example.test/token", headers: { "content-type": "application/json" }, body }, response: { status: 400, headers: {}, body: `invalid code ${V}` } };
    expect(echoed(result)).not.toContain(V);
  });

  it("captures a number leaf inside a masked credential container", () => {
    const n = 99887766;
    const body = JSON.stringify({ client_secret: [fake("x!y"), n] });
    const result = { name: "r", status: "error", error: `got ${n}`, request: { method: "POST", url: "https://h.example.test/", headers: { "content-type": "application/json" }, body } };
    expect(echoed(result)).not.toContain(String(n));
  });

  it("collects assertion values before emitting any field (report-diagnostic-credential-capture)", () => {
    const out = sanitizeRequestResult({ name: "r", status: "failed", error: `mismatch ${V}`, request: { method: "GET", url: "https://h.example.test/", headers: {} }, assertions: [{ passed: false, expected: { name: "access_token", value: V }, actual: V }] } as never) as Record<string, any>;
    expect(JSON.stringify(out)).not.toContain(V);
    expect(out.assertions[0].expected).toEqual({ name: "access_token", value: REDACTED });
  });

  it("reads the readable pairs after a malformed one (header-map-incomplete-sibling-capture)", () => {
    const report = sanitizeRunReport({ results: [
      { name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} }, response: { status: 200, headers: [[], ["authorization", `Bearer ${V}`]], body: "" } },
      { name: "b", status: "error", error: `echo ${V}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } },
    ] } as never);
    expect(JSON.stringify(report)).not.toContain(V);
  });

  it("drops a clipped body's dangling credential prefix with no byte limit (report-redaction-upstream-truncation)", () => {
    const result = { name: "r", status: "passed", request: { method: "GET", url: `https://h.example.test/?access_token=${V}`, headers: {} }, response: { status: 200, headers: {}, body: `ok ${V.slice(0, 9)}`, size: 40 } };
    for (const bodyLimit of [Number.POSITIVE_INFINITY, 1024]) {
      expect((sanitizeRequestResult(result as never, { bodyLimit }) as Record<string, any>).response.body).toBe("ok ");
    }
  });

  it("resolves fragment-only hops without a URL in linear work (redirect-resolution-repeated-base-work)", () => {
    const time = (n: number) => {
      const redirects = Array.from({ length: n }, () => ({ status: 302, location: "#f" }));
      const started = performance.now();
      sanitizeRequestResult({ name: "r", status: "passed", request: { method: "GET", url: `https://h.example.test/${"a".repeat(n * 5)}`, headers: {} }, response: { status: 200, headers: {}, body: "", redirects } } as never);
      return performance.now() - started;
    };
    time(1000);
    // Eight times the hops on an eight times longer URL: re-parsing the carried URL per hop is about 64 times slower.
    expect(time(16000) / Math.max(time(2000), 1)).toBeLessThan(24);
  });
});
