/**
 * Families inherited from API-41 (PR #507 at 3f9b376) and fixed in this slice: an XML element's span read by one
 * tokenizer, shared JSON objects walked under the capture gate's own policy, and the nested-host comparison only for a
 * host the URL parser reads. Fake values are assembled at runtime, so no committed literal has a detector's shape.
 */
import { describe, expect, it } from "vitest";
import { REDACTED, createCredentialRegistry, logfnReporter, redactHeaders, redactText, redactUrl, sanitizeRequestResult, sanitizeRunReport } from "../src/index.js";
import type { LogFnClient } from "../src/types.js";

type CredentialRegistry = ReturnType<typeof createCredentialRegistry>;
/** A report sanitized with its own registry, kept on the output (not enumerable) so capture is checked where the output withholds. */
const withRegistry = (run: (registry: CredentialRegistry) => object): object => {
  const registry = createCredentialRegistry();
  return Object.defineProperty(run(registry), "registry", { value: registry });
};
/** A result-level loss withholds its siblings too (round 7: loss withholds its level and above), and the value it held is still captured. */
const capturedWithheld = (out: { results: Array<Record<string, any>> }, value: string): void => {
  expect(out.results[1].error).toMatch(/withheld/);
  expect((out as unknown as { registry: CredentialRegistry }).registry.scrub(`echo ${value}`)).toBe(`echo ${REDACTED}`);
};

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

/**
 * Local review round 3: one invariant per capture family. Whatever any emitted field masks is registered before any field is
 * emitted, so a sibling result echoing the value shows a marker. Each table runs every form through every position.
 */
describe("local review round 3: capture invariants", () => {
  const V = fake("round", "three", "0003");
  const sibling = { name: "b", status: "error", error: `echo ${V}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } };
  const report = (result: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    withRegistry((registry) => sanitizeRunReport({ ...extra, results: [result, sibling] } as never, { registry })) as unknown as { results: Array<Record<string, any>> };
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as Record<string, string> } });
  const nestedUrl = `https://safe.example.test/x?access_token=${V}`;
  const spanning = `https:/safe.example.test/x%3Faccess_token%3D${V}`;

  describe("structured-url-credential-provenance: one nested-URL reading for keyed heads and matrix values", () => {
    const forms: Array<[string, string]> = [
      ["keyed head, encoded", `/cb/next=${encodeURIComponent(nestedUrl)}`],
      ["keyed head, spanning segments", `/cb/next=${spanning}`],
      ["keyed head, spanning with a later segment", `/cb/next=${spanning}/more`],
      ["matrix value, encoded", `/cb;next=${encodeURIComponent(nestedUrl)}`],
      ["matrix value, spanning segments", `/cb;next=${spanning}`],
      ["matrix value, spanning after //", `/cb;next=https://safe.example.test/x%3Faccess_token%3D${V}`],
    ];
    const positions: Array<[string, (url: string) => Record<string, unknown>, (out: Record<string, any>) => unknown]> = [
      ["request.url", (url) => ({ ...base(), request: { method: "GET", url, headers: {} } }), (out) => out.request.url],
      ["result url", (url) => ({ ...base(), url }), (out) => out.url],
      ["redirect hop url", (url) => ({ ...base(), response: { status: 200, headers: {}, body: "", redirects: [{ status: 302, url, location: "/next" }] } }), (out) => out.response.redirects[0].url],
      ["response Location", (url) => ({ ...base(), response: { status: 302, headers: { location: url }, body: "" } }), (out) => out.response.headers.location],
    ];
    const cases = forms.flatMap(([form, path]) => positions.map(([position, build, shown]) => [form, position, path, build, shown] as const));

    it.each(cases)("%s in %s: masked, captured for the sibling, safe parts kept", (_form, _position, path, build, shown) => {
      const out = report(build(`https://api.example.test${path}`));
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
      expect(String(shown(out.results[0]))).toContain("safe.example.test");
    });

    it.each(positions)("keeps a spanning URL with nothing to mask as written in %s", (_position, build, shown) => {
      const url = "https://api.example.test/cb/next=https:/safe.example.test/x/y";
      expect(shown(report(build(url)).results[0])).toBe(url);
    });

    it("keeps a non-special scheme's path with an @ as written, and cuts a spanning userinfo URL whole", () => {
      expect(redactUrl("https://h.example.test/a;next=custom:/users@example.test/profile")).toBe("https://h.example.test/a;next=custom:/users@example.test/profile");
      for (const url of [`https://h.example.test/a;next=//u:${V}@o.example.test/x`, `https://h.example.test/a;next=https://u%2F${V}%40o.example.test/x`]) {
        expect(redactUrl(url)).toBe(`https://h.example.test/a;next=${REDACTED}`);
      }
      // The password of a userinfo the parser reads is captured, and the source is complete.
      const registry = createCredentialRegistry();
      registry.collectRequest({ url: `https://h.example.test/a;next=//u:${V}@o.example.test/x` });
      expect(registry.scrub(`echo ${V}`)).toBe(`echo ${REDACTED}`);
    });

    it.each([["a;x=https:"], ["next=https%3A"]])("reads a run of %s segments in linear work (path-nested-url-reading-cost)", (segment) => {
      const time = (n: number) => {
        const url = `https://api.example.test/${Array.from({ length: n }, () => segment).join("/")}`;
        let best = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 3; run += 1) {
          const started = performance.now();
          sanitizeRequestResult({ name: "r", status: "error", url, error: `failed ${url}`, request: { method: "GET", url, headers: {} } } as never);
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      time(100);
      // Eight times the input: linear work gives about 8.
      expect(time(2000) / time(250)).toBeLessThan(24);
    }, 30_000);
  });

  describe("structured-json-credential-capture: a code exchange in every pair form the walker reads", () => {
    const grant = "authorization_code";
    const bodies: Array<[string, string]> = [
      ["object members", `{"grant_type":"${grant}","code":"${V}"}`],
      ["[name, value] pairs at the root", `[["grant_type","${grant}"],["code","${V}"]]`],
      ["{name, value} objects at the root", `[{"name":"grant_type","value":"${grant}"},{"name":"code","value":"${V}"}]`],
      ["members nested in an object", `{"params":{"grant_type":"${grant}","code":"${V}"}}`],
      ["a grant_type the parser drops", `{"grant_type":"${grant}","code":"${V}","grant_type":"client_credentials"}`],
    ];
    const asText = bodies.map(([label, body]) => [`${label}, as text`, body] as const);
    const asObject = bodies.slice(0, 4).map(([label, body]) => [`${label}, as a parsed object`, JSON.parse(body) as unknown] as const);

    it.each([...asText, ...asObject])("%s: the code is captured and masked wherever it is echoed", (_label, body) => {
      const request = { method: "POST", url: "https://idp.example.test/token", headers: { "content-type": "application/json" }, body };
      const out = report({ ...base(), request });
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    it.each([
      ["a number", () => Number("9988" + "7766")],
      ["a bigint", () => BigInt("9988" + "7766")],
    ])("captures %s leaf inside a masked container in every diagnostic position", (_label, make) => {
      const leaf = make();
      const digits = String(leaf);
      for (const place of ["expected", "actual"] as const) {
        const out = sanitizeRunReport({ results: [{ ...base(), status: "failed", assertions: [{ passed: false, [place]: { client_secret: [leaf] } }] }, { ...sibling, error: `echo ${digits}` }] } as never) as unknown as { results: Array<Record<string, any>> };
        expect(out.results[1].error).toBe(`echo ${REDACTED}`);
      }
    });
  });

  describe("report-diagnostic-credential-capture: every member at any depth of the result and the report", () => {
    const forms: Array<[string, () => unknown]> = [
      ["a {name, value} object", () => ({ name: "access_token", value: V })],
      ["a [name, value] pair", () => ["access_token", V]],
      ["a credential member", () => ({ access_token: V })],
      ["a deep credential member", () => ({ a: { b: [{ access_token: V }] } })],
    ];
    const positions: Array<[string, (node: unknown) => [Record<string, any>, Record<string, unknown>?]]> = [
      ["a result member", (node) => [{ ...base(), details: node }]],
      ["request.details", (node) => [{ ...base(), request: { ...base().request, details: node } }]],
      ["response.details", (node) => [{ ...base(), response: { status: 200, headers: {}, body: "", details: node } }]],
      ["a redirect hop member", (node) => [{ ...base(), response: { status: 200, headers: {}, body: "", redirects: [{ status: 302, url: "https://h.example.test/", location: "/x", details: node }] } }]],
      ["a warning", (node) => [{ ...base(), warnings: [node] }]],
      ["an attempt member", (node) => [{ ...base(), attempts: [{ attempt: 1, details: node }] }]],
      ["an assertion's expected", (node) => [{ ...base(), status: "failed", assertions: [{ passed: false, expected: node }] }]],
      ["an assertion member", (node) => [{ ...base(), status: "failed", assertions: [{ passed: false, details: node }] }]],
      ["report metadata", (node) => [base(), { metadata: node }]],
      ["summary details", (node) => [base(), { summary: { total: 2, details: node } }]],
    ];
    const cases = forms.flatMap(([form, make]) => positions.map(([position, build]) => [form, position, make, build] as const));

    it.each(cases)("%s in %s is registered before any field is emitted", (_form, _position, make, build) => {
      const [result, extra] = build(make());
      const out = report(result, extra);
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    it("marks a result with an unreadable node incomplete and still reads the node's siblings", () => {
      const expected = { name: "access_token", value: V, get broken(): string { throw new Error("unreadable"); } };
      const out = report({ ...base(), status: "failed", error: "check failed", assertions: [{ passed: false, expected }] });
      capturedWithheld(out, V);
      expect(out.results[0].error).not.toBe("check failed");
    });

    it("reads every readable pair of a header list after one that throws (header-map-incomplete-sibling-capture)", () => {
      const bad: unknown[] = ["x", "y"];
      Object.defineProperty(bad, 1, { get() { throw new Error("unreadable"); } });
      const out = report({ ...base(), response: { status: 200, headers: [bad, ["authorization", `Bearer ${V}`]], body: "" } });
      expect(JSON.stringify(out)).not.toContain(V);
      capturedWithheld(out, V);
    });
  });

  describe("redirect-resolution-repeated-base-work: the base of a URL header after a hop without its URL", () => {
    it.each([
      ["a later hop's own URL re-establishes it", [{ status: 302, location: "http://h2.example.test/b" }, { status: 302, url: "http://h2.example.test/b", location: "/c" }]],
      ["an absolute Location gives it", [{ status: 302, location: "http://h2.example.test/b" }]],
      ["no hop gives it: both readings of the scheme", [{ status: 302, location: "/b" }]],
    ])("%s: the Location's value is captured and the result withheld", (_label, redirects) => {
      const out = report({ ...base(), response: { status: 200, headers: { location: `http:/access_token=${V}` }, body: "", redirects } });
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[0].response.headers.location).toMatch(/withheld/);
      capturedWithheld(out, V);
    });
  });
});

describe("local review round 4: capture invariants", () => {
  const V = fake("round", "four", "0004");
  const sibling = (echo = V) => ({ name: "b", status: "error", error: `echo ${echo}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } });
  const report = (result: Record<string, unknown>, extra: Record<string, unknown> = {}, echo = V) =>
    withRegistry((registry) => sanitizeRunReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as { results: Array<Record<string, any>> };
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as Record<string, string> } });

  describe("structured-url-credential-provenance: a path's scheme test reads the value as the URL parser does", () => {
    // The parser removes tab, LF and CR anywhere in its input and trims leading and trailing C0 controls and spaces.
    const schemes = ["htt%09ps:", "https%09:", "%09https:", "ht%0Atps:", "https%0D:", "%20https:"];
    const shapes: Array<[string, (scheme: string) => string]> = [
      ["keyed head, one slash", (scheme) => `/cb/next=${scheme}/safe.example.test/x%3Faccess_token%3D${V}`],
      ["matrix value, one slash", (scheme) => `/cb;next=${scheme}/safe.example.test/x%3Faccess_token%3D${V}`],
      ["keyed head, //", (scheme) => `/cb/next=${scheme}//safe.example.test/x%3Faccess_token%3D${V}`],
      ["matrix value, //", (scheme) => `/cb;next=${scheme}//safe.example.test/x%3Faccess_token%3D${V}`],
    ];
    const positions: Array<[string, (url: string) => Record<string, unknown>]> = [
      ["request.url", (url) => ({ ...base(), request: { method: "GET", url, headers: {} } })],
      ["response Location", (url) => ({ ...base(), response: { status: 302, headers: { location: url }, body: "" } })],
    ];
    const cases = schemes.flatMap((scheme) => shapes.flatMap(([shape, path]) => positions.map(([position, build]) => [scheme, shape, position, path(scheme), build] as const)));

    it.each(cases)("%s as a %s in %s: masked, captured for the sibling, safe host kept", (_scheme, _shape, _position, path, build) => {
      const out = report(build(`https://api.example.test${path}`));
      expect(JSON.stringify(out)).not.toContain(V);
      expect(JSON.stringify(out)).toContain("safe.example.test");
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });
  });

  describe("structured-json-credential-capture: every reading of a pair object, with no width limit", () => {
    const C = fake("plain", "code");
    const grant = "authorization_code";
    it.each([
      ["a duplicate value member in the grant pair", `[{"name":"grant_type","value":"${grant}","value":"client_credentials"},{"name":"code","value":"${C}"}]`],
      ["a duplicate value member, code grant last", `[{"name":"grant_type","value":"client_credentials","value":"${grant}"},{"name":"code","value":"${C}"}]`],
      ["a duplicate name member in the grant pair", `[{"name":"grant_type","name":"kind","value":"${grant}"},{"name":"code","value":"${C}"}]`],
      ["a duplicate value member in a nested pair list", `{"params":[{"name":"grant_type","value":"${grant}","value":"x"},{"name":"code","value":"${C}"}]}`],
    ])("%s makes the body an exchange: the code is captured", (_label, body) => {
      const request = { method: "POST", url: "https://idp.example.test/token", headers: { "content-type": "application/json" }, body };
      const out = report({ ...base(), request }, {}, C);
      expect(JSON.stringify(out)).not.toContain(C);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    const wide = (): unknown[] => [{ access_token: V }, ...Array.from({ length: 200_000 }, () => 0)];
    it.each([
      ["as text", () => JSON.stringify(wide())],
      ["as a parsed array", wide],
      ["as a parsed object", () => ({ items: wide() })],
    ])("captures a credential in a container wider than any argument list, %s", (_label, make) => {
      const request = { method: "POST", url: "https://h.example.test/", headers: { "content-type": "application/json" }, body: make() };
      const out = report({ ...base(), request });
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
      expect(JSON.stringify(out)).not.toContain(V);
    });
  });

  describe("report-diagnostic-credential-capture: one read per node, and a failed registration is lost provenance", () => {
    const positions: Array<[string, (node: unknown) => [Record<string, any>, Record<string, unknown>?]]> = [
      ["a result member", (node) => [{ ...base(), status: "failed", error: "check failed", details: node }]],
      ["request.details", (node) => [{ ...base(), status: "failed", error: "check failed", request: { ...base().request, details: node } }]],
      ["an attempt member", (node) => [{ ...base(), status: "failed", error: "check failed", attempts: [{ attempt: 1, details: node }] }]],
      ["an assertion's expected", (node) => [{ ...base(), status: "failed", error: "check failed", assertions: [{ passed: false, expected: node }] }]],
      ["report metadata", (node) => [{ ...base(), status: "failed", error: "check failed" }, { metadata: node }]],
      ["summary details", (node) => [{ ...base(), status: "failed", error: "check failed" }, { summary: { total: 2, details: node } }]],
    ];

    // Past the registry's value length (as in a header), a value cannot be registered: the result that holds it is withheld.
    it.each(positions)("a value the collector cannot register in %s withholds the result's own echo of it", (_position, build) => {
      const long = fake("long", "x".repeat(70_000));
      const [result, extra] = build({ access_token: long });
      const out = report({ ...result, error: `got ${long}` }, extra);
      expect(JSON.stringify(out.results[0])).not.toContain(long);
      expect(out.results[0].error).not.toContain("got");
    });

    it.each(positions)("a getter in %s is read once: the emitted value is the registered one", (_position, build) => {
      const [first, second] = [fake("first", "read"), fake("second", "read")];
      let reads = 0;
      const node = { name: "access_token" };
      Object.defineProperty(node, "value", { enumerable: true, get: () => ((reads += 1), reads === 1 ? first : second) });
      const [result, extra] = build(node);
      const out = report(result, extra, first);
      expect(reads).toBe(1);
      expect(JSON.stringify(out)).not.toContain(first);
      expect(JSON.stringify(out)).not.toContain(second);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });
  });

  describe("redirect-resolution-repeated-base-work: a hop Location with an unknown base is collected", () => {
    const locations = [`/cb?access_token=${V}`, `cb;access_token=${V}`, `/cb/access_token=${V}`, `?access_token=${V}`, `http:/access_token=${V}`];
    const hops: Array<[string, (location: string) => unknown[]]> = [
      ["a hop without its URL", (location) => [{ status: 302, location }]],
      ["a second hop without its URL", (location) => [{ status: 302, url: "https://h.example.test/a", location: "/x" }, { status: 302, location }]],
    ];
    const cases = locations.flatMap((location) => hops.map(([hop, build]) => [location, hop, build(location)] as const));

    it.each(cases)("%s on %s: captured for the sibling, the result withheld", (_location, _hop, redirects) => {
      const out = report({ ...base(), response: { status: 200, headers: {}, body: "", redirects } });
      expect(JSON.stringify(out)).not.toContain(V);
      capturedWithheld(out, V);
    });
  });
});

describe("local review round 5: capture invariants", () => {
  const V = fake("round", "five", "0005");
  const sibling = (echo = V) => ({ name: "b", status: "error", error: `echo ${echo}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } });
  const report = (result: Record<string, unknown>, extra: Record<string, unknown> = {}, echo = V) =>
    withRegistry((registry) => sanitizeRunReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as Record<string, string> } });
  const throwing = (target: object, key: PropertyKey) =>
    Object.defineProperty(target, key, { enumerable: true, get: () => { throw new Error("unreadable"); } });

  describe("structured-url-credential-provenance: the outer path reader and the nested reading both apply", () => {
    const shapes: Array<[string, string, boolean]> = [
      ["a scheme-relative keyed head", `/cb/next=//safe.example.test/x%3Faccess_token%3D${V}`, true],
      ["a scheme-relative matrix value", `/cb;next=//safe.example.test/x%3Faccess_token%3D${V}`, true],
      ["a scheme-relative keyed head after a tab", `/cb/next=%09//safe.example.test/x%3Faccess_token%3D${V}`, true],
      ["an outer matrix credential after a cut scheme", `/cb/next=https:;session=${V}/safe.example.test/x%3Faccess_token%3D${fake("inner")}`, false],
      ["an outer matrix credential before //", `/cb/next=https:;session=${V}//safe.example.test/x`, false],
    ];
    const positions: Array<[string, (url: string) => Record<string, unknown>]> = [
      ["request.url", (url) => ({ ...base(), request: { method: "GET", url, headers: {} } })],
      ["the result url", (url) => ({ ...base(), url })],
      ["response Location", (url) => ({ ...base(), response: { status: 302, headers: { location: url }, body: "" } })],
      ["a hop location", (url) => ({ ...base(), response: { status: 200, headers: {}, body: "", redirects: [{ status: 302, url: "https://h.example.test/a", location: url }] } })],
    ];
    const cases = shapes.flatMap(([shape, path, safeKept]) => positions.map(([position, build]) => [shape, position, path, safeKept, build] as const));

    it.each(cases)("%s in %s: masked and captured for the sibling", (_shape, _position, path, safeKept, build) => {
      const out = report(build(`https://api.example.test${path}`));
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
      if (safeKept) expect(JSON.stringify(out.results[0])).toContain("safe.example.test");
    });

    it.each([`/cb/next=https:;session=${V}/safe.example.test/x`, `/cb/next=//safe.example.test/x;session=${V}`])("masks an outer matrix credential with no registry: %s", (path) => {
      expect(redactUrl(`https://api.example.test${path}`)).not.toContain(V);
    });

    it.each(["/cb/next=//safe.example.test/x", "/cb;next=//safe.example.test/x"])("keeps %s, which has nothing to mask, as written", (path) => {
      expect(redactUrl(`https://api.example.test${path}`)).toBe(`https://api.example.test${path}`);
    });
  });

  describe("report-diagnostic-credential-capture: loss withholds its own level, and each list slot is read on its own", () => {
    const losses: Array<[string, (node: Record<string, unknown>) => void]> = [
      ["an unreadable member", (node) => throwing(node, "details")],
      ["a value the collector cannot register", (node) => void (node.details = { access_token: fake("long", "x".repeat(70_000)) })],
    ];
    const levels = ["summary", "metadata"] as const;
    const cases = levels.flatMap((level) => losses.map(([loss, apply]) => [level, loss, apply] as const));

    it.each(cases)("%s with %s keeps only the report's counts", (level, _loss, apply) => {
      const node: Record<string, unknown> = { total: 2, note: `echo ${V}` };
      apply(node);
      const out = report(base(), { [level]: node, collection: `echo ${V}` }, "zzz");
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.collection).toBeUndefined();
      expect(level === "summary" ? out.summary : out).toMatchObject(level === "summary" ? { total: 2 } : {});
      expect(out.results[0].request.url).not.toBe("https://h.example.test/");
    });

    const lists: Array<[string, (readable: unknown) => Record<string, unknown>]> = [
      ["warnings", (readable) => ({ ...base(), warnings: [null, readable] })],
      ["attempts", (readable) => ({ ...base(), attempts: [null, { attempt: 2, details: readable }] })],
      ["assertions", (readable) => ({ ...base(), assertions: [null, { passed: false, expected: readable }] })],
      ["redirects", () => ({ ...base(), response: { status: 200, headers: {}, body: "", redirects: [null, { status: 302, url: "https://h.example.test/a", location: `/cb?access_token=${V}` }] } })],
    ];

    it.each(lists)("an unreadable first slot of %s never hides the readable second one from collection", (key, build) => {
      const result = build({ access_token: V });
      const list = (key === "redirects" ? (result.response as Record<string, unknown>).redirects : result[key]) as unknown[];
      throwing(list, 0);
      const out = report(result);
      expect(JSON.stringify(out)).not.toContain(V);
      capturedWithheld(out, V);
    });
  });

  describe("report-diagnostic-snapshot-cap-throws: an exhausted snapshot budget is lost provenance", () => {
    const many = () => Array.from({ length: 100_010 }, () => ({}));
    it.each([
      ["the summary", () => [base(), { summary: { total: 1, items: many() }, metadata: { note: `echo ${V}` } }] as const],
      ["a report member", () => [base(), { metadata: { items: many(), note: `echo ${V}` } }] as const],
      ["a result member", () => [{ ...base(), error: `echo ${V}`, details: many() }, {}] as const],
      ["a parsed request body and details", () => [{ ...base(), error: `echo ${V}`, details: many(), request: { ...base().request, body: many() } }, {}] as const],
    ])("past the budget in %s, the report is returned with that level withheld", (_label, build) => {
      const [result, extra] = build();
      const out = report(result, extra, "zzz");
      expect(out.results).toHaveLength(2);
      expect(JSON.stringify(out)).not.toContain(V);
    });
  });

  describe("structured-json-credential-capture: every name alias with every value alias", () => {
    const C = fake("alias", "code");
    const grant = "authorization_code";
    const forms = [
      ["a second name alias names the grant", [{ name: "other", key: "grant_type", value: grant }, { name: "code", value: C }]],
      ["a second value alias holds the code grant", [{ name: "grant_type", value: "client_credentials", content: grant }, { name: "code", value: C }]],
      ["a later value alias in a nested list", { params: [{ field: "grant_type", val: "x", values: grant }, { name: "code", value: C }] }],
    ] as const;
    const cases = forms.flatMap(([label, body]) => [[label, "as text", JSON.stringify(body)] as const, [label, "parsed", body] as const]);

    it.each(cases)("%s (%s) makes the body an exchange: the code is captured", (_label, _form, body) => {
      const request = { method: "POST", url: "https://idp.example.test/token", headers: { "content-type": "application/json" }, body };
      const out = report({ ...base(), request }, {}, C);
      expect(JSON.stringify(out)).not.toContain(C);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });
  });

  describe("redirect-resolution-repeated-base-work: collect and emit resolve a request header against the same base", () => {
    // Against an https base, http:/access_token=V is a host, as the parser reads it; with no base at all, both readings are collected.
    const cases = ["referer", "location", "content-location"].flatMap((header) =>
      [["http://example.test/a/b", "http"], ["https://example.test/a/b", "https"], [undefined, "http"], [undefined, "https"]].map(([url, scheme]) => [header, url, scheme] as const),
    );

    it.each(cases)("%s on a request without its own url, against the result url %s (%s:/ value)", (header, url, scheme) => {
      const out = report({ name: "a", status: "passed", url, request: { method: "GET", headers: { [header]: `${scheme}:/access_token=${V}` } } });
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });
  });
});

describe("local review round 6: architecture reset and shared invariants", () => {
  const V = fake("round", "six", "0006");
  const sibling = (echo = V) => ({ name: "b", status: "error", error: `echo ${echo}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } });
  const report = (result: unknown, extra: Record<string, unknown> = {}, echo = V) =>
    withRegistry((registry) => sanitizeRunReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as Record<string, string> } });
  const throwing = (target: object, key: PropertyKey) =>
    Object.defineProperty(target, key, { enumerable: true, get: () => { throw new Error("unreadable"); } });

  describe("structured-json-credential-capture: the capturing traversal decides the exchange by value", () => {
    const C = fake("exchange", "code");
    const G = "authorization_code";
    const withNote = (items: unknown[]) => Object.assign([...items], { note: "x" });
    // Each grant carrier as a parsed value (undefined: only text can carry it) and as JSON text.
    const grants: Array<[string, unknown, string]> = [
      ["a member", { grant_type: G }, JSON.stringify({ grant_type: G })],
      ...["name", "key", "header", "field", "param", "parameter"].flatMap((name) =>
        ["value", "values", "val", "content"].map((value): [string, unknown, string] => [`{${name}, ${value}}`, { [name]: "grant_type", [value]: G }, JSON.stringify({ [name]: "grant_type", [value]: G })]),
      ),
      ["a [name, value] tuple", ["grant_type", G], JSON.stringify(["grant_type", G])],
      ["a tuple with an extra property", withNote(["grant_type", G]), JSON.stringify(["grant_type", G])],
      ["a 3-item tuple", ["grant_type", G, "x"], JSON.stringify(["grant_type", G, "x"])],
      ["a values list", { name: "grant_type", values: [G] }, JSON.stringify({ name: "grant_type", values: [G] })],
      ["an array value", { grant_type: [G] }, JSON.stringify({ grant_type: [G] })],
      ["a nested object", { grant_type: { value: G } }, JSON.stringify({ grant_type: { value: G } })],
      ["a dropped duplicate member", undefined, `{"grant_type":"${G}","grant_type":"client_credentials"}`],
      ["a dropped duplicate pair value", undefined, `{"name":"grant_type","value":"${G}","value":"client_credentials"}`],
    ];
    const codes: Array<[string, unknown]> = [["member", { code: C }], ["pair", { name: "code", value: C }], ["tuple", ["code", C]]];
    const cases = grants.flatMap(([grant, parsed, text]) =>
      codes.flatMap(([code, carrier]) => [
        ...(parsed === undefined ? [] : [[grant, code, "parsed", [parsed, carrier]] as const]),
        [grant, code, "text", `[${text},${JSON.stringify(carrier)}]`] as const,
      ]),
    );

    it.each(cases)("grant as %s, code as %s (%s body): the code is masked and captured", (_grant, _code, _form, body) => {
      const out = report({ ...base(), request: { method: "POST", url: "https://idp.example.test/token", headers: {}, body } }, {}, C);
      expect(JSON.stringify(out)).not.toContain(C);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    it("decides a form body by any value, as the JSON walker does", () => {
      const body = `scope=x&type=${G}&code=${C}`;
      const out = report({ ...base(), request: { method: "POST", url: "https://idp.example.test/token", headers: { "content-type": "application/x-www-form-urlencoded" }, body } }, {}, C);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    const generic = fake("generic");
    it.each([
      ["a code with no code grant", { method: "POST", url: "https://idp.example.test/token", headers: {}, body: { code: generic } }, undefined],
      ["a client_credentials grant", { method: "POST", url: "https://idp.example.test/token", headers: {}, body: { grant_type: "client_credentials", code: generic } }, undefined],
      ["a code grant in a response body", base().request, { status: 200, headers: {}, body: JSON.stringify({ grant_type: G, code: generic }) }],
    ])("never registers %s (the API-58 boundary)", (_label, request, response) => {
      const out = report({ ...base(), request, ...(response ? { response } : {}) }, {}, generic);
      expect(out.results[1].error).toBe(`echo ${generic}`);
    });

    it("has one exchange reader: no second traversal decides it", async () => {
      const { readFile } = await import("node:fs/promises");
      const sources = await Promise.all(["redact.ts", "redact-keys.ts"].map((file) => readFile(new URL(`../src/${file}`, import.meta.url), "utf8")));
      for (const source of sources) expect(source).not.toMatch(/isExchangeBody|exchangeIn|OAUTH_EXCHANGE_KEYS/);
    });
  });

  describe("structured-url-credential-provenance: a nested URL as the parser reads the value with its segments", () => {
    const shapes = [
      `/cb/next=/%2Fsafe.example.test%2Fx%3Faccess_token%3D${V}`,
      `/cb/next=%2F/safe.example.test/x%3Faccess_token%3D${V}`,
      `/cb;next=/%2Fsafe.example.test%2Fx%3Faccess_token%3D${V}`,
      `/cb/next=%5C/safe.example.test/x%3Faccess_token%3D${V}`,
      `/cb/next=/%5Csafe.example.test/x%3Faccess_token%3D${V}`,
      `/cb;next=https:;session=x//safe.example.test/x%3Faccess_token%3D${V}`,
      `/cb;next=htt%09ps:;y=1//safe.example.test/x%3Faccess_token%3D${V}`,
    ];
    const positions: Array<[string, (url: string) => Record<string, unknown>]> = [
      ["request.url", (url) => ({ ...base(), request: { method: "GET", url, headers: {} } })],
      ["the result url", (url) => ({ ...base(), url })],
      ["response Location", (url) => ({ ...base(), response: { status: 302, headers: { location: url }, body: "" } })],
      ["a hop location", (url) => ({ ...base(), response: { status: 200, headers: {}, body: "", redirects: [{ status: 302, url: "https://h.example.test/a", location: url }] } })],
    ];
    const cases = shapes.flatMap((path) => positions.map(([position, build]) => [path, position, build] as const));

    it.each(cases)("%s in %s: masked and captured for the sibling", (path, _position, build) => {
      const out = report(build(`https://api.example.test${path}`));
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    it.each(["/cb/next=/%2Fsafe.example.test/x", "/cb/next=%5C/safe.example.test/x", "/cb;next=https:;y=1/safe.example.test/x"])("keeps %s, which has nothing to mask, as written", (path) => {
      expect(redactUrl(`https://api.example.test${path}`)).toBe(`https://api.example.test${path}`);
    });

    it.each([["a;x=https:;y=1"], ["next=/%2Fh"], ["a;x=;x=;x="]])("reads a run of %s segments in linear work", (segment) => {
      const time = (n: number) => {
        const url = `https://api.example.test/${Array.from({ length: n }, () => segment).join("/")}`;
        let best = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 3; run += 1) {
          const started = performance.now();
          sanitizeRequestResult({ name: "r", status: "error", url, error: `failed ${url}`, request: { method: "GET", url, headers: {} } } as never);
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      time(100);
      // Eight times the input: linear work gives about 8.
      expect(time(2000) / time(250)).toBeLessThan(24);
    }, 60_000);
  });

  describe("report-diagnostic-credential-capture: slot by slot, own data, and loss withholds its level and above", () => {
    const withAuth = () => ({ ...base(), request: { method: "GET", url: "https://h.example.test/", headers: { authorization: `Bearer ${V}` } } });

    it("an unreadable results slot never hides a readable one, and withholds report-level text", () => {
      const results = [withAuth(), sibling()];
      throwing(results, 2);
      const out = sanitizeRunReport({ collection: `echo ${V}`, summary: { total: 3 }, results } as never) as unknown as Record<string, any>;
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results).toHaveLength(3);
      expect(out.collection).toBeUndefined();
      expect(out.summary).toEqual({ total: 3 });
    });

    it("an unreadable report member never hides the results or the counts", () => {
      const source: Record<string, unknown> = { collection: `echo ${V}`, summary: { total: 2, duration: 51 }, results: [withAuth(), sibling()] };
      throwing(source, "metadata");
      const out = sanitizeRunReport(source as never) as unknown as Record<string, any>;
      expect(JSON.stringify(out)).not.toContain(V);
      // Round 8: under lost provenance a name is withheld like any caller text; the results and their outcomes stay.
      expect(out.results.map((result: Record<string, unknown>) => result.status)).toEqual(["passed", "error"]);
      expect(out.summary).toEqual({ total: 2, duration: 51 });
    });

    it.each([
      ["a result", (json: string) => JSON.parse(`{"name":"a","status":"passed","__proto__":${json},"request":{"method":"GET","url":"https://h.example.test/","headers":{}}}`)],
      ["a request", (json: string) => JSON.parse(`{"name":"a","status":"passed","request":{"method":"GET","url":"https://h.example.test/","headers":{},"__proto__":${json}}}`)],
      ["an attempt", (json: string) => JSON.parse(`{"name":"a","status":"passed","attempts":[{"attempt":1,"__proto__":${json}}]}`)],
    ])("collects an own __proto__ member of %s as any other member", (_label, build) => {
      const out = report(build(JSON.stringify({ access_token: V })));
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    it("applies the caller's provenanceIncomplete to report-level text", () => {
      const out = sanitizeRunReport({ collection: `echo ${V}`, environment: `env ${V}`, summary: { total: 1, note: V }, results: [base()] } as never, { provenanceIncomplete: true }) as unknown as Record<string, any>;
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.summary).toEqual({ total: 1 });
    });
  });

  describe("report-diagnostic-snapshot-cap-throws: no reader throws, and traversal stops at the cap", () => {
    const revoked = () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    };
    it.each([
      ["the summary", () => ({ summary: revoked(), results: [base()] })],
      ["a results slot", () => ({ results: [revoked(), base()] })],
      ["the results list", () => ({ results: revoked() })],
      ["a report member", () => ({ metadata: revoked(), results: [base()] })],
      ["a result member", () => ({ results: [{ ...base(), details: revoked() }] })],
      ["a warnings list", () => ({ results: [{ ...base(), warnings: revoked() }] })],
      ["a request body", () => ({ results: [{ ...base(), request: { ...base().request, body: revoked() } }] })],
    ])("a revoked proxy as %s returns a report", (_label, build) => {
      expect(() => sanitizeRunReport(build() as never)).not.toThrow();
    });

    it("runs no getter of an object past the cap and keeps counts read before it", () => {
      let reads = 0;
      const items = Array.from({ length: 200_010 }, () => ({}));
      items.push(Object.defineProperty({}, "x", { enumerable: true, get: () => ((reads += 1), "y") }));
      const out = sanitizeRunReport({ duration: 51, summary: { total: 1, items }, results: [base()] } as never) as unknown as Record<string, any>;
      expect(reads).toBe(0);
      expect(out.duration).toBe(51);
      expect(out.summary).toMatchObject({ total: 1 });
    });
  });

  describe("cookie-capture-argument-limit: no capture pass spreads an input-sized list", () => {
    it.each(["cookie", "set-cookie"])("a %s with a 140k-piece quoted value still captures the pair after it", (header) => {
      const cookie = `a="${Array(140_000).fill("a").join("\\\\")}"; sid=${V}`;
      const out = report({ ...base(), request: { method: "GET", url: "https://h.example.test/", headers: { [header]: cookie } } });
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: a start tag past the window fails closed", () => {
    const P = fake("xml", "password");
    it.each([
      ["a 300-character attribute", `<password a="${"x".repeat(300)}">${V}</password> tail`, true],
      ["a 300-character single-quoted attribute", `<password a='${"x".repeat(300)}'>${V}</password> tail`, true],
      ["a 700-character attribute (past the element window)", `<password a="${"x".repeat(700)}">${V}</password> tail`, false],
      ["content that reads as a keyword after a quoted close-like attribute", `<password hint="</password>">${P}</password> safe tail`, true],
      ["content that reads as a keyword", `<password>${P}</password> safe tail`, true],
    ])("%s: the value is masked and the output is stable", (_label, text, tailKept) => {
      const out = redactText(text);
      expect(out).not.toContain(V);
      expect(out).not.toContain(P);
      expect(redactText(out)).toBe(out);
      if (tailKept) expect(out).toMatch(/<\/password> (safe )?tail$/);
    });
  });

  describe("free-text-base-marker-boundary: a marked base value ends where the base pattern ends", () => {
    it.each([
      [`token=${REDACTED}${V}&page=2 tail`, `token=${REDACTED}&page=2 tail`],
      [`x;token=${REDACTED}/${V}#top&page=1 tail`, `x;token=${REDACTED}&page=1 tail`],
      [`token=${REDACTED}${V} tail`, `token=${REDACTED} tail`],
    ])("%s", (text, expected) => {
      expect(redactText(text)).toBe(expected);
    });
  });
});

describe("local review round 7: shared invariants", () => {
  const V = fake("round", "seven", "0007");
  const sibling = (echo = V) => ({ name: "b", status: "error", error: `echo ${echo}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } });
  const report = (result: unknown, extra: Record<string, unknown> = {}, echo = V) =>
    withRegistry((registry) => sanitizeRunReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as Record<string, string> } });
  const registered = (out: object, value = V): boolean => (out as { registry: CredentialRegistry }).registry.scrub(`echo ${value}`) === `echo ${REDACTED}`;

  describe("structured-json-credential-capture: a dropped duplicate keeps the owner the walker gives the kept member", () => {
    const dup = `{"k":"${V}","k":"safe"}`;
    // The owner forms, each with the duplicate directly in its value container and two levels down.
    const owners: Array<[string, (inner: string) => string]> = [
      ["a credential member", (inner) => `{"access_token":${inner}}`],
      ["a {name, value} pair, name first", (inner) => `{"name":"access_token","value":${inner}}`],
      ["a {name, value} pair, value first", (inner) => `{"value":${inner},"name":"access_token"}`],
      ["a [name, value] tuple", (inner) => `["access_token",${inner}]`],
      ["a pair inside a list", (inner) => `{"params":[{"name":"x","value":"y"},{"name":"access_token","value":${inner}}]}`],
    ];
    const depths: Array<[string, (inner: string) => string]> = [
      ["in the value container", (inner) => inner],
      ["two levels down", (inner) => `{"a":[1,${inner}]}`],
    ];
    const cases = owners.flatMap(([owner, wrap]) => depths.map(([depth, nest]) => [owner, depth, wrap(nest(dup))] as const));

    it.each(cases)("%s, the duplicate %s, as text: registered for every echo", (_owner, _depth, body) => {
      const out = report({ ...base(), request: { method: "POST", url: "https://h.example.test/t", headers: { "content-type": "application/json" }, body } });
      expect(JSON.stringify(out)).not.toContain(V);
      expect(registered(out)).toBe(true);
    });

    it.each([
      ["a pair naming no credential", `{"name":"note","value":${dup}}`],
      ["a tuple naming no credential", `["note",${dup}]`],
    ])("guard: %s registers nothing", (_label, body) => {
      const out = report({ ...base(), request: { method: "POST", url: "https://h.example.test/t", headers: { "content-type": "application/json" }, body } });
      expect(registered(out)).toBe(false);
    });
  });

  describe("structured-url-credential-provenance: every segment's decoded text is read on its own", () => {
    const shapes: Array<[string, string]> = [
      ["after ;next=%2F;mode=1", `/x;next=%2F;mode=1/safe.example.test/x%3Faccess_token%3D${V}`],
      ["after ;a=1;next=x", `/x;a=1;next=x/safe.example.test/x%3Faccess_token%3D${V}`],
      ["after a keyed head then a matrix value", `/k=1;next=x/safe.example.test/x%3Fq%3D1%26access_token%3D${V}`],
      ["in a plain path", `/a/b%3Faccess_token%3D${V}`],
      ["as an encoded fragment", `/a/b%23access_token%3D${V}`],
    ];
    const positions: Array<[string, (url: string) => Record<string, unknown>]> = [
      ["request.url", (url) => ({ ...base(), request: { method: "GET", url, headers: {} } })],
      ["the result url", (url) => ({ name: "a", status: "passed", url })],
      ["a response Location", (url) => ({ ...base(), response: { status: 302, headers: { location: url }, body: "" } })],
      ["a hop location", (url) => ({ ...base(), response: { status: 200, headers: {}, body: "", redirects: [{ status: 302, url: "https://h.example.test/", location: url }] } })],
    ];
    const cases = shapes.flatMap(([shape, path]) => positions.map(([position, build]) => [shape, position, path, build] as const));

    it.each(cases)("a credential %s in %s: masked and captured for the sibling", (_shape, _position, path, build) => {
      const out = report(build(`https://h.example.test${path}`));
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });

    it("guard: an encoded ? with no parameter stays as written", () => {
      expect(redactUrl("https://h.example.test/a/what%3F/b")).toBe("https://h.example.test/a/what%3F/b");
    });
  });

  describe("redirect-target-encoded-segment-rewrite: only masked spans change, so a Location names the same target", () => {
    const S = ["test", "seven", "path", "value"].join("/");
    const registry = createCredentialRegistry();
    registry.add(S);
    it.each([
      [`/%2Fother.example.test/${S}`],
      [`/a%2Fb/${S}`],
      [`/a%5Cb/${S}`],
      [`/%2F%2Fother.example.test/x/${S}`],
      [`/a%20b/${S}/tail%2F`],
      [`/a/${S.replace("seven", "s%65ven")}/tail`],
    ])("%s", (location) => {
      const base = "https://example.test/";
      const out = redactHeaders({ location }, { registry, base }).location;
      expect(out).not.toContain("seven");
      expect(out).not.toContain("s%65ven");
      // Every byte outside the mask is as written, so the target keeps its host and segments.
      const [head, tail] = location.split(location.includes("s%65ven") ? S.replace("seven", "s%65ven") : S);
      expect(out).toBe(`${head}${REDACTED}${tail}`);
      expect(new URL(out, base).host).toBe(new URL(location, base).host);
    });
  });

  describe("report-diagnostic-credential-capture: per-key readers, one length read, and loss withholds its level and above", () => {
    const auth = () => `Bearer ${V}`;
    const flakyLength = () => {
      let reads = 0;
      return new Proxy([["x-a", "1"], ["authorization", auth()]], { get: (target, key) => { if (key === "length" && reads++ > 0) throw new Error("unreadable"); return (target as never)[key]; } });
    };
    const badDescriptor = <T extends object>(target: T): T =>
      new Proxy(target, { getOwnPropertyDescriptor: (t, key) => { if (key === "first") throw new Error("unreadable"); return Reflect.getOwnPropertyDescriptor(t, key); } });
    it.each([
      ["a header list whose length throws on a later read", () => ({ ...base(), request: { ...base().request, headers: flakyLength() } })],
      ["a header record with one throwing descriptor", () => ({ ...base(), request: { ...base().request, headers: badDescriptor({ first: "1", authorization: auth() }) } })],
      ["a result with one throwing descriptor", () => badDescriptor({ ...base(), first: 1, request: { ...base().request, headers: { authorization: auth() } } })],
      ["a response header record with one throwing descriptor", () => ({ ...base(), response: { status: 200, body: "", headers: badDescriptor({ first: "1", authorization: auth() }) } })],
    ])("%s: the readable Authorization is captured", (_label, build) => {
      const out = report(build());
      expect(JSON.stringify(out)).not.toContain(V);
      expect(registered(out)).toBe(true);
    });

    it("a report with one throwing descriptor: its readable members are still collected", () => {
      const source = badDescriptor({ first: 1, metadata: { access_token: V }, results: [base(), sibling()] });
      const out = withRegistry((registry) => sanitizeRunReport(source as never, { registry })) as Record<string, any>;
      expect(JSON.stringify(out)).not.toContain(V);
      expect(registered(out)).toBe(true);
    });

    // A result-level loss: the report-level text and every sibling keep only counts and validated outcomes.
    const losses: Array<[string, () => Record<string, unknown>]> = [
      ["an incomplete response", () => ({ ...base(), response: { status: 200, headers: {}, body: "x", incomplete: true } })],
      ["a header value that is not text", () => ({ ...base(), request: { ...base().request, headers: { "x-count": 1 as unknown as string } } })],
      ["an unreadable member", () => Object.defineProperty({ ...base() }, "details", { enumerable: true, get: () => { throw new Error("unreadable"); } })],
    ];
    const levels: Array<[string, Record<string, unknown>, (out: Record<string, any>) => unknown]> = [
      ["the collection name", { collection: `c ${V}` }, (out) => out.collection],
      ["the environment name", { environment: `e ${V}` }, (out) => out.environment],
      ["summary text", { summary: { total: 2, note: `n ${V}` } }, (out) => out.summary],
      ["a sibling's error", {}, (out) => out.results[1].error],
    ];
    const cases = losses.flatMap(([loss, build]) => levels.map(([level, extra, pick]) => [loss, level, build, extra, pick] as const));
    it.each(cases)("%s withholds %s", (_loss, _level, build, extra, pick) => {
      const out = report(build(), extra);
      expect(JSON.stringify(out)).not.toContain(V);
      expect(JSON.stringify(pick(out) ?? "")).not.toContain("echo");
      expect(out.summary?.total ?? 2).toBe(2);
    });
  });

  describe("report-diagnostic-snapshot-cap-throws: no list is allocated from an untrusted length", () => {
    const huge = () => new Proxy([], { get: (target, key) => (key === "length" ? 2 ** 32 : (target as never)[key]) });
    const odd = () => new Proxy([], { get: (target, key) => (key === "length" ? { valueOf: () => { throw new Error("unreadable"); } } : (target as never)[key]) });
    const positions: Array<[string, (list: unknown) => Record<string, unknown>]> = [
      ["report.results", (list) => ({ collection: `c ${V}`, results: list })],
      ["result.warnings", (list) => ({ results: [{ ...base(), warnings: list }, sibling()] })],
      ["result.attempts", (list) => ({ results: [{ ...base(), attempts: list }, sibling()] })],
      ["result.assertions", (list) => ({ results: [{ ...base(), assertions: list }, sibling()] })],
      ["response.redirects", (list) => ({ results: [{ ...base(), response: { status: 200, headers: {}, body: "", redirects: list } }, sibling()] })],
      ["a header list", (list) => ({ results: [{ ...base(), request: { ...base().request, headers: list } }, sibling()] })],
    ];
    const cases = positions.flatMap(([position, build]) => [["2**32", huge], ["a throwing valueOf", odd]].map(([kind, make]) => [position, kind, build, make] as const));
    it.each(cases)("%s with a length of %s: a report, never a throw, and nothing echoed", (_position, _kind, build, make) => {
      let out: unknown;
      expect(() => (out = sanitizeRunReport(build((make as () => unknown)()) as never))).not.toThrow();
      expect(JSON.stringify(out)).not.toContain(V);
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: any XML whitespace after the name starts a tag", () => {
    const spaces: Array<[string, string]> = [["a tab", "\t"], ["a line feed", "\n"], ["a carriage return", "\r"], ["a space", " "]];
    const attributes: Array<[string, string]> = [["no attribute", ""], ['hint="public"', 'hint="public"'], ["a 300-character attribute", `a="${"x".repeat(300)}"`]];
    const cases = spaces.flatMap(([space, s]) => attributes.map(([attribute, a]) => [space, attribute, `<password${s}${a}>\n${V}\n</password> tail`] as const));
    it.each(cases)("%s then %s: the content is masked", (_space, _attribute, text) => {
      const out = redactText(text);
      expect(out).not.toContain(V);
      expect(redactText(out)).toBe(out);
    });
    it("guard: a tab-separated pair still masks its value", () => {
      expect(redactText(`password\t${V} tail`)).not.toContain(V);
    });
  });

  describe("free-text-base-marker-boundary: a marked value ends where [^&\\s]+ ends, whatever follows the marker", () => {
    it.each(["\\", "(", "{", "[", "<", '"', "'"])("a marker then %s", (c) => {
      expect(redactText(`token=${REDACTED}${c}${V}&x=2 rest`)).toBe(`token=${REDACTED}&x=2 rest`);
    });
  });

  describe("registry-bounded-match-work: a scrub is linear for any registry and never throws", () => {
    const ones = (k: number) => "1".repeat(k);
    it.each([
      ["one long run", (n: number) => ones(n), (n: number) => ones(n)],
      ["runs ending at a boundary", (n: number) => `${ones(68)} `.repeat(Math.ceil(n / 69)), (n: number) => `${REDACTED} `.repeat(Math.ceil(n / 69))],
    ])("values 1^4 to 1^68 over %s", (_label, text, expected) => {
      const registry = createCredentialRegistry();
      for (let k = 4; k <= 68; k += 1) registry.add(ones(k));
      expect(registry.scrub(text(25_000))).toBe(expected(25_000));
      expect(() => registry.scrub(text(400_000))).not.toThrow();
      expect(() => redactText(text(25_000), { registry })).not.toThrow();
    });
  });
});

describe("local review round 8: shared invariants", () => {
  const V = fake("round", "eight", "0008");
  const auth = () => `Bearer ${V}`;
  const sibling = () => ({ name: `echo ${V}`, path: `p/${V}`, status: "error", error: `echo ${V}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } });
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as unknown } });
  const report = (result: unknown, extra: Record<string, unknown> = {}) =>
    withRegistry((registry) => sanitizeRunReport({ ...extra, results: [result, sibling()] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
  const json = (body: string) => ({ ...base(), request: { method: "POST", url: "https://h.example.test/t", headers: { "content-type": "application/json" }, body } });
  const registered = (out: object): boolean => (out as { registry: CredentialRegistry }).registry.scrub(`echo ${V}`) === `echo ${REDACTED}`;
  /** The fastest of three runs of work at size n, in ms (load only adds time). */
  const fastest = (work: (n: number) => void, n: number): number => Math.max(0.05, Math.min(...[0, 1, 2].map(() => { const t = performance.now(); work(n); return performance.now() - t; })));

  describe("report-diagnostic-snapshot-cap-throws: a length is complete only as an integer in [0, cap]", () => {
    const sized = (items: unknown[], length: unknown) => new Proxy(items, { get: (target, key) => (key === "length" ? length : (target as never)[key]) });
    // Each list holds a credential source in slot 1; a length that is not an integer in range is lost provenance.
    const positions: Array<[string, (length: unknown) => Record<string, unknown>]> = [
      ["report.results", (length) => ({ collection: `echo ${V}`, results: sized([base(), { ...base(), request: { ...base().request, headers: { authorization: auth() } } }], length) })],
      ["result.warnings", (length) => ({ results: [{ ...base(), warnings: sized(["w", `echo ${V}`], length) }, sibling()] })],
      ["result.attempts", (length) => ({ results: [{ ...base(), attempts: sized([{ attempt: 1 }, { attempt: 2, error: `echo ${V}` }], length) }, sibling()] })],
      ["result.assertions", (length) => ({ results: [{ ...base(), assertions: sized([{ passed: true }, { passed: false, expected: { access_token: V } }], length) }, sibling()] })],
      ["response.redirects", (length) => ({ results: [{ ...base(), response: { status: 200, headers: {}, body: "", redirects: sized([{ status: 302, url: "https://h.example.test/", location: "/a" }, { status: 302, url: "https://h.example.test/a", location: `/cb?access_token=${V}` }], length) } }, sibling()] })],
      ["a header list", (length) => ({ results: [{ ...base(), request: { ...base().request, headers: sized([["x-a", "1"], ["authorization", auth()]], length) } }, sibling()] })],
    ];
    const lengths: unknown[] = [-1, 0.5, 1.5, "1", "0", Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32];
    const cases = positions.flatMap(([position, build]) => lengths.map((length) => [position, String(length), build, length] as const));
    it.each(cases)("%s with a length of %s: a report, never a throw, and nothing echoed", (_position, _label, build, length) => {
      let out: unknown;
      expect(() => (out = sanitizeRunReport(build(length) as never))).not.toThrow();
      expect(JSON.stringify(out)).not.toContain(V);
    });
    it("guard: an integer length in range is complete and every slot is read", () => {
      const out = sanitizeRunReport(positions[5][1](2) as never) as unknown as Record<string, any>;
      expect(out.results[0].name).toBe("a");
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });
  });

  describe("report-diagnostic-credential-capture: under lost provenance every caller text field gets the same treatment", () => {
    const own = () => ({ name: `echo ${V}`, path: `p/${V}`, status: "error", error: `echo ${V}`, request: { method: "GET", url: "https://h.example.test/", headers: { authorization: auth() } } });
    const huge = () => new Proxy([], { get: (target, key) => (key === "length" ? 2 ** 32 : (target as never)[key]) });
    const losses: Array<[string, () => Record<string, unknown>]> = [
      ["an incomplete response", () => ({ ...own(), response: { status: 200, headers: {}, body: "x", incomplete: true } })],
      ["an unreadable member", () => Object.defineProperty(own(), "details", { enumerable: true, get: () => { throw new Error("unreadable"); } })],
      ["a list past the cap", () => ({ ...own(), warnings: huge() })],
    ];
    const sinks: Array<[string, (results: unknown[]) => string]> = [
      ["sanitizeRunReport", (results) => JSON.stringify(sanitizeRunReport({ results } as never))],
      ["the LogFn sink", (results) => {
        const calls: unknown[] = [];
        const logfn = { info: (...a: unknown[]) => calls.push(a), warn: (...a: unknown[]) => calls.push(a), error: (...a: unknown[]) => calls.push(a), debug: (...a: unknown[]) => calls.push(a), child: () => logfn };
        const reporter = logfnReporter(logfn as unknown as LogFnClient);
        reporter.onStart({ info: { name: "c" } } as never, { environment: "e" } as never);
        reporter.onComplete({ duration: 1, summary: { total: 2 }, results } as never);
        return JSON.stringify(calls);
      }],
    ];
    const cases = losses.flatMap(([loss, build]) => sinks.flatMap(([sink, run]) => (["own result", "sibling"] as const).map((whose) => [loss, sink, whose, build, run] as const)));
    it.each(cases)("%s in %s: the %s's name, path and error are withheld", (_loss, _sink, whose, build, run) => {
      const out = run([build(), sibling()]);
      expect(out).not.toContain(V);
      const result = JSON.parse(out) as unknown;
      // Each of the three fields is gone from the result whose text could echo the lost value: no "echo" and no "p/" survive.
      const text = JSON.stringify(whose === "own result" ? (Array.isArray(result) ? result : (result as { results: unknown[] }).results[0]) : result);
      expect(text).not.toContain("echo ");
      expect(text).not.toContain("p/");
    });
  });

  describe("structured-url-credential-provenance: every matrix value, not only the last, gets the spanning readings", () => {
    const shapes: Array<[string, string]> = [
      ["userinfo after ;next=%2F;mode=1", `/x;next=%2F;mode=1/u:${V}@other.example.test/t`],
      ["userinfo after ;a=1;next=%2F", `/x;a=1;next=%2F/u:${V}@other.example.test/t`],
      ["a query after ;next=%2F;mode=1", `/x;next=%2F;mode=1/safe.example.test/x%3Faccess_token%3D${V}`],
      ["a query after ;a=1;next=%2F", `/x;a=1;next=%2F/safe.example.test/x%3Faccess_token%3D${V}`],
      ["a fragment after ;next=%2F;mode=1", `/x;next=%2F;mode=1/safe.example.test/x%23access_token%3D${V}`],
      ["a fragment after ;a=1;next=%2F", `/x;a=1;next=%2F/safe.example.test/x%23access_token%3D${V}`],
    ];
    const positions: Array<[string, (url: string) => Record<string, unknown>]> = [
      ["request.url", (url) => ({ ...base(), request: { method: "GET", url, headers: {} } })],
      ["the result url", (url) => ({ name: "a", status: "passed", url })],
      ["a response Location", (url) => ({ ...base(), response: { status: 302, headers: { location: url }, body: "" } })],
      ["a hop location", (url) => ({ ...base(), response: { status: 200, headers: {}, body: "", redirects: [{ status: 302, url: "https://h.example.test/", location: url }] } })],
    ];
    const cases = shapes.flatMap(([shape, path]) => positions.map(([position, build]) => [shape, position, path, build] as const));
    it.each(cases)("%s in %s: masked and captured for the sibling", (_shape, _position, path, build) => {
      const out = report(build(`https://h.example.test${path}`));
      expect(JSON.stringify(out)).not.toContain(V);
      expect(out.results[1].error).toBe(`echo ${REDACTED}`);
    });
    it("keeps the outer matrix parameter after the nested URL it masks", () => {
      expect(redactUrl(`https://h.example.test/x;next=%2F;mode=1/u:${V}@other.example.test/t`)).toBe("https://h.example.test/x;next=%2F%2Fother.example.test%2Ft;mode=1");
    });
    it("guard: an encoded slash in an earlier matrix value with nothing to mask stays as written and complete", () => {
      const registry = createCredentialRegistry();
      expect(() => registry.collectRequest({ url: "https://h.example.test/x;a=%2F;b=1/safe/path" })).not.toThrow();
      expect(redactUrl("https://h.example.test/x;a=%2F;b=1/safe/path")).toBe("https://h.example.test/x;a=%2F;b=1/safe/path");
    });
    it("stays linear over a run of distinct scheme values before userinfo", () => {
      const path = (n: number) => `https://h.example.test/x${Array.from({ length: n }, (_, i) => `;a=s${i}:`).join("")}/u:p@other.example.test/t`;
      expect(fastest((n) => redactUrl(path(n)), 16_000) / fastest((n) => redactUrl(path(n)), 2_000)).toBeLessThan(24);
    });
  });

  describe("url-segment-parameter-scan-work: the segment parameter test is one linear pass", () => {
    it.each(["%3F", "%23"])("n x %s", (unit) => {
      const run = (n: number) => sanitizeRunReport({ results: [{ ...base(), request: { method: "GET", url: `https://h.example.test/${unit.repeat(n)}`, headers: {} } }] } as never);
      expect(fastest(run, 64_000) / fastest(run, 8_000)).toBeLessThan(24);
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: a start tag is recognized whatever its namespace prefix", () => {
    const prefixes: Array<[string, string]> = [["no prefix", ""], ["a short prefix", "ns:"], ["a 70-character prefix", `${"p".repeat(70)}:`], ["a non-ASCII prefix", "é:"]];
    const spaces: Array<[string, string]> = [["a space", " "], ["a tab", "\t"], ["a carriage return", "\r"], ["a line feed", "\n"]];
    const attributes: Array<[string, string]> = [["no attribute", ""], ["a quoted attribute holding >", 'hint="a>b"']];
    const cases = prefixes.flatMap(([prefix, p]) => spaces.flatMap(([space, s]) => attributes.map(([attribute, a]) => [prefix, space, attribute, `<${p}password${s}${a}>\n${V}\n</${p}password> tail`] as const)));
    it.each(cases)("%s, %s, %s: the content is masked", (_prefix, _space, _attribute, text) => {
      const out = redactText(text);
      expect(out).not.toContain(V);
      expect(redactText(out)).toBe(out);
    });
  });

  describe("structured-json-credential-capture and json-dropped-member-wrapping-work: owner parity, linear", () => {
    const dup = `{"k":"${V}","k":"safe"}`;
    const depths: Array<[string, (inner: string) => string]> = [["in the slot", (inner) => inner], ["two levels down", (inner) => `{"a":[1,${inner}]}`]];
    const cases = depths.flatMap(([depth, nest]) => [
      ["a two-element tuple", depth, `["access_token",${nest(dup)}]`, true] as const,
      ["a three-element array", depth, `["access_token",${nest(dup)},false]`, false] as const,
    ]);
    it.each(cases)("a duplicate in slot 1 of %s, %s: registered only for a [name, value] pair", (_array, _depth, body, expected) => {
      const out = report(json(body));
      expect(registered(out)).toBe(expected);
    });
    it("D nested objects with D duplicates under a pair value: linear", () => {
      const body = (n: number) => `{"name":"access_token","value":${'{"a":'.repeat(n)}{${Array.from({ length: n }, () => '"k":"s"').join(",")}}${"}".repeat(n)}}`;
      const run = (n: number) => safe(() => createCredentialRegistry().collectRequest({ url: "https://h.example.test/", headers: { "content-type": "application/json" }, body: body(n) }));
      expect(fastest(run, 4_000) / fastest(run, 1_000)).toBeLessThan(10);
    });
  });

  describe("redirect-target-encoded-segment-rewrite: a span maps to exactly the escapes that encode it", () => {
    const S = "test secret/value";
    const enc = (text: string) => Array.from(text, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
    const registry = createCredentialRegistry();
    registry.add(S);
    it.each([
      ["starts inside an escape run", `/a/%41${enc("test secret")}/value/tail`, `/a/%41${REDACTED}/tail`],
      ["ends inside an escape run", `/a/${enc("test secret")}/valu%65%42/tail`, `/a/${REDACTED}%42/tail`],
      ["crosses literal boundaries", `/a/%41te%73t%20secret/value%42`, `/a/%41${REDACTED}%42`],
      ["follows a multi-byte character", `/a/%C3%A9${enc("test secret")}/value`, `/a/%C3%A9${REDACTED}`],
      ["sits at the run's edges", `/a/${enc("test secret")}/value`, `/a/${REDACTED}`],
    ])("%s", (_label, path, expected) => {
      expect(redactUrl(`https://h.example.test${path}`, { registry })).toBe(`https://h.example.test${expected}`);
    });
  });
});

function safe(work: () => void): void {
  try {
    work();
  } catch {
    // An incomplete source throws by contract; only the time matters here.
  }
}
