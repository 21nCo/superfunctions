/**
 * Families inherited from API-41 (PR #507 at 3f9b376) and fixed in this slice: an XML element's span read by one
 * tokenizer, shared JSON objects walked under the capture gate's own policy, and the nested-host comparison only for a
 * host the URL parser reads. Fake values are assembled at runtime, so no committed literal has a detector's shape.
 */
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REDACTED, createCredentialRegistry, redactBody, redactHeaders, redactJsonValue, redactText, redactUrl } from "../src/index.js";
import { WITHHELD, contextOf, finalUrl, headerValue, readHeaderMap, redactBodyIn, redactHeaderMap, redactTextIn, urlIn, walkJson, type RedactionOptions } from "../src/redact.js";
import { View } from "../src/redact-text.js";
import { isFormBody } from "../src/redact-syntax.js";

/** Every row is synchronous, so yield one macrotask after each: the worker then answers its throttled RPC task updates
 * before vitest's 60 s RPC timeout, however long this file runs on a loaded machine. */
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

type CredentialRegistry = ReturnType<typeof createCredentialRegistry>;
/** A report sanitized with its own registry, kept on the output (not enumerable) so capture is checked where the output withholds. */
const withRegistry = (run: (registry: CredentialRegistry) => object): object => {
  const registry = createCredentialRegistry();
  return Object.defineProperty(run(registry), "registry", { value: registry });
};
type Loose = Record<string, any>;
/** text with only its first from replaced (a mixed spelling on purpose), without a pattern a sanitizer check reads as incomplete escaping. */
const replaceFirst = (text: string, from: string, to: string): string => {
  const at = text.indexOf(from);
  return at < 0 ? text : text.slice(0, at) + to + text.slice(at + from.length);
};
const isObject = (value: unknown): value is Loose => value !== null && typeof value === "object";
/**
 * The engine driven as a run report drives it (the report boundary itself moved to API-70): every result's URLs,
 * headers, bodies and members are collected into one registry, then each field is emitted by its engine pass. A
 * source the engine reports incomplete (a collector throws, a header map that is not all text, a hop without its URL
 * or Location) withholds the caller text of every result.
 */
function engineReport(report: Loose, options: RedactionOptions = {}): Loose {
  const ctx = contextOf(options);
  let lost = false;
  const attempt = (work: () => unknown): void => {
    try {
      work();
    } catch {
      lost = true;
    }
  };
  const fields = (headers: unknown): Array<[string, string]> => {
    const map = readHeaderMap(headers);
    if (!map.complete) lost = true;
    return map.headers;
  };
  const results: Loose[] = report.results ?? [];
  const exchanges = results.map((result) => {
    const { request, response } = result;
    const requestUrl: string | undefined = typeof request?.url === "string" ? request.url : typeof result.url === "string" ? result.url : undefined;
    const [requestFields, responseFields] = [request && fields(request.headers ?? {}), response && fields(response.headers)];
    const redirects: Loose[] = response?.redirects ?? [];
    if (redirects.some((hop) => typeof hop.url !== "string" || typeof hop.location !== "string")) lost = true;
    if (typeof result.url === "string") attempt(() => ctx.registry.collectRequest({ url: result.url }));
    if (request) attempt(() => ctx.registry.collectRequest({ ...request, url: requestUrl, headers: requestFields }));
    if (response) attempt(() => ctx.registry.collectResponse({ ...response, headers: responseFields, url: requestUrl }));
    for (const [key, value] of Object.entries(result)) if (!["url", "request", "response"].includes(key)) attempt(() => ctx.registry.collectResponse({ body: [value] }));
    return { requestUrl, requestFields: requestFields ?? [], responseFields: responseFields ?? [], redirects };
  });
  for (const [key, value] of Object.entries(report)) if (key !== "results") attempt(() => ctx.registry.collectResponse({ body: [value] }));
  const text = (value: unknown): unknown =>
    lost ? WITHHELD : typeof value === "string" ? redactTextIn(value, ctx) : ctx.registry.has(value) ? REDACTED : isObject(value) ? walkJson(value, ctx) : value;
  const members = (item: unknown): unknown => (isObject(item) && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).map(([key, value]) => [key, typeof value === "boolean" ? value : text(value)])) : text(item));
  const url = (value: unknown, base?: string): unknown => (lost ? WITHHELD : typeof value === "string" ? urlIn(value, ctx, base) : text(value));
  const body = (value: unknown, pairs: Array<[string, string]>): unknown => (lost ? WITHHELD : typeof value === "string" ? redactBodyIn(value, ctx, headerValue(pairs, "content-type")) : text(value));
  const headers = (pairs: Array<[string, string]>, base: string | undefined): Loose => (lost ? Object.fromEntries(pairs.map(([name]) => [name, WITHHELD])) : redactHeaderMap(pairs, ctx, base));
  const emitted = results.map((result, index) => {
    const { requestUrl, requestFields, responseFields, redirects } = exchanges[index];
    const out: Loose = {};
    for (const [key, value] of Object.entries(result)) {
      if (key === "status" || key === "duration") out[key] = value;
      else if (key === "url") out.url = url(value);
      else if (Array.isArray(value)) out[key] = value.map(members);
      else if (key === "request") out.request = { ...value, url: url(value.url), headers: headers(requestFields, requestUrl), ...(value.body === undefined ? {} : { body: body(value.body, requestFields) }) };
      else if (key === "response") {
        const hops = redirects.map((hop) => ({ ...hop, url: url(hop.url), location: lost ? WITHHELD : url(hop.location, hop.url) }));
        out.response = { ...value, headers: headers(responseFields, finalUrl(requestUrl, redirects)), body: body(value.body, responseFields), ...("redirects" in value ? { redirects: hops } : {}) };
      } else out[key] = text(value);
    }
    return out;
  });
  return { ...Object.fromEntries(Object.entries(report).filter(([key]) => key !== "results").map(([key, value]) => [key, text(value)])), results: emitted };
}
const engineResult = (result: Loose, options: RedactionOptions = {}): Loose => engineReport({ results: [result] }, options).results[0];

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
    const out = engineResult(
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
    [`https://h.example.test/a/next=HTTPS://${replaceFirst(HOST, "T", "%54")}/x`, `https://h.example.test/a/next=HTTPS://${REDACTED}/x`],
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

  it("records every text leaf of a strong credential container, plain words too (the emitter masks them all; round 11)", () => {
    const leaf = ["test", "auth", "value"].join("!");
    const registry = createCredentialRegistry();
    registry.collectResponse({ body: JSON.stringify({ access_token: { value: leaf, type: "testplainword", note: "description" } }) });
    expect(registry.scrub(`echo ${leaf}`)).toBe(`echo ${REDACTED}`);
    expect(registry.scrub("a testplainword description")).toBe(`a ${REDACTED} ${REDACTED}`);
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
  const echoed = (result: unknown): string => JSON.stringify(engineResult(result as never));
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
    expect((engineResult(get(url) as never) as { request: { url: string } }).request.url).toBe(url);
  });

  it("never registers URL syntax while collecting diagnostics (the URL is collected structurally)", () => {
    const url = `https://h.example.test/token=https://u:${V}@o.example.test/cb`;
    const out = engineResult({ name: "n", status: "failed", url, response: { status: 200, headers: {}, body: `echo ${V}` }, assertions: [{ name: "echo", passed: false, actual: V }] } as never) as { url: string };
    // Architecture reset (local round 15): each segment of a cut tail is masked on its own, so the target keeps its segments.
    expect(out.url).toBe(`https://h.example.test/token=${REDACTED}//${REDACTED}/${REDACTED}`);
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

  it("reads the readable pairs after a malformed one (header-map-incomplete-sibling-capture)", () => {
    const report = engineReport({ results: [
      { name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} }, response: { status: 200, headers: [[], ["authorization", `Bearer ${V}`]], body: "" } },
      { name: "b", status: "error", error: `echo ${V}`, request: { method: "GET", url: "https://h.example.test/", headers: {} } },
    ] } as never);
    expect(JSON.stringify(report)).not.toContain(V);
  });

  it("resolves fragment-only hops without a URL in linear work (redirect-resolution-repeated-base-work)", () => {
    const time = (n: number) => {
      const redirects = Array.from({ length: n }, () => ({ status: 302, location: "#f" }));
      const started = performance.now();
      engineResult({ name: "r", status: "passed", request: { method: "GET", url: `https://h.example.test/${"a".repeat(n * 5)}`, headers: {} }, response: { status: 200, headers: {}, body: "", redirects } } as never);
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
    withRegistry((registry) => engineReport({ ...extra, results: [result, sibling] } as never, { registry })) as unknown as { results: Array<Record<string, any>> };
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
      expect(redactUrl(`https://h.example.test/a;next=https://u%2F${V}%40o.example.test/x`)).toBe(`https://h.example.test/a;next=${REDACTED}//${REDACTED}/${REDACTED}`);
      // Round 14 (redirect-target-encoded-segment-rewrite): a scheme-relative one the parser reads loses only its userinfo, in place.
      expect(redactUrl(`https://h.example.test/a;next=//u:${V}@o.example.test/x`)).toBe("https://h.example.test/a;next=//o.example.test/x");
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
          engineResult({ name: "r", status: "error", url, error: `failed ${url}`, request: { method: "GET", url, headers: {} } } as never);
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
        const out = engineReport({ results: [{ ...base(), status: "failed", assertions: [{ passed: false, [place]: { client_secret: [leaf] } }] }, { ...sibling, error: `echo ${digits}` }] } as never) as unknown as { results: Array<Record<string, any>> };
        expect(out.results[1].error).toBe(`echo ${REDACTED}`);
      }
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
    withRegistry((registry) => engineReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as { results: Array<Record<string, any>> };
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
    withRegistry((registry) => engineReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as Record<string, string> } });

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
    withRegistry((registry) => engineReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
  const base = () => ({ name: "a", status: "passed", request: { method: "GET", url: "https://h.example.test/", headers: {} as Record<string, string> } });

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
          engineResult({ name: "r", status: "error", url, error: `failed ${url}`, request: { method: "GET", url, headers: {} } } as never);
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      time(100);
      // Eight times the input: linear work gives about 8.
      expect(time(2000) / time(250)).toBeLessThan(24);
    }, 60_000);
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
    withRegistry((registry) => engineReport({ ...extra, results: [result, sibling(echo)] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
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
      // Architecture reset (local round 15): a mask keeps the separators it covers, so each of the value's segments is masked on its own.
      expect(out).toBe(`${head}${S.split("/").map(() => REDACTED).join("/")}${tail}`);
      expect(new URL(out, base).host).toBe(new URL(location, base).host);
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
    withRegistry((registry) => engineReport({ ...extra, results: [result, sibling()] } as never, { registry })) as unknown as Record<string, any> & { results: Array<Record<string, any>> };
  const json = (body: string) => ({ ...base(), request: { method: "POST", url: "https://h.example.test/t", headers: { "content-type": "application/json" }, body } });
  const registered = (out: object): boolean => (out as { registry: CredentialRegistry }).registry.scrub(`echo ${V}`) === `echo ${REDACTED}`;
  /** The fastest of three runs of work at size n, in ms (load only adds time). */
  const fastest = (work: (n: number) => void, n: number): number => Math.max(0.05, Math.min(...[0, 1, 2].map(() => { const t = performance.now(); work(n); return performance.now() - t; })));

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
      // Round 14: the userinfo is removed in place, so every segment (;mode=1 too) stays where it was.
      expect(redactUrl(`https://h.example.test/x;next=%2F;mode=1/u:${V}@other.example.test/t`)).toBe("https://h.example.test/x;next=%2F;mode=1/other.example.test/t");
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
      const run = (n: number) => engineReport({ results: [{ ...base(), request: { method: "GET", url: `https://h.example.test/${unit.repeat(n)}`, headers: {} } }] } as never);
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
      expect(fastest(run, 8_000) / fastest(run, 1_000)).toBeLessThan(24);
    });
  });

  describe("redirect-target-encoded-segment-rewrite: a span maps to exactly the escapes that encode it", () => {
    const S = "test secret/value";
    const enc = (text: string) => Array.from(text, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
    const registry = createCredentialRegistry();
    registry.add(S);
    it.each([
      // Architecture reset (local round 15): the mask keeps the / inside the value, so the path keeps its segments.
      ["starts inside an escape run", `/a/%41${enc("test secret")}/value/tail`, `/a/%41${REDACTED}/${REDACTED}/tail`],
      ["ends inside an escape run", `/a/${enc("test secret")}/valu%65%42/tail`, `/a/${REDACTED}/${REDACTED}%42/tail`],
      ["crosses literal boundaries", `/a/%41te%73t%20secret/value%42`, `/a/%41${REDACTED}/${REDACTED}%42`],
      ["follows a multi-byte character", `/a/%C3%A9${enc("test secret")}/value`, `/a/%C3%A9${REDACTED}/${REDACTED}`],
      ["sits at the run's edges", `/a/${enc("test secret")}/value`, `/a/${REDACTED}/${REDACTED}`],
    ])("%s", (_label, path, expected) => {
      expect(redactUrl(`https://h.example.test${path}`, { registry })).toBe(`https://h.example.test${expected}`);
    });
  });
});

/**
 * Local review round 9 (engine families kept by API-60 after the report boundary moved to API-70): one table per shared
 * invariant, each over the engine entry points.
 */
describe("local review round 9: shared invariants", () => {
  const V = fake("round", "nine", "0009");
  const fastest = (work: (n: number) => void, n: number): number => Math.max(0.05, Math.min(...[0, 1, 2].map(() => { const t = performance.now(); work(n); return performance.now() - t; })));

  describe("structured-url-credential-provenance: every nested reading compares its host as the explicit https: form does", () => {
    const host = `${V}.example`;
    const registry = createCredentialRegistry();
    registry.add(host);
    const spellings: Array<[string, string]> = [
      ["lower case", host],
      ["upper case", host.toUpperCase()],
      ["mixed case", host.replace("round", "RoUnD")],
      ["percent-encoded upper case", replaceFirst(host.toUpperCase(), "T", "%54")],
    ];
    const forms: Array<[string, (h: string) => string]> = [
      ["an explicit scheme (control)", (h) => `/a;next=https://${h}/x`],
      ["a scheme-relative matrix value", (h) => `/a;next=//${h}/x`],
      ["a matrix value after %2F;mode=1", (h) => `/a;next=%2F;mode=1/${h}/x`],
      ["a keyed head after /%2F", (h) => `/a/next=/%2F${h}/x`],
      ["a keyed head after %5C/", (h) => `/a/next=%5C/${h}/x`],
      ["a scheme then a later matrix parameter", (h) => `/a;next=https:;m=1//${h}/x`],
      ["encoded slashes in the value", (h) => `/a/next=%2F%2F${h}/x`],
      ["a leading space before //", (h) => `/a;next=%20//${h}/x`],
    ];
    const cases = forms.flatMap(([form, path]) => spellings.map(([spelling, h]) => [form, spelling, path(h)] as const));

    it.each(cases)("%s, %s: the host is masked and the path after it kept", (_form, _spelling, path) => {
      const out = redactUrl(`https://h.example.test${path}`, { registry });
      expect(out.toLowerCase()).not.toContain(V);
      expect(out.toLowerCase()).not.toContain("%54est");
      expect(out.endsWith("/x")).toBe(true);
    });

    it("keeps the written port of a scheme-relative host", () => {
      expect(redactUrl(`https://h.example.test/a/next=//${host.toUpperCase()}:8443/x?q=1`, { registry })).toBe(`https://h.example.test/a/next=//${REDACTED}:8443/x?q=1`);
    });

    it.each(forms)("guard: %s with an unknown host stays as written", (_form, path) => {
      expect(redactUrl(`https://h.example.test${path("safe.example.test")}`, { registry })).toBe(`https://h.example.test${path("safe.example.test")}`);
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: a qualified start tag is a tag whatever its prefix spells", () => {
    const prefixes: Array<[string, string]> = [["no prefix", ""], ["ns:", "ns:"], ["token:", "token:"], ["password:", "password:"], ["a 70-character prefix", `${"p".repeat(70)}:`], ["a non-ASCII prefix", "é:"]];
    const attributes: Array<[string, string]> = [["no attribute", ""], ["a quoted attribute holding >", ' hint="a>b"'], ["whitespace", "\t"]];
    const contents: Array<[string, (value: string) => string]> = [["inline", (value) => value], ["multiline", (value) => `\n${value}\n`]];
    const cases = prefixes.flatMap(([prefix, p]) => attributes.flatMap(([attribute, a]) => contents.map(([content, wrap]) => [prefix, attribute, content, `<${p}password${a}>${wrap(V)}</${p}password> tail`] as const)));

    it.each(cases)("%s, %s, %s content: masked, stable, and the text after the element kept", (_prefix, _attribute, _content, text) => {
      const out = redactText(text);
      expect(out).not.toContain(V);
      expect(redactText(out)).toBe(out);
      expect(out.endsWith("password> tail")).toBe(true);
    });
  });

  describe("redirect-target-encoded-segment-rewrite: the offset map decodes exactly as percentDecode does", () => {
    const sequences: Array<[string, string]> = [
      ["a valid 2-byte sequence", "%C3%A9"],
      ["a valid 3-byte sequence", "%E2%82%AC"],
      ["a valid 4-byte sequence", "%F0%9F%98%80"],
      ["a truncated 3-byte sequence", "%E2%82"],
      ["a truncated 4-byte sequence", "%F0%9F%98"],
      ["a truncated sequence before an ASCII escape", "%E2%82%41"],
      ["an overlong sequence", "%C0%AF"],
      ["a lone continuation byte", "%80"],
      ["lower-case escapes", "%e2%82%ac"],
    ];
    const positions: Array<[string, (path: string, registry: CredentialRegistry) => string]> = [
      ["a URL path", (path, registry) => redactUrl(`https://h.example.test${path}`, { registry }).slice("https://h.example.test".length)],
      ["a relative Location", (path, registry) => redactHeaders({ location: path }, { registry, base: "https://h.example.test/a/" }).location],
    ];
    const cases = sequences.flatMap(([label, sequence]) => positions.map(([position, run]) => [label, position, sequence, run] as const));

    it.each(cases)("%s in %s: masked, every other escape as written", (_label, _position, sequence, run) => {
      const written = `test-${sequence}-value`;
      const registry = createCredentialRegistry();
      registry.add(decodeURIComponentLoose(written));
      expect(run(`/a%2Fb/${written}/tail%2F`, registry)).toBe(`/a%2Fb/${REDACTED}/tail%2F`);
    });
  });

  describe("url-segment-parameter-scan-work: a path's matrix values are read in linear work", () => {
    const paths: Array<[string, (n: number) => string]> = [
      ["n values then a literal segment", (n) => `/x${";a=q".repeat(n)}/${"b".repeat(n)}`],
      ["n values then an escaped segment", (n) => `/x${";a=q".repeat(n)}/${"%62".repeat(n)}`],
      ["n empty values then a literal segment", (n) => `/x${";a=".repeat(n)}/${"b".repeat(n)}`],
      ["n empty values then empty segments", (n) => `/x${";a=".repeat(n)}${"/".repeat(n)}b`],
    ];
    const runs: Array<[string, (url: string) => void]> = [
      ["emitted", (url) => void redactUrl(url)],
      ["collected", (url) => safe(() => createCredentialRegistry().collectRequest({ url }))],
    ];
    const cases = paths.flatMap(([label, path]) => runs.map(([mode, run]) => [label, mode, path, run] as const));

    it.each(cases)("%s, %s", (_label, _mode, path, run) => {
      const work = (n: number) => run(`https://h.example.test${path(n)}`);
      expect(fastest(work, 16_000) / fastest(work, 2_000)).toBeLessThan(24);
    }, 60_000);

    it("keeps the spanning readings: a matrix value among many still masks its nested URL's credential", () => {
      const out = redactUrl(`https://h.example.test/x${";a=q".repeat(50)};next=//safe.example.test/x%3Faccess_token%3D${V}`);
      expect(out).not.toContain(V);
      expect(out).toContain("safe.example.test");
    });
  });

  describe("xml-element-per-tag-rescan: adjacent elements are read in one forward pass", () => {
    const elements: Array<[string, string, string]> = [
      ["plain", "<password>", "</password>"],
      ["with an attribute", "<password a='1'>", "</password>"],
      ["namespaced", "<ns:password>", "</ns:password>"],
    ];

    it.each(elements)("%s: linear, and each element's content masked", (_label, open, close) => {
      const work = (n: number) => void redactText(`${open}masked${close}`.repeat(n));
      expect(fastest(work, 8_000) / fastest(work, 1_000)).toBeLessThan(24);
      expect(redactText(`${open}${V}${close}`.repeat(3))).toBe(`${open}${REDACTED}${close}`.repeat(3));
    }, 60_000);
  });
});

describe("local review round 10: shared invariants", () => {
  const V = fake("round", "ten", "0010");
  const W = fake("round", "ten", "member");
  const fastest = (work: (n: number) => void, n: number): number => Math.max(0.05, Math.min(...[0, 1, 2].map(() => { const t = performance.now(); work(n); return performance.now() - t; })));

  describe("structured-url-credential-provenance: every host the parser selects is compared against the run registry", () => {
    const unicode = fake("crédential", "ten");
    const punycode = new URL(`https://${unicode}/`).hostname;
    const registry = createCredentialRegistry();
    registry.add(V);
    registry.add(unicode);
    const spellings: Array<[string, string]> = [
      ["lower case", V],
      ["upper case", V.toUpperCase()],
      ["mixed case", V.replace("round", "RoUnD")],
      ["Unicode", unicode],
      ["Punycode", punycode],
    ];
    const hop = "https://h.example.test/a/b/c";
    const location = (ref: string): string => redactHeaders({ location: ref }, { registry, base: hop }).location;
    const url = (path: string): string => redactUrl(`https://h.example.test${path}`, { registry });
    const nested = (h: string, extra: boolean) => `https%3A%2F%2F${h}%2Fy${extra ? `%3Faccess_token%3D${W}` : ""}`;
    const forms: Array<[string, (h: string, extra: boolean) => string]> = [
      ["/// Location", (h, extra) => location(`///${h}/x${extra ? `?access_token=${W}` : ""}`)],
      ["/\\/ Location", (h, extra) => location(`/\\/${h}/x${extra ? `?access_token=${W}` : ""}`)],
      ["\\\\\\ Location", (h, extra) => location(`\\\\\\${h}/x${extra ? `?access_token=${W}` : ""}`)],
      ["// Location", (h, extra) => location(`//${h}/x${extra ? `?access_token=${W}` : ""}`)],
      ["an encoded URL segment", (h, extra) => url(`/a/${nested(h, extra)}`)],
      ["a segment's encoded query", (h, extra) => url(`/a/b%3Fnext%3D${nested(h, extra)}`)],
      ["a segment's encoded fragment", (h, extra) => url(`/a/b%23next%3D${nested(h, extra)}`)],
      ["a keyed tail", (h, extra) => url(`/a/next=https:/safe.example.test/x%3Fnext%3D${nested(h, extra)}`)],
      ["a matrix value", (h, extra) => url(`/a;next=https://safe.example.test/x%3Fnext%3D${nested(h, extra)}`)],
    ];
    const cases = forms.flatMap(([form, run]) => spellings.flatMap(([spelling, h]) => [false, true].map((extra) => [form, spelling, extra ? "another member masked" : "nothing else masked", h, extra, run] as const)));

    it.each(cases)("%s, %s host, %s: no spelling of the host is emitted", (_form, _spelling, _extra, h, extra, run) => {
      const out = run(h, extra).toLowerCase();
      for (const spelling of [V, unicode, punycode, W]) expect(out).not.toContain(spelling.toLowerCase());
    });

    it.each(forms)("guard: %s with an unknown host keeps it", (_form, run) => {
      expect(run("safe-host.example.test", false)).toContain("safe-host.example.test");
    });

    it("guard: a path segment is not a host, so the case-sensitive registry keeps another case of it", () => {
      expect(url(`/a/${V.toUpperCase()}/x`)).toBe(`https://h.example.test/a/${V.toUpperCase()}/x`);
    });
  });

  describe("url-registry-raw-decoded-span-union: matches as written and decoded are masked as their union", () => {
    const shapes: Array<[string, string[], string]> = [
      ["the shorter value is the written prefix of the longer decoded one", [["test", "auth"].join("-"), ["test", "auth", "token"].join("-")], "test-auth%2Dtoken"],
      ["overlapping values", [["test", "left", "mid"].join("-"), ["mid", "right", "value"].join("-")], "test-left-mid%2Dright-value"],
      ["a value nested in a longer one", [["test", "inner"].join("-"), ["pre", "test", "inner", "post"].join("-")], "pre-test-inner%2Dpost"],
    ];
    const positions: Array<[string, (piece: string, registry: CredentialRegistry) => string, (piece: string) => string]> = [
      ["a path segment", (p, registry) => redactUrl(`https://h.example.test/a%2Fb/${p}/tail%2F`, { registry }), (p) => `https://h.example.test/a%2Fb/${p}/tail%2F`],
      ["a Location path", (p, registry) => redactHeaders({ location: `../a%2Fb/${p}/tail%2F` }, { registry, base: "https://h.example.test/a/b/c" }).location, (p) => `../a%2Fb/${p}/tail%2F`],
      ["a query value", (p, registry) => redactUrl(`https://h.example.test/a?q=${p}&r=a%2Fb`, { registry }), (p) => `https://h.example.test/a?q=${p}&r=a%2Fb`],
      ["a fragment value", (p, registry) => redactUrl(`https://h.example.test/a#f=${p}&r=a%2Fb`, { registry }), (p) => `https://h.example.test/a#f=${p}&r=a%2Fb`],
      ["a form value", (p, registry) => redactBodyIn(`q=${p}&r=a%2Fb`, contextOf({ registry }), "application/x-www-form-urlencoded"), (p) => `q=${p}&r=a%2Fb`],
      ["a matrix value", (p, registry) => redactUrl(`https://h.example.test/x;m=${p};r=a%2Fb/tail`, { registry }), (p) => `https://h.example.test/x;m=${p};r=a%2Fb/tail`],
    ];
    const cases = shapes.flatMap(([shape, values, written]) => positions.map(([position, run, expected]) => [shape, position, values, written, run, expected] as const));

    it.each(cases)("%s in %s: the union is masked, every other byte as written", (_shape, _position, values, written, run, expected) => {
      const registry = createCredentialRegistry();
      for (const value of values) registry.add(value);
      expect(run(written, registry)).toBe(expected(REDACTED));
    });

    it.each(positions)("guard: %s with nothing registered stays as written", (_position, run, expected) => {
      expect(run("test-auth%2Dtoken", createCredentialRegistry())).toBe(expected("test-auth%2Dtoken"));
    });
  });

  describe("structured-json-credential-capture: capture and emission share one owner decision per path", () => {
    const containers: Array<[string, (inner: string) => string]> = [
      ["a strong member", (inner) => `{"access_token":{"${inner}":"${V}"}}`],
      ["a {name, value} pair", (inner) => `{"name":"access_token","value":{"${inner}":"${V}"}}`],
      ["a [name, value] tuple", (inner) => `["access_token",{"${inner}":"${V}"}]`],
    ];
    const inners = ["code", "state", "id", "note"];
    const sides: Array<[string, (registry: CredentialRegistry, body: string) => void]> = [
      ["request", (registry, body) => registry.collectRequest({ url: "https://h.example.test/x", headers: { "content-type": "application/json" }, body })],
      ["response", (registry, body) => registry.collectResponse({ url: "https://h.example.test/x", headers: { "content-type": "application/json" }, body })],
    ];
    const cases = containers.flatMap(([container, body]) => inners.flatMap((inner) => sides.map(([side, collect]) => [container, inner, side, body(inner), collect] as const)));

    it.each(cases)("%s holding %s, in a %s: the value the emitter masks is registered", (_container, _inner, _side, body, collect) => {
      const registry = createCredentialRegistry();
      safe(() => collect(registry, body));
      expect(registry.scrub(`echo ${V}`)).toBe(`echo ${REDACTED}`);
      expect(redactBodyIn(body, contextOf({ registry }), "application/json")).not.toContain(V);
    });

    const lengths = [10, 255, 300, 10_000];
    const members: Array<[string, (name: string) => string]> = [
      ["kept", (name) => `{"name":"${name}","value":"${V}"}`],
      ["dropped", (name) => `{"name":"${name}","value":"${V}","name":"label"}`],
    ];
    const named = members.flatMap(([member, body]) => lengths.map((length) => [member, length, body(`${"x".repeat(length - 6)}_token`)] as const));

    it.each(named)("a %s pair name of %i characters is classified with the walker's rule", (_member, _length, body) => {
      const registry = createCredentialRegistry();
      safe(() => registry.collectResponse({ headers: { "content-type": "application/json" }, body }));
      expect(registry.scrub(`echo ${V}`)).toBe(`echo ${REDACTED}`);
      expect(redactBodyIn(body, contextOf({ registry }), "application/json")).not.toContain(V);
    });

    it("guard: a response's weak member outside any credential container stays unregistered", () => {
      const registry = createCredentialRegistry();
      safe(() => registry.collectResponse({ headers: { "content-type": "application/json" }, body: `{"result":{"code":"${V}"}}` }));
      expect(registry.scrub(`echo ${V}`)).toBe(`echo ${V}`);
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: a start tag is classified from its real '<' whatever its name length", () => {
    const lengths = [1, 64, 300, 10_000];
    const prefixes = lengths.flatMap((length) => [[`a ${length}-character prefix`, length, "p".repeat(length)] as const, [`a ${length}-character prefix ending in a credential word`, length, `${"p".repeat(Math.max(0, length - 5))}token`] as const]);
    const contents: Array<[string, string]> = [["?", `test?${V}`], ["#", `test#${V}`], ["//", `//h.example.test/${V}`], ["plain", V]];
    const attributes: Array<[string, string]> = [["no attribute", ""], ["a quoted attribute holding >", ' hint="a>b"'], ["a tab", "\t"]];
    const cases = prefixes.flatMap(([prefix, length, p]) => contents.flatMap(([content, c]) => attributes.map(([attribute, a]) => [prefix, content, attribute, length, `<${p}:password${a}>\n${c}\n</${p}:password> tail`] as const)));

    it.each(cases)("%s, content with %s, %s: masked through its close or fails closed", (_prefix, _content, _attribute, length, text) => {
      const out = redactText(text);
      expect(out).not.toContain(V);
      expect(redactText(out)).toBe(out);
      if (length <= 64) expect(out.endsWith("password> tail")).toBe(true);
    });

    it("takes precedence over a coincident URL token on one line", () => {
      expect(redactText(`<ns:password>test?${V}</ns:password> and https://h.example.test/?token=${W}`)).toBe(`<ns:password>${REDACTED}</ns:password> and https://h.example.test/?token=${REDACTED}`);
    });
  });

  describe("xml-element-per-tag-rescan: every per-element read stays in the element's own tag window", () => {
    const shapes: Array<[string, string]> = [
      ["a single-quoted >", "<password a='a>b'>x</password>"],
      ["a double-quoted >", '<password a="a>b">x</password>'],
      ["a long unquoted attribute", `<password a=${"u".repeat(200)}>x</password>`],
      ["a long single-quoted attribute", `<password a='${"s".repeat(200)}'>x</password>`],
      ["a long double-quoted attribute", `<password a="${"d".repeat(200)}">x</password>`],
      ["no attribute", "<password>x</password>"],
    ];

    it.each(shapes)("%s, repeated: linear", (_label, element) => {
      const work = (n: number) => void redactText(element.repeat(n));
      expect(fastest(work, 8_000) / fastest(work, 1_000)).toBeLessThan(24);
    }, 60_000);
  });
});

describe("local review round 11: shared invariants", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const quickest = (work: (n: number) => void, n: number): number => Math.max(0.05, Math.min(...[0, 1, 2].map(() => { const t = performance.now(); work(n); return performance.now() - t; })));

  describe("structured-url-credential-provenance: a special scheme then any run of / and \\ is read for its host at every nested position", () => {
    const host = word("test", "crédential", "host");
    const puny = new URL(`https://${host}`).hostname;
    const spellings: Array<[string, string]> = [["lower", host], ["UPPER", host.toUpperCase()], ["Unicode", host.replace("test", "tést")], ["Punycode", puny.toUpperCase()]];
    const registry = registryOf(host, host.replace("test", "tést"));
    const forbidden = (out: string): string[] =>
      [host, puny, host.replace("test", "tést"), new URL(`https://${host.replace("test", "tést")}`).hostname, "cr%C3%A9dential", "CR%C3%89DENTIAL", "t%C3%A9st", "T%C3%89ST"].filter((item) => out.toLowerCase().includes(item.toLowerCase()));
    const encode = (text: string): string => text.replace(/:/g, "%3A").replace(/\//g, "%2F").replace(/\\/g, "%5C");
    const positions: Array<[string, (lead: string, h: string) => string | undefined]> = [
      ["whole segment", (lead, h) => (lead.startsWith("/") ? undefined : `/a/${lead}${h}/keep-after`)],
      ["encoded whole segment", (lead, h) => `/a/${encode(lead)}${h}/keep-after`],
      ["segment query value", (lead, h) => `/a/x%3Fq%3D${encode(lead)}${h}/keep-after`],
      ["matrix value", (lead, h) => `/a/x;next=${encode(lead)}${h};m=1/keep-after`],
    ];
    const cases = ["https:", "https:/", "https:\\", "https://", "http:/", "//"].flatMap((lead) => spellings.flatMap(([spelling, h]) => positions.map(([position, make]): [string, string, string, string | undefined] => [lead, spelling, position, make(lead, h)])));

    it.each(cases.filter((item) => item[3] !== undefined))("%s %s host in a %s: no spelling of the host is emitted", (_lead, _spelling, _position, path) => {
      for (const out of [redactUrl(`https://h.example.test${path}`, { registry }), redactUrl(path!, { registry, base: "https://h.example.test/z/" })]) {
        expect(forbidden(out)).toEqual([]);
        expect(out).toContain("keep-after");
      }
    });

    it("guard: an unknown host in any of these positions stays as written", () => {
      for (const path of ["/a/https%3Asafe.example.test/x", "/a/https:safe.example.test/x", "/a/x;next=https%3A%5Csafe.example.test;m=1/t"]) expect(redactUrl(`https://h.example.test${path}`, { registry })).toBe(`https://h.example.test${path}`);
    });
  });

  describe("url-registry-raw-decoded-span-union: a component's matches are read before any nested pass replaces text in it", () => {
    const inner = word("test", "inner", "value");
    const forms: Array<[string, (value: string, registry: CredentialRegistry) => string]> = [
      ["query value", (value, registry) => redactUrl(`https://h.example.test/x?q=${value}&r=keep-after`, { registry })],
      ["Location query value", (value, registry) => redactUrl(`/x?q=${value}&r=keep-after`, { registry, base: "https://h.example.test/a/" })],
      ["form value", (value, registry) => redactBodyIn(`q=${value}&r=keep-after`, contextOf({ registry }), "application/x-www-form-urlencoded")],
      ["fragment value", (value, registry) => redactUrl(`https://h.example.test/x#q=${value}&r=keep-after`, { registry })],
      ["matrix value", (value, registry) => redactUrl(`https://h.example.test/x;m=${value.replace(/[;/]/g, (c) => encodeURIComponent(c))};r=1/keep-after`, { registry })],
      ["path segment", (value, registry) => redactUrl(`https://h.example.test/x/${value}/keep-after`, { registry })],
      ["nested URL's query value", (value, registry) => redactUrl(`https://h.example.test/x?next=${encodeURIComponent(`/cb?q=${value}`)}&r=keep-after`, { registry })],
    ];
    const cases = ["=", ":", ";", "&"].flatMap((separator) =>
      [true, false].flatMap((innerKnown) =>
        (["written", "inner encoded", "separator encoded"] as const).flatMap((spelling) =>
          forms.map(([form, run]): [string, string, string, string, boolean, (value: string, registry: CredentialRegistry) => string] => [form, separator, spelling, innerKnown ? "inner registered" : "outer only", innerKnown, run]),
        ),
      ),
    );

    it.each(cases)("%s, separator %s, %s, %s: the outer value leaves no piece", (_form, separator, spelling, _label, innerKnown, run) => {
      const outer = `${word("test", "prefix")}${separator}${inner}`;
      const registry = innerKnown ? registryOf(inner, outer) : registryOf(outer);
      const written = spelling === "written" ? (separator === "&" ? replaceFirst(outer, "&", "%26") : outer) : spelling === "inner encoded" ? replaceFirst(replaceFirst(outer, "inner-", "inner%2D"), "&", "%26") : replaceFirst(outer, separator, encodeURIComponent(separator));
      const out = run(written, registry);
      expect(out).not.toContain("test-prefix");
      expect(out).not.toContain("test-inner");
      expect(out).toContain("keep-after");
    });

    it("guard: without a registered outer value the structure stays and only the inner value is masked", () => {
      expect(redactUrl(`https://h.example.test/x?q=test-prefix=${inner}&r=keep-after`, { registry: registryOf(inner) })).toBe(`https://h.example.test/x?q=test-prefix=${REDACTED}&r=keep-after`);
      expect(redactUrl(`https://h.example.test/x;m=test-prefix=${inner};r=1/keep-after`, { registry: registryOf(inner) })).toBe(`https://h.example.test/x;m=test-prefix=${REDACTED};r=1/keep-after`);
    });

    it("work stays linear with a union in every part", () => {
      const registry = registryOf(inner, `test-prefix=${inner}`, `test-prefix:${inner}`);
      const url = (n: number) => `https://h.example.test/x?${Array.from({ length: n }, (_, i) => `k${i}=test-prefix:test-inner%2Dvalue`).join("&")}`;
      const work = (n: number) => void redactUrl(url(n), { registry });
      quickest(work, 500);
      expect(quickest(work, 8_000) / quickest(work, 1_000)).toBeLessThan(24);
    }, 60_000);
  });

  describe("structured-json-credential-capture: what a strong ancestor masks is registered; the stateless emitter masks a dropped pair's value", () => {
    const values: Array<[string, unknown, string]> = [
      ["token-shaped", word("test", "shaped", "Value9"), word("test", "shaped", "Value9")],
      ["all-letter", "testonlyletters", "testonlyletters"],
      ["number", 12345678, "12345678"],
    ];
    const inners: Array<[string, (value: unknown) => unknown]> = [["code", (value) => ({ code: value })], ["state", (value) => ({ state: value })], ["x", (value) => ({ x: value })], ["none", (value) => value]];
    const containers: Array<[string, (inner: unknown) => unknown]> = [
      ["member", (inner) => ({ access_token: inner })],
      ["pair", (inner) => ({ name: "access_token", value: inner })],
      ["tuple", (inner) => ["access_token", inner]],
    ];
    const cases = containers.flatMap(([container, wrap]) => inners.flatMap(([inner, nest]) => values.flatMap(([shape, value, text]) => (["request", "response"] as const).map((side): [string, string, string, string, string, unknown] => [container, inner, shape, side, text, wrap(nest(value))]))));

    it.each(cases)("%s holding %s, %s value, %s: registered and masked", (_container, _inner, _shape, side, text, body) => {
      const registry = createCredentialRegistry();
      const json = JSON.stringify(body);
      if (side === "request") registry.collectRequest({ url: "https://h.example.test/x", body: json });
      else registry.collectResponse({ body: json });
      expect(registry.scrub(`echo ${text} end`)).toBe(`echo ${REDACTED} end`);
      expect(redactBodyIn(json, contextOf({ registry }), "application/json")).not.toContain(text);
    });

    const hidden = word("test", "hidden", "value");
    const dropped = [10, 300, 10_000].flatMap((length) =>
      (["pair object", "pair in array"] as const).flatMap((shape) =>
        (["stateless", "collected"] as const).map((mode): [string, number, string] => [shape, length, mode]),
      ),
    );

    it.each(dropped)("a dropped credential name in a %s (name length %i), %s: the value is never emitted", (shape, length, mode) => {
      const member = `{"name":"${"x".repeat(length)}_token","value":"${hidden}","name":"label"}`;
      const body = shape === "pair object" ? member : `[${member}]`;
      const registry = createCredentialRegistry();
      if (mode === "collected") registry.collectResponse({ body });
      const out = redactBodyIn(body, contextOf({ registry }), "application/json");
      expect(out).not.toContain(hidden);
      expect(out).toContain("label");
    });

    it("guard: a body without dropped members is emitted as before", () => {
      const body = JSON.stringify({ name: "label", value: "keep-this" });
      expect(JSON.parse(redactBodyIn(body, contextOf(), "application/json"))).toEqual({ name: "label", value: "keep-this" });
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: a URL token in a credential element never cancels its content mask", () => {
    const value = word("test", "xml", "value");
    const attributes = ["https://safe.test?x=1", "https://safe.test#f=1", "https://safe.test?x=a>b", "a>b", "plain"];
    const cases = attributes.flatMap((attribute) =>
      ['"', "'"].flatMap((quote) =>
        ["password", "ns:password"].flatMap((tag) => [value, `https://h.example.test/x?q=${value}`].map((content): [string, string, string, string] => [attribute, quote, tag, content])),
      ),
    );

    it.each(cases)("attribute %s in %s quotes on <%s>, content %s: masked through the close tag", (attribute, quote, tag, content) => {
      const out = redactText(`x <${tag} hint=${quote}${attribute}${quote}>${content}</${tag}> tail`);
      expect(out).not.toContain(value);
      expect(out).toContain("tail");
      expect(out.startsWith("x <")).toBe(true);
    });

    it("guard: an attribute URL without a query keeps the attribute and the close tag", () => {
      expect(redactText(`x <password hint="https://safe.test/x">${value}</password> tail`)).toBe(`x <password hint="https://safe.test/x">${REDACTED}</password> tail`);
    });
  });
});

describe("local review round 12: shared invariants", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hidden = word("test", "hidden", "value");
  const accessToken = ["access", "token"].join("_");
  const clientSecret = ["client", "secret"].join("_");
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const json = { contentType: "application/json" };
  const emit = (body: string, registry?: CredentialRegistry): string => redactBodyIn(body, contextOf({ registry }), json.contentType);

  describe("structured-json-credential-capture: one owner decision per pair, whatever the alias order; a dropped value masked by position or the body withheld", () => {
    const value = "testonlyletters";
    const cases = (["name first", "param first"] as const).flatMap((order) =>
      (["state", "x"] as const).flatMap((weak) =>
        ([true, false] as const).flatMap((exchange) => (["request", "response"] as const).map((side): [string, string, boolean, string] => [order, weak, exchange, side])),
      ),
    );

    it.each(cases)("%s, weak alias %s beside code, grant_type member %s, %s: the emitter masks the value and capture follows the exchange", (order, weak, exchange, side) => {
      const members = order === "name first" ? `"name":"${weak}","param":"code"` : `"param":"code","name":"${weak}"`;
      const body = `{${members},"value":"${value}"${exchange ? ',"grant_type":"authorization_code"' : ""}}`;
      const registry = createCredentialRegistry();
      if (side === "request") registry.collectRequest({ url: "https://h.example.test/token", headers: { "content-type": "application/json" }, body });
      else registry.collectResponse({ status: 200, headers: { "content-type": "application/json" }, body });
      expect(JSON.parse(emit(body, registry)).value).toBe(REDACTED);
      // A request body is a code exchange once any of its values reads as a code grant (the pair's own "code" alias does), so the value is
      // captured under that alias whatever the member order; a response body has no exchange, where the generic-code policy keeps it unregistered.
      expect(registry.scrub(`echo ${value}`)).toBe(side === "request" ? `echo ${REDACTED}` : `echo ${value}`);
    });

    const values: Array<[string, unknown]> = [
      ["2 characters", "ab"],
      ["3 characters", "abc"],
      ["4 characters", "abcd"],
      ["a bare scheme", "https:"],
      ["65,537 characters", `test-long-${"x".repeat(65_527)}`],
      ["a number", 4321],
      ["an object", { k: word("test", "inner") }],
      ["an array", [word("test", "inner")]],
    ];
    const dropped = (["object", "array element"] as const).flatMap((holder) => values.flatMap(([label, item]) => (["stateless", "collected"] as const).map((mode): [string, string, string, unknown] => [holder, label, mode, item])));

    it.each(dropped)("dropped pair in an %s, value of %s, %s: never emitted at its position", (holder, _label, mode, item) => {
      const pair = `{"name":"${accessToken}","value":${JSON.stringify(item)},"name":"label"}`;
      const body = holder === "object" ? pair : `[${pair}]`;
      const registry = mode === "collected" ? createCredentialRegistry() : undefined;
      // A value over the registry's cap makes the collection incomplete (it throws by contract); the emitter must still not emit it.
      safe(() => registry?.collectResponse({ status: 200, headers: { "content-type": "application/json" }, body }));
      const out = emit(body, registry);
      if (out === REDACTED) return;
      const kept = holder === "object" ? JSON.parse(out) : JSON.parse(out)[0];
      expect(kept.value).not.toEqual(item);
      expect(JSON.stringify(kept.value)).not.toContain(word("test", "inner"));
    });
  });

  describe("json-body-serialization-after-registry-scrub: valid JSON in gives valid JSON out, masked as JSON values", () => {
    const leaves: Array<[string, string]> = [["number", "123456789"], ["string", `"${hidden}"`], ["bigint-like", "12345678901234567890"]];
    const shapes: Array<[string, (leaf: string) => string]> = [
      ["credential member", (leaf) => `{"${accessToken}":${leaf}}`],
      ["echo", (leaf) => `{"${accessToken}":${leaf},"echo":${leaf}}`],
      ["count-named member", (leaf) => `{"max_tokens":${leaf}}`],
      ["dropped pair", (leaf) => `{"name":"${accessToken}","value":${leaf},"name":"label","echo":${leaf}}`],
    ];
    const cases = leaves.flatMap(([kind, leaf]) => shapes.flatMap(([shape, make]) => (["stateless", "collected"] as const).map((mode): [string, string, string, string] => [kind, shape, mode, make(leaf)])));

    it.each(cases)("%s leaf, %s, %s: the output parses", (_kind, shape, mode, body) => {
      const registry = mode === "collected" ? createCredentialRegistry() : undefined;
      registry?.collectResponse({ status: 200, headers: { "content-type": "application/json" }, body });
      const out = emit(body, registry);
      expect(() => JSON.parse(out)).not.toThrow();
      if (shape === "count-named member" && !body.includes('"')) expect(out).toContain("123456789");
      if (shape === "dropped pair") expect(JSON.parse(out).value).toBe(REDACTED);
    });
  });

  describe("url-registry-raw-decoded-span-union: a whole component's matches are resolved before any nested reading", () => {
    const encoded: Record<string, string> = { "=": "%3D", ":": "%3A", "/": "%2F", ";": "%3B" };
    const positions: Array<[string, (component: string, registry: CredentialRegistry) => string, string]> = [
      ["query", (c, registry) => redactUrl(`https://h.example.test/x?${c}&r=a%2Fb`, { registry }), "&r=a%2Fb"],
      ["fragment", (c, registry) => redactUrl(`https://h.example.test/x#${c}&r=a%2Fb`, { registry }), "&r=a%2Fb"],
      ["relative Location", (c, registry) => redactUrl(`?${c}&r=a%2Fb`, { registry, base: "https://h.example.test/a/" }), "&r=a%2Fb"],
      ["form body", (c, registry) => redactBodyIn(`${c}&r=a%2Fb`, contextOf({ registry }), "application/x-www-form-urlencoded"), "&r=a%2Fb"],
      ["matrix", (c, registry) => redactUrl(`https://h.example.test/x;m=${c};r=a%2Fb/y`, { registry }), ";r=a%2Fb/y"],
      ["keyed segment", (c, registry) => redactUrl(`https://h.example.test/x/next=${c}/y?r=a%2Fb`, { registry }), "?r=a%2Fb"],
    ];
    const cases = Object.keys(encoded).flatMap((separator) =>
      (["raw", "%2D", "encoded separator"] as const).flatMap((spelling) =>
        positions.flatMap(([position]) => ([true, false] as const).map((inner): [string, string, string, boolean] => [separator, spelling, position, inner])),
      ),
    );

    it.each(cases)("test-prefix%sV, %s, in a %s, inner V registered %s: no part of V, the independent piece kept", (separator, spelling, position, inner) => {
      const registry = registryOf(`test-prefix${separator}${hidden}`, ...(inner ? [hidden] : []));
      const component = `test-prefix${spelling === "encoded separator" ? encoded[separator] : separator}${spelling === "%2D" ? "test-hidden%2Dvalue" : hidden}`;
      const [, run, keep] = positions.find(([name]) => name === position)!;
      const out = run(component, registry);
      expect(out).not.toContain("hidden");
      expect(out).toContain(keep);
    });

    it("guard: with nothing registered the component stays as written", () => {
      expect(redactUrl("https://h.example.test/x?test-prefix:test-hidden%2Dvalue&r=a%2Fb", { registry: createCredentialRegistry() })).toBe("https://h.example.test/x?test-prefix:test-hidden%2Dvalue&r=a%2Fb");
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: element spans and URL tokens combine without dropping either", () => {
    const leads: Array<[string, string]> = [
      ["no lead", ""],
      ["query credential lead", `see https://h.example.test/cb?${clientSecret}=${hidden}`],
      ["userinfo lead", `see https://u:${hidden}@h.example.test/cb`],
      ["plain URL lead", "see https://h.example.test/cb"],
    ];
    const attributes = ["", ' hint="x>y"', ' hint="https://safe.test?x=1"'];
    const contents: Array<[string, string]> = [["V", hidden], ["URL with ?q=V", `https://safe.test?q=${hidden}`], ["broken nested tag then V", `<x broken </password>${hidden}`]];
    const suffixes = ["", "<x>after</x>", "#after", " tail"];
    const cases = leads.flatMap(([lead, leadText]) => attributes.flatMap((attribute) => contents.flatMap(([content, contentText]) => suffixes.map((suffix): [string, string, string, string, string] => [lead, attribute || "(none)", content, suffix || "(none)", `${leadText}<password${attribute}>${contentText}</password>${suffix}`]))));

    it.each(cases)("%s, attribute %s, content %s, suffix %s: V never emitted; an established close and the text after it kept", (_lead, _attribute, content, suffix, text) => {
      const out = redactText(text);
      expect(out).not.toContain(hidden);
      if (content.startsWith("broken")) return;
      expect(out).toContain("</password>");
      if (suffix !== "(none)") expect(out.endsWith(suffix)).toBe(true);
    });

    it("guard: a URL token without an element keeps its own structured redaction", () => {
      expect(redactText(`see https://h.example.test/cb?${clientSecret}=${hidden} end`)).toBe(`see https://h.example.test/cb?${clientSecret}=${REDACTED} end`);
    });
  });

  describe("redirect-target-encoded-segment-rewrite: only masked bytes change and the resolved path keeps its segments", () => {
    const base = "https://example.test/a/b/c";
    const segments = (ref: string): string[] => new URL(ref, base).pathname.split("/");
    const forms: Array<[string, (escape: string, literal: string) => string]> = [
      ["encoded query in a segment", (escape, literal) => `../x${literal}keep${escape}${accessToken}%3d${hidden}%26r%3da%2fb`],
      ["keyed tail spanning segments", (escape, literal) => `../next=https://safe.test/callback${literal}token=${hidden}${escape}r`],
      ["matrix value spanning segments", (escape, literal) => `../x;next=https://safe.test/callback${literal}token=${hidden}${escape}r`],
    ];
    const cases = forms.flatMap(([form]) => ["%3f", "%3F"].flatMap((escape) => [":", ";"].flatMap((literal) => [0, 1, 2].map((suffix): [string, string, string, number] => [form, escape, literal, suffix]))));

    it.each(cases)("%s, escape %s, literal %s, %i suffix segments: same segment count, unmasked segments and escapes as written", (form, escape, literal, suffix) => {
      const ref = forms.find(([name]) => name === form)![1](escape, literal) + ["", "/s1", "/s1/s2"][suffix];
      const out = redactUrl(ref, { base });
      expect(out).not.toContain(hidden);
      const [before, after] = [segments(ref), segments(out)];
      expect(after).toHaveLength(before.length);
      before.forEach((segment, i) => (after[i].includes(encodeURIComponent(REDACTED)) || after[i].includes(REDACTED) ? undefined : expect(after[i]).toBe(segment)));
      if (form === "encoded query in a segment") expect(out).toContain(`keep${escape}${accessToken}%3d`);
    });
  });
});

describe("local review round 13: shared invariants", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hidden = word("test", "hidden", "value");
  const content = word("test", "element", "content");
  const accessToken = ["access", "token"].join("_");
  const clientSecret = ["client", "secret"].join("_");
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const json = { contentType: "application/json" };
  const jsonHeaders = { "content-type": "application/json" };

  describe("structured-json-credential-capture: one owner decision per pair from every alias, the same for a scalar, object or array value", () => {
    const leaf = "testonlyletters";
    const shapes: Array<[string, unknown, string]> = [
      ["string", leaf, leaf],
      ["4-digit number", 4321, "4321"],
      ["object {x:N}", { x: 4321 }, "4321"],
      ["array [S]", [leaf], leaf],
      ["nested object {a:{b:S}}", { a: { b: leaf } }, leaf],
    ];
    const cases = (["name first", "param first"] as const).flatMap((order) =>
      (["state", "x"] as const).flatMap((weak) => shapes.flatMap(([shape]) => (["request", "response"] as const).map((side): [string, string, string, string] => [order, weak, shape, side]))),
    );
    const collect = (side: string, body: string): CredentialRegistry => {
      const registry = createCredentialRegistry();
      if (side === "request") registry.collectRequest({ url: "https://h.example.test/token", headers: jsonHeaders, body });
      else registry.collectResponse({ status: 200, headers: jsonHeaders, body });
      return registry;
    };

    it.each(cases)("%s, weak alias %s beside code, value %s, %s: the leaf is captured as a direct code member's is", (order, weak, shape, side) => {
      const [, value, echo] = shapes.find(([name]) => name === shape)!;
      const pair = order === "name first" ? { name: weak, param: "code", value } : { param: "code", name: weak, value };
      const body = JSON.stringify({ ...pair, grant_type: "authorization_code" });
      const registry = collect(side, body);
      expect(JSON.parse(redactBodyIn(body, contextOf({ registry }), json.contentType)).value).toBe(REDACTED);
      // The direct member is the control: in a request (a code exchange) its every leaf is registered; a response keeps the generic-code policy.
      const direct = collect(side, JSON.stringify({ code: value, grant_type: "authorization_code" }));
      expect(direct.scrub(`echo ${echo}`)).toBe(side === "request" ? `echo ${REDACTED}` : `echo ${echo}`);
      expect(registry.scrub(`echo ${echo}`)).toBe(direct.scrub(`echo ${echo}`));
    });
  });

  describe("json-body-serialization-after-registry-scrub: a registered value is masked as a JSON value under any key, a count-named one included", () => {
    const keys = [accessToken, "echo", "max_tokens", "X-Credential-Count"];
    const cases = (["number", "numeric string"] as const).flatMap((form) => keys.flatMap((key) => ([true, false] as const).map((registered): [string, string, boolean] => [form, key, registered])));

    it.each(cases)("%s under %s, registered %s: the output parses; only an unregistered count or echo is kept", (form, key, registered) => {
      const registry = createCredentialRegistry(["X-Credential-Count"]);
      if (registered) registry.collectResponse({ status: 200, headers: jsonHeaders, body: `{"${accessToken}":123456789}` });
      const out = redactBodyIn(JSON.stringify({ [key]: form === "number" ? 123456789 : "123456789" }), contextOf({ registry, redactHeaders: ["X-Credential-Count"] }), json.contentType);
      expect(() => JSON.parse(out)).not.toThrow();
      expect(out.includes("123456789")).toBe(!registered && (key === "echo" || key === "max_tokens"));
    });
  });

  describe("url-registry-raw-decoded-span-union: known values are read on the original component and united with the nested readings' masks", () => {
    const values: Array<[string, string, string]> = [
      ["prefix:?access_token=V", `test-prefix:?${accessToken}=${hidden}`, `test-prefix:%3F${accessToken}%3D${hidden}`],
      ["prefix?token=V", `test-prefix?token=${hidden}`, `test-prefix%3Ftoken%3D${hidden}`],
      ["prefix=V", `test-prefix=${hidden}`, `test-prefix%3D${hidden}`],
      ["prefix:V", `test-prefix:${hidden}`, "test-prefix:test-hidden%2Dvalue"],
    ];
    const positions: Array<[string, (written: string, value: string, registry: CredentialRegistry) => string]> = [
      ["query", (written, _value, registry) => redactUrl(`https://example.test/cb?${written}&r=a%2fb`, { registry })],
      ["fragment", (written, _value, registry) => redactUrl(`https://example.test/cb#${written}&r=a%2fb`, { registry })],
      ["next= query value", (_written, value, registry) => redactUrl(`https://example.test/cb?next=${encodeURIComponent(value)}&r=a%2fb`, { registry })],
      ["relative Location", (written, _value, registry) => redactUrl(`../cb?${written}&r=a%2fb`, { registry, base: "https://example.test/a/b/c" })],
      ["form body", (written, _value, registry) => redactBodyIn(`${written}&r=a%2fb`, contextOf({ registry }), "application/x-www-form-urlencoded")],
    ];
    const cases = values.flatMap(([label]) => (["raw", "encoded"] as const).flatMap((spelling) => positions.flatMap(([position]) => ([true, false] as const).map((inner): [string, string, string, boolean] => [label, spelling, position, inner]))));

    it.each(cases)("registered %s, %s, in a %s, inner V registered %s: no byte of the registered value, &r=a%2fb kept", (label, spelling, position, inner) => {
      const [, value, encoded] = values.find(([name]) => name === label)!;
      const out = positions.find(([name]) => name === position)![1](spelling === "raw" ? value : encoded, value, registryOf(value, ...(inner ? [hidden] : [])));
      const shown = decodeURIComponent(out.split(REDACTED).join(""));
      expect(shown).not.toContain("test-prefix");
      expect(shown).not.toContain("hidden");
      expect(out).toContain("r=a%2fb");
    });

    it("guard: a registered value equal to a key word never hides that key's value", () => {
      const out = redactUrl(`https://example.test/cb?next=${encodeURIComponent(`https://h.example.test/x?${accessToken}=${hidden}`)}&r=a%2fb`, { registry: registryOf(accessToken) });
      expect(decodeURIComponent(out)).not.toContain(hidden);
      expect(out).toContain("r=a%2fb");
    });
  });

  describe("api41-xml-start-tag-quoted-attribute: text outside an element's mask gets its standalone redaction; close tags, quotes and > stay", () => {
    const leads: Array<[string, string]> = [
      ["no lead", ""],
      ["query credential lead", `https://h.example.test/cb?${clientSecret}=${hidden}`],
      ["userinfo lead", `https://u:${hidden}@h.example.test/cb`],
      ["plain URL lead", "https://safe.test/cb"],
    ];
    const suffixes: Array<[string, string, string]> = [
      ["none", "", ""],
      ["userinfo URL", `https://u:${hidden}@h.example/cb`, "h.example/cb"],
      ["query-credential URL", `https://h.example/cb?${clientSecret}=${hidden}`, "h.example/cb"],
      ["#after", "#after", "#after"],
      ["<x>after</x>", "<x>after</x>", "<x>after</x>"],
      ["registry echo", `#${hidden}`, "#"],
    ];
    const cases = leads.flatMap(([lead]) =>
      (["starting inside", "1 element", "2 elements"] as const).flatMap((crossed) => suffixes.flatMap(([suffix]) => (["none", "quoted URL"] as const).map((attribute): [string, string, string, string] => [lead, crossed, suffix, attribute]))),
    );
    const closes = (text: string): number => text.split("</password>").length - 1;

    it.each(cases)("%s, token %s, suffix %s, attribute %s: no V, every close tag kept, safe text after the close kept", (lead, crossed, suffix, attribute) => {
      const leadText = leads.find(([name]) => name === lead)![1];
      const [, suffixText, keep] = suffixes.find(([name]) => name === suffix)!;
      const element = (inner: string): string => `<password${attribute === "none" ? "" : ' hint="https://safe.test?q=1"'}>${inner}</password>`;
      const start = leadText || "https://safe.test/cb";
      const text =
        crossed === "starting inside" ? `${leadText} ${element(`https://safe.test?q=${content}`)}${suffixText}` : `${start}${element(content)}${crossed === "2 elements" ? element(content) : ""}${suffixText}`;
      const out = redactText(text, { registry: registryOf(hidden) });
      expect(out).not.toContain(hidden);
      expect(out).not.toContain(content);
      expect(closes(out)).toBe(closes(text));
      expect(out).toContain(keep);
      if (attribute !== "none") expect(out).toMatch(/hint="[^"]*">/);
    });

    it("guard: a URL token with no element keeps its own structured redaction", () => {
      expect(redactText(`see https://u:${hidden}@h.example/cb end`)).toBe("see https://h.example/cb end");
    });
  });

  describe("xml-url-overlap-argument-limit: no input-sized list is spread into a call", () => {
    const forms: Array<[string, string]> = [
      ["token running into an element", "https://safe.test/cb<password>x</password>#"],
      ["token starting inside an element", "<password>https://safe.test?q=x</password>#"],
    ];
    const cases = forms.flatMap(([form]) => [10_000, 130_000, 500_000].map((count): [string, number] => [form, count]));

    // Linear but large (5.5 MB of output for 500000): a loaded CI runner takes over the default 5 s, so the rows carry their own
    // timeout and the work bound is the ratio test below.
    it.each(cases)(
      "%s, then %i registry echoes: no throw, no V, the safe tail kept",
      (form, count) => {
        const out = redactText(`${forms.find(([name]) => name === form)![1]}${`${hidden}!`.repeat(count)}safe`, { registry: registryOf(hidden) });
        expect(out).not.toContain(hidden);
        expect(out.endsWith("!safe")).toBe(true);
      },
      60_000,
    );

    it.each(forms)("%s, then registry echoes: read in linear time", (_form, lead) => {
      const registry = registryOf(hidden);
      const time = (count: number): number => {
        let best = Number.POSITIVE_INFINITY;
        for (let round = 0; round < 3; round += 1) {
          const started = performance.now();
          redactText(`${lead}${`${hidden}!`.repeat(count)}safe`, { registry });
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      time(2000);
      expect(time(160_000) / Math.max(time(20_000), 1)).toBeLessThan(24);
    }, 60_000);

    it("chained elements and URLs after them are read in linear time", () => {
      const registry = registryOf(hidden);
      const time = (count: number): number => {
        let best = Number.POSITIVE_INFINITY;
        for (let round = 0; round < 3; round += 1) {
          const started = performance.now();
          redactText(`<password>https://safe.test?q=x</password>https://u:${hidden}@h.example/cb`.repeat(count), { registry });
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      time(500);
      expect(time(16000) / Math.max(time(2000), 1)).toBeLessThan(24);
    }, 60_000);
  });

  describe("redirect-target-encoded-segment-rewrite: masks map onto the written bytes; outer matrix parameters keep their segment", () => {
    const base = "https://example.test/a/b/c";
    const segments = (ref: string): string[] => new URL(ref, base).pathname.split("/");
    const forms: Array<[string, (escape: string) => string]> = [
      ["keyed tail", (escape) => `../x/next=https://safe.test/callback${escape}${accessToken}%3d${hidden}%26r%3da%2fb`],
      ["matrix value", (escape) => `../x;next=https://safe.test/callback${escape}${accessToken}%3d${hidden}%26r%3da%2fb`],
      ["matrix value, ;mode=stable before //", (escape) => `../x;next=https:;mode=stable//safe.test/callback${escape}${accessToken}%3d${hidden}%26r%3da%2fb`],
      ["matrix value, ;a=1;b=2 before //", (escape) => `../x;next=https:;a=1;b=2//safe.test/callback${escape}${accessToken}%3d${hidden}%26r%3da%2fb`],
    ];
    const cases = forms.flatMap(([form]) => ["%3f", "%3F"].flatMap((escape) => [0, 1, 2].map((suffix): [string, string, number] => [form, escape, suffix])));

    it.each(cases)("%s, escape %s, %i suffix segments: same segment count and unmasked segments", (form, escape, suffix) => {
      const ref = forms.find(([name]) => name === form)![1](escape) + ["", "/s1", "/s1/s2"][suffix];
      const out = redactUrl(ref, { base });
      expect(out).not.toContain(hidden);
      const [before, after] = [segments(ref), segments(out)];
      expect(after).toHaveLength(before.length);
      before.forEach((segment, i) => (after[i].includes(encodeURIComponent(REDACTED)) || after[i].includes(REDACTED) ? undefined : expect(after[i]).toBe(segment)));
      if (form.includes(";")) expect(out).toContain(form.includes("mode") ? ";next=https:;mode=stable//safe.test/" : ";next=https:;a=1;b=2//safe.test/");
    });
  });
});

describe("local review round 14: shared invariants", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hidden = word("test", "hidden", "value");
  const password = word("test", "password");
  const accessToken = ["access", "token"].join("_");
  const hop = "https://example.test/a/b/c";
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const jsonHeaders = { "content-type": "application/json" };
  const location = (value: string, registry?: CredentialRegistry): string => redactHeaders({ location: value }, { base: hop, registry }).location;

  describe("structured-url-credential-provenance: a reading that changes nothing never stops a later spanning candidate", () => {
    const earlier = ["", ";next=custom:", ";next=mailto:x", ";next=https:"];
    const spanning = [";other=%2F", ";other=//", ";other=%5C", ";other=https:"];
    const tails = [`u:${password}@other.example.test/p`, `other.example.test/cb?${accessToken}=${password}`];
    const cases = earlier.flatMap((first) => spanning.flatMap((value) => tails.flatMap((tail) => (["absolute path", "relative Location"] as const).map((position): [string, string, string, string] => [first || "(none)", value, tail, position]))));

    it.each(cases)("earlier %s, spanning %s, tail %s, %s: nothing of P emitted and P captured", (first, value, tail, position) => {
      // ;mode=ok sits before the spanning value: after a literal // it would be the nested URL's host (//;mode=ok/u:P@h has no userinfo).
      const path = `a${first === "(none)" ? "" : first};mode=ok${value}/${tail}`;
      const registry = createCredentialRegistry();
      if (position === "absolute path") {
        const url = `https://h.example.test/${path}`;
        expect(redactUrl(url)).not.toContain(password);
        registry.collectResponse({ status: 200, url, headers: {} });
      } else {
        expect(location(`../${path}`)).not.toContain(password);
        registry.collectResponse({ status: 302, url: hop, headers: { location: `../${path}` } });
      }
      expect(registry.scrub(`echo ${password}`)).toBe(`echo ${REDACTED}`);
    });

    it("guard: past 16 unchanged candidates the path is cut (fail closed), in linear work", () => {
      const path = (k: number) => `https://h.example.test/a;${Array.from({ length: k }, (_, i) => `x${i}=custom:`).join(";")};other=%2F;mode=ok/u:${password}@other.example.test/p`;
      for (const k of [1, 16, 17, 40]) expect(redactUrl(path(k))).not.toContain(password);
      expect(redactUrl(path(3))).toContain(";x2=custom:;other=%2F;mode=ok/other.example.test/p");
    });
  });

  describe("redirect-target-encoded-segment-rewrite: a nested reading's masks are mapped onto the written path, so the target keeps its segments", () => {
    const leads = ["https:", "https:/", "https://", "https%3A", "https%3A%2F%2F"];
    const contents: Array<[string, string, boolean]> = [
      ["userinfo", `u:${hidden}@h.example.test`, false],
      ["registered host in another case", "HOST.example.test", true],
      ["query credential", `h.example.test/cb%3f${accessToken}%3d${hidden}%26r%3da%2fb`, false],
      ["registered host and query credential", `HOST.example.test:00443/cb%3f${accessToken}%3d${hidden}%26r%3da%2fb`, true],
    ];
    const positions: Array<[string, (lead: string, content: string, suffix: string) => string]> = [
      ["matrix value then ;m=1", (lead, content, suffix) => `../x;next=${lead}${content};m=1${suffix}`],
      ["keyed head", (lead, content, suffix) => `../next=${lead}${content}${suffix}`],
      // With its slashes before ;mode=stable a lead gives the parser the host ;mode=stable (the rest is a path): only https: and https%3A span here.
      ["matrix value then ;mode=stable before //", (lead, content, suffix) => `../x;next=${lead};mode=stable//${content}${suffix}`],
    ];
    const cases = leads.flatMap((lead) => contents.flatMap(([content]) => positions.flatMap(([position]) => ["", "/tail"].map((suffix): [string, string, string, string] => [lead, content, position, suffix])))).filter(([lead, , position]) => !position.endsWith("//") || ["https:", "https%3A"].includes(lead));
    const segments = (ref: string): string[] => new URL(ref, hop).pathname.split("/");

    it.each(cases)("lead %s, %s, %s, suffix '%s': the same resolved segments, each masked or as written", (lead, content, position, suffix) => {
      const [, text, host] = contents.find(([name]) => name === content)!;
      const written = positions.find(([name]) => name === position)![1](lead, text, suffix);
      const out = location(written, host ? registryOf("host.example.test") : undefined);
      expect(out).not.toContain(hidden);
      expect(decodeURIComponentLoose(out).toLowerCase()).not.toContain("host.example.test");
      const [before, after] = [segments(written), segments(out)];
      expect(after).toHaveLength(before.length);
      after.forEach((segment, i) => (segment === before[i] || segment.includes(REDACTED) || segment.includes(encodeURIComponent(REDACTED)) || before[i].includes(hidden) || /host\.example/i.test(before[i]) ? undefined : expect(segment).toBe(before[i])));
      if (position === "matrix value then ;m=1") expect(out).toContain(";m=1");
      if (position.endsWith("//")) expect(out).toContain(";mode=stable");
    });

    it("keeps a scheme-relative nested URL's segments, its userinfo removed in place", () => {
      expect(location(`../x;next=%2F;mode=1/u:${hidden}@other.example.test/t`)).toBe("../x;next=%2F;mode=1/other.example.test/t");
      expect(location(`../x;next=https:u:${hidden}@h.example.test;m=1/tail`)).toBe("../x;next=https:h.example.test;m=1/tail");
    });
  });

  describe("url-registry-raw-decoded-span-union: known values are read on the written component and every normalized reading", () => {
    const separators = ["&", "\\", ";", "?", "="];
    const valueOf = (separator: string, name: string): string => `test-prefix${separator}${name}=test-inner-value`;
    const positions: Array<[string, (value: string, registry: CredentialRegistry) => string, boolean]> = [
      ["opaque path", (value, registry) => redactUrl(`mailto:note=${value}?r=a%2fb`, { registry }), false],
      ["relative Location path", (value, registry) => location(`../${value}/callback?r=a%2fb`, registry), false],
      ["absolute path", (value, registry) => redactUrl(`https://h.example.test/${value}/callback?r=a%2fb`, { registry }), false],
      ["query", (value, registry) => redactUrl(`https://h.example.test/cb?${value}&r=a%2fb`, { registry }), true],
      ["fragment", (value, registry) => redactUrl(`https://h.example.test/cb#${value}&r=a%2fb`, { registry }), true],
    ];
    const cases = separators.flatMap((separator) => positions.flatMap(([position]) => ["token", "note"].map((name): [string, string, string] => [separator, position, name])));

    it.each(cases)("a registered value holding %s in a %s, inner name %s: no byte of it emitted, r=a%2fb kept", (separator, position, name) => {
      const value = valueOf(separator, name);
      const out = positions.find(([label]) => label === position)![1](value, registryOf(value));
      const shown = decodeURIComponentLoose(out.split(REDACTED).join(""));
      expect(shown).not.toContain("test-prefix");
      expect(shown).not.toContain("test-inner");
      // A ? written in a path starts the query, so r=a%2fb then belongs to the registered value's own parameter (split on & only).
      if (separator !== "?" || positions.find(([label]) => label === position)![2]) expect(out).toContain("r=a%2fb");
    });

    it("keeps a relative path's backslash when nothing in the path is masked", () => {
      expect(location(`..\\cb?${accessToken}=${hidden}`)).toBe(`..\\cb?${accessToken}=${REDACTED}`);
    });
  });

  describe("structured-json-credential-capture: each alias's policy is tried until one accepts the value, whatever the order or shape", () => {
    const pairs: Array<[string, string, string]> = [
      ["strong count-name + configured", "x-auth-token-count", "X-Credential-Count"],
      ["configured + weak", "X-Credential-Count", "state"],
      ["strong count-name + code in a code exchange", "x-auth-token-count", "code"],
    ];
    const values: Array<[string, unknown]> = [
      ["number", 123456789],
      ["numeric string", "123456789"],
      ["object {x:N}", { x: 123456789 }],
      ["array [N]", [123456789]],
    ];
    const cases = (["name first", "param first"] as const).flatMap((order) => pairs.flatMap(([pair]) => values.flatMap(([shape]) => (["request", "response"] as const).map((side): [string, string, string, string] => [order, pair, shape, side]))));
    const collect = (side: string, body: object): CredentialRegistry => {
      const registry = createCredentialRegistry(["X-Credential-Count"]);
      const text = JSON.stringify({ ...body, grant_type: "authorization_code" });
      if (side === "request") registry.collectRequest({ url: "https://h.example.test/token", headers: jsonHeaders, body: text });
      else registry.collectResponse({ status: 200, headers: jsonHeaders, body: text });
      return registry;
    };
    const echoed = (registry: CredentialRegistry): boolean => registry.scrub("echo 123456789") !== "echo 123456789";

    it.each(cases)("%s, %s, %s, %s: captured exactly when a direct member under either alias is", (order, pair, shape, side) => {
      const [, first, second] = pairs.find(([name]) => name === pair)!;
      const [, value] = values.find(([name]) => name === shape)!;
      const body = order === "name first" ? { name: first, param: second, value } : { param: second, name: first, value };
      const control = echoed(collect(side, { [first]: value })) || echoed(collect(side, { [second]: value }));
      expect(echoed(collect(side, body))).toBe(control);
      if (pair !== "strong count-name + code in a code exchange" || side === "request") expect(control).toBe(true);
    });
  });

  describe("json-body-serialization-after-registry-scrub: a number is compared by its written spelling and the integer it denotes", () => {
    const digits = "123456789012345678901";
    const numbers = [digits, `-${digits}`, `${digits.slice(0, 1)}.${digits.slice(1)}e20`, `${digits}.0`];
    const sources = ["header", "JSON string member", "text"] as const;
    const collected = (source: string): CredentialRegistry => {
      const registry = createCredentialRegistry();
      if (source === "header") registry.collectRequest({ url: "https://h.example.test/", headers: { authorization: `Bearer ${digits}` } });
      else if (source === "JSON string member") registry.collectResponse({ status: 200, headers: jsonHeaders, body: JSON.stringify({ [accessToken]: digits }) });
      else registry.collectResponse({ status: 200, headers: { "content-type": "text/plain" }, body: `${accessToken}=${digits}` });
      return registry;
    };
    const cases = numbers.flatMap((number) => sources.flatMap((source) => (["registry", "stateless with an in-body credential member"] as const).map((mode): [string, string, string] => [number, source, mode])));

    it.each(cases)("%s, registered from a %s, %s: the output parses and no 16-digit prefix is emitted", (number, source, mode) => {
      const out = mode === "registry" ? redactBodyIn(`{"echo":${number}}`, contextOf({ registry: collected(source) }), "application/json") : redactBodyIn(`{"${accessToken}":${number}}`, contextOf(), "application/json");
      expect(() => JSON.parse(out)).not.toThrow();
      expect(out).not.toContain(digits.slice(0, 16));
    });

    it("guard: an unregistered number, a number inside a string and a key are kept", () => {
      const out = redactBodyIn(`{"count":42,"label":"${digits} in text","${digits}":1}`, contextOf({ registry: registryOf("99999999999") }), "application/json");
      expect(JSON.parse(out)).toEqual({ count: 42, label: `${digits} in text`, [digits]: 1 });
    });
  });
});

/** Percent-decodes as the WHATWG URL parser does (malformed UTF-8 as U+FFFD), for building a registered value at runtime. */
function decodeURIComponentLoose(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))));
}

function safe(work: () => void): void {
  try {
    work();
  } catch {
    // An incomplete source throws by contract; only the time matters here.
  }
}

/**
 * Local review round 15, architecture reset (owner option 3 for url-registry-raw-decoded-span-union): a URL is read into
 * one ledger of masks in its written offsets, every view (decoded, joined, a backslash read as a slash, dot segments
 * resolved) maps back to them, known values are matched once on each view, and the ledger is written over the text once.
 */
describe("local review round 15: one written-offset mask ledger per reference", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const [left, right] = [word("test", "left"), word("test", "right")];
  const hop = "https://h.example.test/a/b/c";
  const enc = encodeURIComponent;
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const location = (ref: string, registry?: CredentialRegistry, base = hop): string => redactHeaders({ location: ref }, { registry, base }).location;
  const form = "application/x-www-form-urlencoded";
  const segmentsOf = (ref: string, base = hop): string[] => new URL(ref, base).pathname.split("/");
  /** The same resolved segment count, and each segment masked, as written, or (secret: a removed userinfo) without the secret. */
  const sameTarget = (before: string, after: string, secret?: string, base = hop): void => {
    const [a, b] = [segmentsOf(before, base), segmentsOf(after, base)];
    expect(b, `${before} -> ${after}`).toHaveLength(a.length);
    a.forEach((segment, i) => (b[i].includes(REDACTED) || b[i].includes(enc(REDACTED)) || (secret !== undefined && segment.includes(secret)) ? undefined : expect(b[i]).toBe(segment)));
  };
  /** Whether a reading failed closed at the nesting cap (it reports unparsed): a value nested past MAX_NESTING is masked whole. */
  const capped = (read: (ctx: ReturnType<typeof contextOf>) => unknown, registry: CredentialRegistry): boolean => {
    let unparsed = false;
    read({ ...contextOf({ registry }), capture: { found: () => undefined, unparsed: () => void (unparsed = true) } });
    return unparsed;
  };

  describe("url-registry-raw-decoded-span-union: a registered value holding any delimiter or transform trigger, in every position", () => {
    const triggers = ["/", "?", "#", "&", "=", ";", ":", "\\", "@", "/../", "/./", "/%2e%2E/", "%2F", "%2f%3A"];
    type Entry = { input: string; run: (registry: CredentialRegistry) => string; read: (ctx: ReturnType<typeof contextOf>) => unknown };
    const url = (input: string): Entry => ({ input, run: (registry) => redactUrl(input, { registry }), read: (ctx) => urlIn(input, ctx, undefined) });
    const positions: Array<[string, (x: string, suffix: string) => Entry]> = [
      ["path segment", (x, s) => url(`https://h.example.test/a/${x}/b${s}`)],
      ["matrix value", (x, s) => url(`https://h.example.test/a;m=${x}/b${s}`)],
      ["keyed tail", (x, s) => url(`https://h.example.test/a/next=https:/o.example.test/${x}${s}`)],
      ["query", (x, s) => url(`https://h.example.test/a?q=${x}${s}`)],
      ["fragment", (x, s) => url(`https://h.example.test/a#q=${x}${s}`)],
      ["opaque path", (x, s) => url(`mailto:note=${x}${s}`)],
      ["URL in a parameter value, depth 1", (x, s) => url(`https://h.example.test/a?next=${enc(`https://o.example.test/p?q=${x}`)}${s}`)],
      ["URL in a parameter value, depth 2", (x, s) => url(`https://h.example.test/a?next=${enc(`https://o.example.test/p?next=${enc(`https://p.example.test/q?q=${x}`)}`)}${s}`)],
      ["relative Location on an https hop", (x, s) => {
        const input = `../${x}/b${s}`;
        return { input, run: (registry) => location(input, registry), read: (ctx) => redactHeaderMap({ location: input }, ctx, hop) };
      }],
      ["form value holding a URL", (x, s) => {
        const input = `next=https://o.example.test/p?q=${x}${s}&mode=1`;
        return { input, run: (registry) => redactBodyIn(input, contextOf({ registry }), form), read: (ctx) => redactBodyIn(input, ctx, form) };
      }],
    ];
    const cases = triggers.flatMap((trigger) => positions.map(([position]) => [trigger, position] as const));

    it.each(cases)("%j in a %s: no part of it emitted, the suffix kept, the target's segments kept, idempotent", (trigger, position) => {
      const value = `${left}${trigger}${right}`;
      const registry = registryOf(value);
      const make = positions.find(([name]) => name === position)![1];
      for (const x of [value, enc(value)]) {
        for (const suffix of ["?r=a%2fb", ""]) {
          const entry = make(x, suffix);
          const out = entry.run(registry);
          expect(out, entry.input).not.toContain(left);
          expect(out, entry.input).not.toContain(right);
          // A value nested past the cap is masked whole (fail closed: reported, or masked with no registry at all): only then may the suffix go with it.
          const structural = capped(entry.read, registry) || entry.run(createCredentialRegistry()) !== entry.input;
          if (suffix && !structural) expect(out, entry.input).toContain("r=a%2fb");
          if (position === "relative Location on an https hop") sameTarget(entry.input, out);
          const again = position === "relative Location on an https hop" ? location(out, registry) : position === "form value holding a URL" ? redactBodyIn(out, contextOf({ registry }), form) : redactUrl(out, { registry });
          if (!structural && !capped((ctx) => (position === "form value holding a URL" ? redactBodyIn(out, ctx, form) : position === "relative Location on an https hop" ? redactHeaderMap({ location: out }, ctx, hop) : urlIn(out, ctx, undefined)), registry)) expect(again, out).toBe(out);
        }
      }
    });
  });

  describe("url-registry-raw-decoded-span-union: a registered value survives dot-segment resolution", () => {
    const dots = ["/../", "/./", "/%2e%2E/", "/%2E/"];
    it.each(dots)("%s", (dot) => {
      const registry = registryOf(`${left}${dot}${right}`.replace(/%2e/gi, "."));
      for (const suffix of ["?r=a%2fb", ""]) {
        for (const out of [
          redactUrl(`https://h.example.test/${left}${dot}${right}${suffix}`, { registry }),
          location(`../${left}${dot}${right}${suffix}`, registry),
          redactBodyIn(`next=https://o.example.test/${left}${dot}${right}${suffix}`, contextOf({ registry }), form),
        ]) {
          expect(out).not.toContain(right);
          expect(out).not.toContain(left);
          if (suffix) expect(out).toContain("r=a%2fb");
        }
      }
    });
  });

  describe("structured-url-credential-provenance: every spanning candidate is read, whatever an earlier one's reading changed", () => {
    const [password, second] = [fake("first"), fake("second")];
    const earlier = ["next=custom:", "next=mailto:x"];
    const later = ["a=https:/", "a=https:", "a=%2F/", "a=//"];
    const tails = [`u:${password}@one.example.test/token=${second}`, `u:${password}@one.example.test/p`, `one.example.test/cb?access_token=${password}`];
    const cases = earlier.flatMap((e) => later.flatMap((l) => tails.map((t) => [e, l, t] as const)));

    it.each(cases)("%s then %s then %s: never emitted, always captured", (e, l, t) => {
      const path = `x;${e};${l}${t}`;
      for (const out of [redactUrl(`https://h.example.test/${path}`), location(`../${path}`)]) {
        expect(out).not.toContain(password);
        expect(out).not.toContain(second);
      }
      for (const collect of [
        (registry: CredentialRegistry) => registry.collectRequest({ url: `https://h.example.test/${path}` }),
        (registry: CredentialRegistry) => registry.collectResponse({ status: 302, url: hop, headers: {}, redirects: [{ url: hop, location: `../${path}` }] }),
      ]) {
        const registry = createCredentialRegistry();
        try {
          collect(registry);
        } catch {
          // An incomplete source throws after collecting.
        }
        expect(registry.scrub(`echo ${password}`)).toBe(`echo ${REDACTED}`);
      }
    });

    it("keeps a non-special scheme's path with an @ and no spanning candidate", () => {
      expect(redactUrl("https://h.example.test/a/custom:/users@example.test/profile")).toBe("https://h.example.test/a/custom:/users@example.test/profile");
    });
  });

  describe("redirect-target-encoded-segment-rewrite: every nested reading's masks are written in place, so the target keeps its segments", () => {
    const P = fake("password");
    const hosts = [["registered host", "KNOWN.example.test"], ["unknown host", "other.example.test"]] as const;
    const cases = hosts.flatMap(([label, host]) =>
      [";m=1", ""].flatMap((matrix) =>
        ["", ":00443"].flatMap((port) =>
          [`/cb%3faccess_token%3d${P}%26r%3da%2fb`, "/cb"].flatMap((query) =>
            [
              ["one candidate", `../x;next=https:;mode=ok//${host}${port}${matrix}${query}`],
              ["an earlier candidate's tail holding a later one", `../next=custom:/x;n=mailto:a/y;other=%2F/u:${P}@${host}${port}${matrix}${query}`],
            ].map(([nesting, ref]) => [label, matrix || "no matrix", port || "no port", query === "/cb" ? "no query" : "query", nesting, ref] as const),
          ),
        ),
      ),
    );

    it.each(cases)("%s, %s, %s, %s, %s", (label, _matrix, _port, _query, _nesting, ref) => {
      const out = location(ref, registryOf("known.example.test"));
      expect(out).not.toContain(P);
      expect(out.toLowerCase()).not.toContain("known.example.test");
      sameTarget(ref, out, P);
      if (ref.includes(";m=1")) expect(out).toContain(";m=1");
      if (ref.includes(":00443")) expect(out).toContain(":00443");
      if (label === "unknown host") expect(out).toContain("other.example.test");
    });
  });

  describe("path-nested-url-reading-cost: a path's candidates are read once each, on their scheme and authority only", () => {
    /** The characters every URL parse in a reading is handed: the reading's work, deterministic whatever the load. */
    const parsed = (work: () => void): number => {
      const Original = globalThis.URL;
      let count = 0;
      globalThis.URL = class extends Original {
        constructor(url: string | URL, base?: string | URL) {
          count += String(url).length;
          super(url, base);
        }
      } as typeof URL;
      try {
        work();
      } finally {
        globalThis.URL = Original;
      }
      return count;
    };
    const entries: Array<[string, (url: string) => void]> = [
      ["redactUrl", (url) => void redactUrl(url)],
      ["relative Location", (url) => void location(url.replace("https://h.example.test", ".."))],
      ["collectRequest", (url) => safe(() => createCredentialRegistry().collectRequest({ url }))],
    ];
    const cases = [1, 16, 17].flatMap((count) => [0, 1, 2].flatMap((depth) => entries.map(([entry]) => [count, depth, entry] as const)));

    it.each(cases)("%i unchanged candidates per segment at depth %i, %s: work linear in the tail, within 5x of a plain path", (count, depth, entry) => {
      const run = entries.find(([name]) => name === entry)![1];
      // depth 1 and 2: the candidates sit in a URL nested in a candidate's value (encoded once per level).
      const nest = (path: string): string => Array.from({ length: depth }).reduce<string>((text) => `next=https:/o.example.test/${enc(text)}`, path);
      const url = (n: number, value: string) => `https://h.example.test/${nest(["a", "b", "d"].map((s) => `${s}${`;x=${value}`.repeat(count)}`).join("/"))}/${"e".repeat(n)}`;
      const [small, large, plain] = [parsed(() => run(url(8_000, "c:"))), parsed(() => run(url(32_000, "c:"))), parsed(() => run(url(32_000, "q")))];
      expect(large / small).toBeLessThan(4.5);
      expect(large / plain).toBeLessThan(5);
    });

    it("keeps the candidates' masks and captures (round 14 cases)", () => {
      const P = fake("password");
      const ref = `https://h.example.test/a${";x=c:".repeat(17)};a=https:/u:${P}@o.example.test/p`;
      expect(redactUrl(ref)).not.toContain(P);
      const registry = createCredentialRegistry();
      registry.collectRequest({ url: ref });
      expect(registry.scrub(`echo ${P}`)).toBe(`echo ${REDACTED}`);
    });
  });

  describe("url-registry-span-overlap-work: known values and structural masks merge in one linear sweep", () => {
    const fastest = (work: () => void): number => Math.max(0.05, Math.min(...[0, 1, 2].map(() => ((t) => (work(), performance.now() - t))(performance.now()))));
    const known = "test-known!";
    const registry = registryOf(known, `${known}&access_token`);
    const overlaps: Array<[string, string]> = [["none", "echo=test-other!"], ["partial", `echo=${known}&access_token=test-distinct-value`], ["full", `echo=${known}`]];
    const positions: Array<[string, (query: string) => () => void]> = [
      ["query", (q) => () => void redactUrl(`https://h.example.test/cb?${q}`, { registry })],
      ["relative Location", (q) => () => void location(`../cb?${q}`, registry)],
      ["path", (q) => () => void redactUrl(`https://h.example.test/${q.replace(/&/g, "/")}`, { registry })],
    ];
    const cases = positions.flatMap(([position]) => overlaps.map(([overlap]) => [position, overlap] as const));

    it.each(cases)("%s, overlap %s: 8x the input takes under 24x the time", (position, overlap) => {
      const unit = overlaps.find(([name]) => name === overlap)![1];
      const run = (n: number) => positions.find(([name]) => name === position)![1](Array(n).fill(unit).join("&"));
      expect(fastest(run(16_000)) / fastest(run(2_000))).toBeLessThan(24);
      expect(run(2_000)).not.toThrow();
    }, 60_000);
  });

  describe("json-body-serialization-after-registry-scrub: a count's every spelling is compared with the registry", () => {
    const V = "123456789";
    const keys = ["max_tokens", "count", "X-Credential-Count"];
    const spellings: Array<[string, unknown]> = [["string", V], ["padded", ` ${V} `], ["newline", `${V}\n`], ["plus", `+${V}`], ["number", Number(V)]];
    const cases = keys.flatMap((key) => spellings.flatMap(([spelling]) => [true, false].map((registered) => [key, spelling, registered] as const)));

    it.each(cases)("%s, %s, registered %s", (key, spelling, registered) => {
      const value = spellings.find(([name]) => name === spelling)![1];
      const registry = createCredentialRegistry(["X-Credential-Count"]);
      if (registered) registry.add(V);
      const body = JSON.stringify({ [key]: value, other: 1 });
      const out = redactBodyIn(body, contextOf({ registry, redactHeaders: ["X-Credential-Count"] }), "application/json");
      const parsed = JSON.parse(out) as Record<string, unknown>;
      // A configured name is a credential before the count rule; a credential-named value that is no count (+V) is masked.
      if (registered || key === "X-Credential-Count" || (key === "max_tokens" && spelling === "plus")) expect(out).not.toContain(V);
      else expect(parsed[key]).toEqual(value);
      expect(parsed.other).toBe(1);
    });
  });

  describe("source: the URL readers append to one ledger", () => {
    const source = async (): Promise<string> => (await import("node:fs/promises")).readFile(new URL("../src/redact.ts", import.meta.url), "utf8");
    const body = (code: string, name: string): string => {
      const start = code.indexOf(`function ${name}(`);
      return code.slice(start, code.indexOf("\n}\n", start));
    };

    it("has no compensator left", async () => {
      const code = await source();
      for (const name of ["wholeRef", "masksOf", "inPlace", "united", "scrubPiece", "spansIn", "unitePieces", "encodePiece", "relativeIn"]) expect(code).not.toMatch(new RegExp(`\\b${name}\\b`));
    });

    it("never scrubs in a reader below the entry wrappers, and never re-reads a path's own output", async () => {
      const code = await source();
      for (const name of ["redactPiece", "redactParams", "redactPathParam", "redactMatrix", "redactOpaquePath", "redactSegments", "segmentRef", "redactComponent", "redactRef", "readUrl", "resolved", "emit"]) {
        const text = body(code, name);
        expect(text.length, name).toBeGreaterThan(0);
        expect(text, name).not.toMatch(/\.scrub\(|\bspans\(/);
      }
      expect(body(code, "redactSegments").slice("function redactSegments(".length)).not.toMatch(/\bredactSegments\(/);
    });
  });
});

/**
 * Local review round 16, on the ledger reset: a spanning candidate's encoded slashes, read and budget decided before any
 * view work, a userinfo removal over an overlapping marker, a file URL's authority as the parser reads it, and a URL
 * token in text or a body leaf read into a ledger whether or not it has a query, fragment or userinfo.
 */
describe("local review round 16: ledger cells", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hop = "https://example.test/a/b/c";
  const P = fake("private");
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const location = (ref: string, registry?: CredentialRegistry): string => redactHeaders({ location: ref }, { registry, base: hop }).location;
  const collected = (ref: string): string => {
    const registry = createCredentialRegistry();
    registry.collectResponse({ status: 302, url: hop, headers: { location: ref } });
    return registry.scrub(`echo ${P}`);
  };
  const segments = (ref: string): number => new URL(ref, hop).pathname.split("/").length;

  describe("structured-url-credential-provenance: a scheme then any written or encoded slashes starts a spanning URL", () => {
    const cases = ["demo:", "https:", "custom:"].flatMap((lead) =>
      ["%2F", "%2f%2f", "%2F/", "/", "%5C"].flatMap((slashes) => ["matrix value", "keyed head", "after an unchanged candidate"].map((position) => [lead, slashes, position] as const)),
    );

    it.each(cases)("%s%s as a %s: the userinfo is removed and captured, and the target keeps its segments", (lead, slashes, position) => {
      const value = `${lead}${slashes}/u:${P}@other.example.test/p`;
      const ref = position === "matrix value" ? `../x;other=${value}` : position === "keyed head" ? `../x/other=${value}` : `../x;next=custom:;other=${value}`;
      const out = location(ref);
      expect(out).not.toContain(P);
      expect(segments(out)).toBe(segments(ref));
      expect(collected(ref)).toBe(`echo ${REDACTED}`);
    });
  });

  describe("redirect-target-encoded-segment-rewrite: a userinfo removal wins over a marker it overlaps", () => {
    const user = word("test", "user", "name");
    const values: Array<[string, string]> = [["password", P], ["user", user], ["user:password", `${user}:${P}`], ["a value crossing @ into the host", `${P}@other`]];
    const cases = values.flatMap(([label]) => ["absolute", "scheme-relative", "relative with a nested URL"].flatMap((form) => ["", ":00443", ":8443"].map((port) => [label, form, port] as const)));

    it.each(cases)("%s registered, %s Location, port %j: it parses to the same host, port and path, minus the userinfo", (label, form, port) => {
      const core = `//${user}:${P}@other.example.test${port}/cb`;
      const ref = form === "absolute" ? `https:${core}?x=1` : form === "scheme-relative" ? `${core}?x=1` : `../x/next=https:${core}?x=1`;
      const out = location(ref, registryOf(values.find(([name]) => name === label)![1]));
      expect(out).not.toContain(P);
      expect(out).not.toContain(user);
      if (form === "relative with a nested URL") return void expect(segments(out)).toBe(segments(ref));
      // A value crossing into the host masks the host whole, as a known host is masked; the port stays as written.
      if (label.startsWith("a value")) return void expect(out).toMatch(/^(?:https:)?\/\/\[REDACTED\](?::00443|:8443)?\/cb\?x=1$/);
      const [before, after] = [new URL(ref, hop), new URL(out, hop)];
      expect([after.host, after.pathname, after.search]).toEqual([before.host, before.pathname, before.search]);
    });
  });

  describe("url-file-authority-boundary: a file URL's host and userinfo only where the parser reads them", () => {
    const cases = [2, 3, 4].flatMap((slashes) => ["redactUrl", "Location", "capture"].map((entry) => [slashes, entry] as const));

    it.each(cases)("file: then %i slashes and @ in the first path segment, %s", (slashes, entry) => {
      const name = word("readme", "text");
      const ref = `file:${"/".repeat(slashes)}${name}@example.test/data`;
      const parsed = (() => {
        try {
          return new URL(ref);
        } catch {
          return undefined;
        }
      })();
      if (entry === "capture") {
        const registry = createCredentialRegistry();
        let complete = true;
        try {
          registry.collectResponse({ status: 302, url: hop, headers: { location: ref } });
        } catch {
          complete = false;
        }
        // A path is never a credential; a URL the parser rejects (file://name@host) fails closed.
        return void expect(complete ? registry.scrub(`${name} here`) : "rejected").toBe(parsed ? `${name} here` : "rejected");
      }
      const out = entry === "redactUrl" ? redactUrl(ref) : location(ref);
      if (!parsed) return void expect(out).not.toContain(name);
      expect(out).toBe(ref);
      expect(new URL(out).pathname).toBe(parsed.pathname);
    });
  });

  describe("path-nested-url-reading-cost: read and budget are decided before any per-candidate view work", () => {
    const time = (work: () => void): number => {
      const start = performance.now();
      work();
      return performance.now() - start;
    };
    const shapes: Array<[string, (n: number) => string]> = [
      ["distinct matrix candidates then a slash run", (n) => `https://h.example.test/a${Array.from({ length: n }, (_, k) => `;x=c${k}:`).join("")}${"/".repeat(n)}h.example.test/p`],
      ["distinct matrix candidates then a long authority", (n) => `https://h.example.test/a${Array.from({ length: n }, (_, k) => `;x=c${k}:`).join("")}//${"h".repeat(4 * n)}.example.test/p`],
      ["distinct keyed heads then a slash run", (n) => `https://h.example.test${Array.from({ length: n }, (_, k) => `/next=c${k}:`).join("")}${"/".repeat(n)}h/p`],
    ];

    it.each(shapes)("%s: 8x the input takes under 24x the time", (_, shape) => {
      for (const n of [500, 2_000]) redactUrl(shape(n));
      // Best of three each, so one pause of a loaded suite is not read as quadratic work.
      const best = (n: number) => Math.min(...[0, 1, 2].map(() => time(() => redactUrl(shape(n)))));
      expect(best(32_000) / Math.max(best(4_000), 1)).toBeLessThan(24);
    });

    it("fails closed past the bound without capturing as complete", () => {
      const ref = `https://h.example.test/a${Array.from({ length: 80 }, (_, k) => `;x=c${k}:`).join("")}//u:${P}@o.example.test/p`;
      expect(redactUrl(ref)).not.toContain(P);
      expect(() => createCredentialRegistry().collectRequest({ url: ref })).toThrow();
    });
  });

  describe("url-registry-raw-decoded-span-union: a URL token in text or a body leaf gets redactUrl's ledger reading", () => {
    const V = fake("hidden");
    const spellings: Array<[string, string, string, string[]]> = [
      ["an encoded escape", V, V.replace(/-/g, "%2D"), ["hidden"]],
      ["a mixed-case escape", V, replaceFirst(V, "-", "%2d").replace(/-/g, "%2D"), ["hidden"]],
      ["%2F inside", word("test", "left") + "/" + word("test", "right"), `${word("test", "left")}%2F${word("test", "right")}`, ["left", "right"]],
      ["a %2e%2E dot segment", `${word("test", "left")}/../${word("test", "right")}`, `${word("test", "left")}/%2e%2E/${word("test", "right")}`, ["left", "right"]],
    ];
    const cases = ["https://h.example.test/a/", "//h.example.test/a/", "/a/"].flatMap((lead) =>
      spellings.flatMap(([spelling]) => ["", "/x", "?r=1"].flatMap((suffix) => ["redactText", "JSON string leaf", "form value"].map((carrier) => [lead, spelling, suffix, carrier] as const))),
    );

    it.each(cases)("%s + %s + %j in a %s: no part of the value is emitted, the suffix stays", (lead, spelling, suffix, carrier) => {
      const [, value, written, parts] = spellings.find(([name]) => name === spelling)!;
      const ref = lead + written + suffix;
      const registry = registryOf(value);
      const out =
        carrier === "redactText"
          ? redactText(`see ${ref} done`, { registry })
          : carrier === "JSON string leaf"
            ? redactBodyIn(JSON.stringify({ next: ref }), contextOf({ registry }), "application/json")
            : decodeURIComponent(redactBodyIn(`next=${encodeURIComponent(ref)}&x=1`, contextOf({ registry }), "application/x-www-form-urlencoded"));
      const decoded = decodeURIComponent(out.replace(/%(?![0-9a-f]{2})/gi, "%25"));
      for (const part of parts) expect(decoded).not.toContain(part);
      if (suffix !== "") expect(out).toContain(suffix.replace("?", ""));
      for (const part of parts) expect(redactUrl(ref, { registry, base: "https://e.test/" })).not.toContain(part);
    });

    it("guard: a plain URL or path in text with nothing known stays as written, and prose never reads as unread", () => {
      const text = "see https://h.example.test/a/b and /cb/x or ../up then https: alone";
      expect(redactText(text, { registry: registryOf(V) })).toBe(text);
      const registry = createCredentialRegistry();
      expect(() => registry.collectResponse({ status: 200, headers: { "content-type": "text/plain" }, body: text })).not.toThrow();
    });
  });
});

describe("local review round 17: ledger cells", () => {
  const registryOf = (...values: string[]) => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const decoded = (text: string): string => {
    let out = text;
    for (let k = 0; k < 3; k += 1) out = ((value) => { try { return decodeURIComponent(value.replace(/\+/g, " ")); } catch { return value; } })(out);
    return out.normalize("NFKC").toLowerCase();
  };

  describe("url-registry-raw-decoded-span-union: every carrier reads a dot-relative reference as redactUrl does", () => {
    const H = fake("hidden");
    const D = ["test-left", "..", "test-right"].join("/");
    const S = ["test-left", "test-right"].join("/");
    const spellings: Array<[string, string, string]> = [
      ["%2D escapes", H, H.replace(/-/g, "%2D")],
      ["mixed-case escapes", H, replaceFirst(replaceFirst(H, "-", "%2d"), "-", "%2D")],
      ["a %2F inside", S, replaceFirst(S, "/", "%2F")],
      ["a %2e%2E dot segment", D, replaceFirst(D, "..", "%2e%2E")],
    ];
    const references = ["../", "./", "/", "//h.example.test/", "https://h.example.test/"];
    const suffixes: Array<[string, string]> = [["", ""], ["/sfx-keep", "sfx-keep"], ["?r=keep1", "keep1"]];
    const form = { contentType: "application/x-www-form-urlencoded" };
    const carriers: Array<[string, (value: string, registry: ReturnType<typeof registryOf>) => string | undefined]> = [
      ["text", (v, registry) => redactText(`see ${v} done`, { registry })],
      ["a JSON leaf", (v, registry) => redactBody(JSON.stringify({ next: v }), { contentType: "application/json", registry })],
      ["an encoded form value", (v, registry) => redactBody(`next=${encodeURIComponent(v)}&x=1`, { ...form, registry })],
      ["a raw form value", (v, registry) => redactBody(`next=${v}&x=1`, { ...form, registry })],
      ["a matrix value", (v, registry) => redactUrl(`https://e.test/p;next=${encodeURIComponent(v)};m=1/z`, { registry })],
      ["a keyed value", (v, registry) => redactUrl(`https://e.test/p/next=${encodeURIComponent(v)}`, { registry })],
      ["redactUrl", (v, registry) => redactUrl(v, { registry, base: "https://e.test/a/b/c" })],
    ];
    const rows = references.flatMap((reference) =>
      spellings.flatMap(([spelling, known, written]) => suffixes.flatMap(([suffix, keep]) => carriers.map(([carrier, run]) => [`${carrier}: ${reference} + ${spelling} + ${JSON.stringify(suffix)}`, `${reference}${written}${suffix}`, known, keep, run] as const))),
    );

    it.each(rows)("%s: no part of the value is emitted and the suffix stays", (_, value, known, keep, run) => {
      const out = decoded(run(value, registryOf(known)) ?? "");
      for (const part of ["hidden", "left", "right"]) expect(out).not.toContain(part);
      if (keep !== "") expect(out).toContain(keep);
    });
  });

  describe("path-nested-url-reading-cost: work is linear for every candidate kind, credential-named or not", () => {
    const sibling = fake("sibling");
    const time = (work: () => void): number => {
      const start = performance.now();
      work();
      return performance.now() - start;
    };
    const values: Array<[string, (k: number) => string, string]> = [
      ["https%3A", () => "https%3A", "/b/c"],
      ["demo<i>%3A", (k) => `demo${k}%3A`, "/b/c"],
      ["c:", () => "c:", "/b/c"],
      ["empty then //", () => "", "//o.example.test/b"],
    ];
    const rows = ["access_token", "token", "x"].flatMap((name) => values.map(([label, value, tail]) => [`;${name}=${label}`, (n: number) => `https://h.example.test/a${Array.from({ length: n }, (_, k) => `;${name}=${value(k)}`).join("")};client_secret=${sibling}${tail}`] as const));

    it.each(rows)("%s: 8x the input takes under 24x the time", (_, shape) => {
      for (const n of [500, 1_000]) redactUrl(shape(n));
      const best = (n: number) => Math.min(...[0, 1, 2].map(() => time(() => redactUrl(shape(n)))));
      expect(best(32_000) / Math.max(best(4_000), 1)).toBeLessThan(24);
    });

    it.each(rows)("%s: the readable sibling after the run is masked and captured", (_, shape) => {
      const ref = shape(200);
      expect(redactUrl(ref)).not.toContain(sibling);
      const registry = createCredentialRegistry();
      // A run nested past the reading bound fails closed (the collection throws) after everything readable was collected.
      try {
        registry.collectRequest({ url: ref });
      } catch {
        // Fail closed: still checked below.
      }
      expect(registry.scrub(`echo ${sibling}`)).toBe(`echo ${REDACTED}`);
    });
  });

  describe("redirect-target-encoded-segment-rewrite: a known host's mask ends where the recognized host ends, whichever view recognized it", () => {
    const base = "https://e.test/a/b/c";
    const registry = () => registryOf("hidden.example.test");
    const spellings: Array<[string, string]> = [["written", "hidden"], ["%68", "%68idden"], ["%2568", "%2568idden"], ["full-width %25EF%25BD%2588", "%25EF%25BD%2588idden"], ["uppercase", "HIDDEN"], ["%48 uppercase", "%48IDDEN"]];
    const carriers: Array<[string, (ref: string) => string, (ref: string) => string]> = [
      ["a Location on /a/b/c", (v) => `../x;next=${v}`, (ref) => redactHeaders({ location: ref }, { base, registry: registry() }).location as string],
      ["redactUrl", (v) => `https://e.test/a/x;next=${v}`, (ref) => redactUrl(ref, { registry: registry() })],
    ];
    const segments = (ref: string) => new URL(ref, base).pathname.split("/");
    const rows = spellings.flatMap(([spelling, host]) => [";mode=keep", ":00443;mode=keep", ""].flatMap((suffix) => carriers.map(([carrier, wrap, run]) => [`${carrier}: ${spelling} host + ${JSON.stringify(suffix)}`, wrap(`https://${host}.example.test${suffix}/p%3ftoken%3d${fake("query")}?r=a%2fb`), suffix, run] as const)));

    it.each(rows)("%s: the outer matrix field, the port spelling and the segments stay; host and nested query are masked", (_, ref, suffix, run) => {
      const out = run(ref);
      if (suffix.includes(";mode=keep")) expect(out).toContain(";mode=keep");
      if (suffix.includes(":00443")) expect(out).toContain(":00443");
      expect(decoded(out)).not.toContain("idden");
      expect(decoded(out)).not.toContain(fake("query"));
      const [before, after] = [segments(ref), segments(out)];
      expect(after).toHaveLength(before.length);
      after.forEach((segment, k) => segment.includes("REDACTED") || expect(segment).toBe(before[k]));
      expect(run(out)).toBe(out);
    });
  });
});

describe("local review round 18: carriers, start tags and nested collections", () => {
  const registryOf = (...values: string[]) => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };

  describe("api41-xml-start-tag-quoted-attribute: a key in any start tag is read, a credential element's own included", () => {
    const V = fake("attr");
    const elements = ["password", "secret", "token", "user", "data"];
    const credential = new Set(["password", "secret", "token"]);
    const attributes = ["client_secret", "api_key", "password", "access_token", "token", "safe"];
    const positions = ["only", "after a safe attribute", "before a safe attribute"];
    const contents = ["x", "empty", "self-closing"];
    const rows = elements.flatMap((element) => attributes.flatMap((name) => positions.flatMap((position) => ['"', "'"].flatMap((quote) => contents.map((content) => [element, name, position, quote, content] as const)))));
    const carriers: Array<[string, (text: string) => string]> = [
      ["text", (text) => redactText(text)],
      ["an xml body", (text) => redactBody(text, { contentType: "application/xml" })],
      ["a text body", (text) => redactBody(text, { contentType: "text/plain" })],
    ];

    it.each(rows)("<%s %s=...>, %s, quote %s, content %s", (element, name, position, quote, content) => {
      const attribute = `${name}=${quote}${V}${quote}`;
      const safe = `note=${quote}keep1${quote}`;
      const before = position === "after a safe attribute" ? ` ${safe}` : "";
      const tag = `<${element}${before} ${attribute}${position === "before a safe attribute" ? ` ${safe}` : ""}`;
      const input = `${content === "self-closing" ? `${tag}/>` : `${tag}>${content === "x" ? "x" : ""}</${element}>`} tail`;
      const maskAttributes = credential.has(element) && (content === "empty" || content === "self-closing");
      for (const [, run] of carriers) {
        const out = run(input);
        if (name === "safe" && maskAttributes) {
          expect(out).toBe(input.replace(V, REDACTED).replace("keep1", REDACTED));
        } else if (name === "safe") {
          // No credential attribute: the start tag and close tag stay, and only a credential element's content is masked.
          expect(out).toBe(credential.has(element) && content === "x" ? input.replace(">x<", `>${REDACTED}<`) : input);
        } else {
          expect(out).not.toContain("attr-value");
          if (maskAttributes && before) {
            expect(out.startsWith(`<${element}${before.replace("keep1", REDACTED)} ${name}=`)).toBe(true);
          } else {
            // What precedes the credential attribute (the element name, a safe attribute) stays as written.
            expect(out.startsWith(`<${element}${before} ${name}=`)).toBe(true);
          }
          if (content === "x") expect(out).not.toContain(">x<");
        }
        expect(run(out)).toBe(out);
      }
    });
  });

  describe("url-registry-raw-decoded-span-union: every carrier is matched on its percent-decoded view", () => {
    const values = [fake("hidden"), ["test", "value+key=="].join("/"), ["test", "value_key~1"].join(".")];
    const hex = (char: string): string => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
    const spellings: Array<[string, (value: string) => string]> = [
      ["canonical", (value) => encodeURIComponent(value)],
      ["lowercase hex", (value) => encodeURIComponent(value).replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())],
      ["every character escaped", (value) => [...value].map(hex).join("")],
      ["mixed-case escapes", (value) => [...value].map((char, k) => (k % 2 ? hex(char).toLowerCase() : hex(char))).join("")],
      ["unreserved escaped", (value) => encodeURIComponent(value).replace(/[-._~]/g, hex)],
    ];
    const shapes: Array<[string, (spelled: string) => string]> = [
      ["bare", (v) => v],
      ["a/b/V", (v) => `a/b/${v}`],
      ["a/V?r=1", (v) => `a/${v}?r=1`],
      ["./V", (v) => `./${v}`],
      ["../V", (v) => `../${v}`],
      ["/V", (v) => `/${v}`],
      ["absolute", (v) => `https://h.example.test/${v}`],
    ];
    const hop = "https://e.example.test/a/b/c";
    // [name, input for a reference and a suffix kept after it (a path segment, or a parameter), carrier]
    const carriers: Array<[string, (ref: string, suffix: boolean) => string, (input: string, registry: CredentialRegistry) => string]> = [
      ["text", (ref, sfx) => `see ${ref}${sfx ? "/keep1" : ""} done`, (input, registry) => redactText(input, { registry })],
      ["a JSON leaf", (ref, sfx) => JSON.stringify({ next: `${ref}${sfx ? "/keep1" : ""}` }), (input, registry) => redactBody(input, { contentType: "application/json", registry })],
      ["a header value", (ref, sfx) => `${ref}${sfx ? "/keep1" : ""}`, (input, registry) => redactHeaders({ "x-echo": input }, { registry })["x-echo"]],
      ["an encoded form value", (ref, sfx) => `next=${encodeURIComponent(ref)}${sfx ? "&k=keep1" : ""}`, (input, registry) => redactBody(input, { contentType: "application/x-www-form-urlencoded", registry })],
      ["a raw form value", (ref, sfx) => `next=${ref}${sfx ? "&k=keep1" : ""}`, (input, registry) => redactBody(input, { contentType: "application/x-www-form-urlencoded", registry })],
      ["a query value", (ref, sfx) => `https://e.example.test/a?next=${encodeURIComponent(ref)}${sfx ? "&k=keep1" : ""}`, (input, registry) => redactUrl(input, { registry })],
      ["a matrix value", (ref, sfx) => `https://e.example.test/a;next=${encodeURIComponent(ref)}${sfx ? ";k=keep1" : ""}/z`, (input, registry) => redactUrl(input, { registry })],
      ["a keyed segment", (ref, sfx) => `https://e.example.test/a/next=${encodeURIComponent(ref)}${sfx ? "/keep1" : ""}`, (input, registry) => redactUrl(input, { registry })],
      ["a Location", (ref, sfx) => `${ref}${sfx ? "/keep1" : ""}`, (input, registry) => redactHeaders({ location: input }, { registry, base: hop }).location],
    ];
    const decoded = (text: string): string => {
      let out = text;
      for (let k = 0; k < 3; k += 1) out = ((value) => { try { return decodeURIComponent(value.replace(/\+/g, " ")); } catch { return value; } })(out);
      return out;
    };
    const rows = values.flatMap((value) => spellings.flatMap(([spelling]) => shapes.map(([shape]) => [value, spelling, shape] as const)));

    it.each(rows)("%s spelled %s, shape %s: no part of it in any carrier", (value, spelling, shape) => {
      const spelled = spellings.find(([name]) => name === spelling)![1](value);
      const ref = shapes.find(([name]) => name === shape)![1](spelled);
      for (const [carrier, build, run] of carriers) {
        for (const suffix of [false, true]) {
          const input = build(ref, suffix);
          const out = run(input, registryOf(value));
          const label = `${carrier}: ${input} -> ${out}`;
          for (const part of ["hidden", "value"]) expect(decoded(out), label).not.toContain(part);
          // Read as prose (text, a JSON leaf, a header value), a value that spells key= (escaped) is a keyword: Layer 2 masks the rest.
          if (suffix && !(["text", "a JSON leaf", "a header value"].includes(carrier) && value.includes("key="))) expect(decoded(out), label).toContain("keep1");
          if (carrier === "a Location") expect(out.split("/").length, label).toBe(input.split("/").length);
          expect(run(out, registryOf(value)), label).toBe(out);
        }
      }
    });

    it("decoded-view matching is linear: 8x the input takes under 24x the time", () => {
      const registry = registryOf(values[0], "test value two");
      const fastest = (n: number): number => {
        const text = "a%2Db+c%41 ".repeat(n);
        return Math.max(0.05, Math.min(...[0, 1, 2].map(() => ((t) => (registry.scrub(text), performance.now() - t))(performance.now()))));
      };
      fastest(1_000);
      expect(fastest(160_000) / fastest(20_000)).toBeLessThan(24);
    });
  });

  describe("credential-registry-reentrant-provenance: completeness is per collection", () => {
    const [outerValue, innerValue] = [fake("outer"), fake("inner")];
    const big = "k".repeat(70_000);
    const sources = ["non-object headers", "non-string header value", "oversized value", "non-array redirects"] as const;
    const reentries = ["url getter", "headers forEach", "body getter", "redirect entry getter"] as const;
    const inners = ["collectRequest complete", "collectResponse complete", "inner incomplete"] as const;
    const rows = (["collectRequest", "collectResponse"] as const).flatMap((outer) =>
      sources.flatMap((source) => reentries.flatMap((reentry) => inners.map((inner) => [outer, source, reentry, inner] as const))),
    ).filter(([outer, source, reentry]) =>
      (outer === "collectResponse" || (source !== "non-array redirects" && reentry !== "redirect entry getter")) &&
      !(source === "non-object headers" && reentry === "headers forEach") && !(source === "non-array redirects" && reentry === "redirect entry getter"));

    it.each(rows)("%s with %s, re-entered from a %s by %s", (outer, source, reentry, inner) => {
      const registry = createCredentialRegistry();
      let innerThrew = false;
      const enter = (): void => {
        const url = `https://h.example.test/cb?access_token=${innerValue}`;
        if (inner === "collectRequest complete") registry.collectRequest({ url });
        else if (inner === "collectResponse complete") registry.collectResponse({ headers: { "x-api-key": innerValue } });
        else {
          try {
            registry.collectRequest({ url, headers: 42 });
          } catch {
            innerThrew = true;
          }
        }
      };
      const entries: Array<[string, unknown]> = source === "non-string header value" ? [["a", 123]] : source === "oversized value" ? [["x-api-key", big]] : [];
      const headers =
        source === "non-object headers" ? 42
        // A Map is read through the intrinsic forEach (header-map-unsupported-collection-shape), so the re-entry is a Headers-like forEach.
        : reentry === "headers forEach" ? new (class { get(): undefined { return undefined; } append(): void {} forEach(callback: (value: unknown, key: string) => void): void { enter(); for (const [key, value] of entries) callback(value, key); } })()
        : Object.fromEntries(entries);
      const url = `https://h.example.test/cb?access_token=${outerValue}`;
      const target: Record<string, unknown> = { headers, url, body: "x=1" };
      if (outer === "collectResponse") target.redirects = source === "non-array redirects" ? "x" : [];
      if (reentry === "url getter") Object.defineProperty(target, "url", { get: () => (enter(), url) });
      if (reentry === "body getter") Object.defineProperty(target, "body", { get: () => (enter(), "x=1") });
      if (reentry === "redirect entry getter") target.redirects = [{ get url() { return (enter(), url); }, location: "/next" }];
      expect(() => (outer === "collectRequest" ? registry.collectRequest(target) : registry.collectResponse(target))).toThrow(/could not be read completely/);
      expect(innerThrew).toBe(inner === "inner incomplete");
      expect(registry.scrub(`echo ${outerValue} ${innerValue}`)).toBe(`echo ${REDACTED} ${REDACTED}`);
    });
  });
});

describe("local review round 19: registry levels and pair snapshots", () => {
  describe("registry-interleaved-rebuild-work: the level count stays logarithmic for any batch sizes", () => {
    const levelsOf = (registry: CredentialRegistry): number => (registry as unknown as { levels: unknown[] }).levels.length;
    const shapes = (k: number): Record<string, number[]> => {
      const n = (k * (k + 1)) / 2;
      const root = Math.floor(Math.sqrt(n));
      return {
        "one per scrub": Array.from({ length: n }, () => 1),
        "decreasing k..1": Array.from({ length: k }, (_, i) => k - i),
        "increasing 1..k": Array.from({ length: k }, (_, i) => i + 1),
        "alternating big and small": Array.from({ length: 2 * Math.floor(n / (k + 1)) }, (_, i) => (i % 2 === 0 ? k : 1)),
        "one batch": [n],
        "sqrt-sized, shrinking": Array.from({ length: root }, (_, i) => Math.max(1, root - i)),
        "sqrt-sized, steady": Array.from({ length: root }, () => root),
      };
    };
    const rows = [50, 200].flatMap((k) => Object.entries(shapes(k)).map(([shape, batches]) => [k, shape, batches] as const));
    const value = (i: number) => fake("level", String(i).padStart(6, "0"));
    const build = (batches: readonly number[]) => {
      const registry = createCredentialRegistry();
      let next = 0;
      for (const size of batches) {
        for (let j = 0; j < size; j += 1) registry.add(value(next++));
        registry.scrub("a short report line");
      }
      return { registry, count: next };
    };

    it.each(rows)("k=%i, %s", (_k, _shape, batches) => {
      const { registry, count } = build(batches);
      expect(levelsOf(registry)).toBeLessThanOrEqual(Math.ceil(Math.log2(count)) + 2);
      const once = build([count]).registry;
      const text = [0, 1, Math.floor(count / 2), count - 2, count - 1].map((i) => `echo ${value(i)} and ${encodeURIComponent(value(i))};`).join(" ") + " safe tail";
      expect(registry.scrub(text)).toBe(once.scrub(text));
      expect(registry.scrub(text)).not.toContain("test-level-");
      expect(registry.scrub(text)).toContain("safe tail");
    });

    // Each level is one automaton scan, so the reference is the one-value-per-scrub registry (logarithmic levels, as a
    // binary counter keeps them), not a one-batch registry (one level): sqrt(2N) levels read about 30x here.
    it("scrubs after decreasing batches within 4x of a one-value-per-scrub registry", () => {
      const k = 200;
      const decreasing = build(shapes(k)["decreasing k..1"]).registry;
      const once = build(shapes(k)["one per scrub"]).registry;
      const text = "some ordinary text that is long enough to scan ".repeat(100);
      const time = (registry: CredentialRegistry) => {
        let best = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 3; run += 1) {
          const started = performance.now();
          for (let i = 0; i < 20; i += 1) registry.scrub(text);
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      time(decreasing);
      time(once);
      expect(time(decreasing) / Math.max(time(once), 0.5)).toBeLessThan(4);
    });
  });

  it("structured-json-credential-capture: a pair is classified and named from one read of its slots", () => {
    const V = fake("slot", "getter");
    let reads = 0;
    const pair: unknown[] = [undefined, V];
    Object.defineProperty(pair, 0, { enumerable: true, get: () => (reads += 1) <= 1 ? "access_token" : "display" });
    const registry = createCredentialRegistry();
    // PR round 4: an accessor slot is not a stable read, so the collection is incomplete (it throws after collecting).
    expect(() => registry.collectResponse({ headers: { "content-type": "application/json" }, body: { list: [pair] } })).toThrow(/could not be read completely/);
    expect(registry.scrub(`echo ${V}`)).toBe(`echo ${REDACTED}`);
  });
});

describe("local review round 20: one snapshot per JSON container", () => {
  // structured-json-credential-capture: classification, naming, capture and emission read one own-index (array) or
  // Object.entries (object) snapshot. V is captured or the collection throws; emission never holds V; a safe sibling stays.
  type Shape = "tuple" | "name/value" | "header alias";
  type Perturbation = "plain" | "getter changes after first read" | "own entries reversed" | "own entries missing an index" | "own entries extra index" | "throwing getter";
  const build = (shape: Shape, perturbation: Perturbation, V: string): object => {
    const slot = (target: object, key: string | number) => {
      let reads = 0;
      if (perturbation === "getter changes after first read") Object.defineProperty(target, key, { enumerable: true, get: () => ((reads += 1) <= 1 ? V : "safe text") });
      else if (perturbation === "throwing getter") Object.defineProperty(target, key, { enumerable: true, get: () => { throw new Error("unreadable"); } });
      else Object.defineProperty(target, key, { enumerable: true, writable: true, value: V });
    };
    if (shape !== "tuple") {
      const record: Record<string, unknown> = shape === "name/value" ? { name: "access_token" } : { name: "display", header: "access_token" };
      slot(record, "value");
      return record;
    }
    const pair: unknown[] = ["access_token", undefined];
    slot(pair, 1);
    const yields: Record<string, Array<[number, unknown]>> = {
      "own entries reversed": [[1, V], [0, "access_token"]],
      "own entries missing an index": [[0, "access_token"]],
      "own entries extra index": [[0, "access_token"], [1, V], [2, "extra"]],
    };
    const own = yields[perturbation];
    if (own) Object.defineProperty(pair, "entries", { value: function* () { yield* own; } });
    return pair;
  };
  const carriers: Record<string, (registry: CredentialRegistry, item: object) => object> = {
    "collectResponse body": (registry, item) => {
      const body = { item, note: "safe sibling" };
      registry.collectResponse({ headers: { "content-type": "application/json" }, body });
      return body;
    },
    "collectRequest body": (registry, item) => {
      const body = { item, note: "safe sibling" };
      registry.collectRequest({ headers: { "content-type": "application/json" }, body });
      return body;
    },
    "nested under list": (registry, item) => {
      const body = { list: [item], note: "safe sibling" };
      registry.collectResponse({ headers: { "content-type": "application/json" }, body });
      return body;
    },
  };
  const perturbations: Record<Shape, Perturbation[]> = {
    tuple: ["plain", "getter changes after first read", "own entries reversed", "own entries missing an index", "own entries extra index", "throwing getter"],
    "name/value": ["plain", "getter changes after first read", "throwing getter"],
    "header alias": ["plain", "getter changes after first read", "throwing getter"],
  };
  const rows = (Object.keys(perturbations) as Shape[]).flatMap((shape) =>
    perturbations[shape].flatMap((perturbation) => Object.keys(carriers).map((carrier) => [shape, perturbation, carrier] as const)));

  it.each(rows)("%s, %s, %s", (shape, perturbation, carrier) => {
    const V = fake("snapshot", shape.replace(/\W+/g, ""), perturbation.replace(/\W+/g, ""));
    const registry = createCredentialRegistry();
    let body: object | undefined;
    let threw = false;
    try {
      body = carriers[carrier](registry, build(shape, perturbation, V));
    } catch {
      threw = true;
    }
    if (perturbation === "throwing getter") return void expect(threw).toBe(true);
    expect(threw || registry.scrub(`echo ${V}`) === `echo ${REDACTED}`).toBe(true);
    // PR round 4: a getter slot makes the collection incomplete (it throws); the emitter is then fed a fresh body.
    const emitted = JSON.stringify(walkJson(body ?? { item: build(shape, perturbation, V), note: "safe sibling" }, contextOf({ registry })));
    expect(emitted).not.toContain(V);
    expect(emitted).toContain("safe sibling");
  });
});

describe("local review round 20: host spellings that fold together", () => {
  it.each(["text then number, two batches", "one batch", "number in a later batch"])("a number's lowercase spelling keeps an unbounded text spelling's host mask (%s)", (shape) => {
    const registry = createCredentialRegistry();
    const text = "1.2345678E-10";
    const number = 1.2345678e-10;
    if (shape === "one batch") registry.add(text), registry.add(number);
    else registry.add(text), shape === "text then number, two batches" && registry.add(fake("host", "other")), registry.scrub("x"), registry.add(number);
    registry.scrub("x");
    const out = redactUrl("https://ab1.2345678e-10cd.example.test/path", { registry });
    expect(out).not.toContain("2345678");
    expect(out).toContain("/path");
  });
});

/**
 * Owner decision 2026-12-01 (local review round 21 split): the root-cause repair of these four families is API-71's.
 * Each family's table runs here in full. A row that holds at f35cb9c5e is a regular test; a row that does not is an
 * it.todo naming API-71 and the family (the todo predicate lists exactly those cells). No row asserts a value is emitted.
 * A row's check returns the invariant clauses it breaks, so an empty list is the contract.
 */
const todo71 = (familyId: string, label: string) => it.todo(`API-71 ${familyId}: ${label}`);
/** A clause that now holds is a test of its own; the name says what holds. */
const test71 = (familyId: string, label: string, check: () => void) => it(`API-71 ${familyId}: ${label}`, check);

describe("API-71 coverage: url-relative-serialization-inherited-userinfo", () => {
  const familyId = "url-relative-serialization-inherited-userinfo";
  // A URL materialized from a reference and a base never holds userinfo the reference did not write.
  const userinfos = {
    "user:pass": { parts: ["test-user", "test-base-pass"], info: () => ["test-user", "test-base-pass"].join(":") },
    "user only": { parts: ["test-user"], info: () => "test-user" },
    "empty user": { parts: ["test-base-pass"], info: () => `:${"test-base-pass"}` },
    "percent-encoded": { parts: ["test-user%40x", "test%3Abase", "test-user@x", "test:base"], info: () => ["test-user%40x", "test%3Abase"].join(":") },
  };
  type Info = keyof typeof userinfos;
  const refs: Record<string, { ref: string; host: string; relative: boolean; safe?: string; registered?: string }> = {
    "path-relative": { ref: "c?access_token=x1&ok=1", host: "h.example.test", relative: true, safe: "ok=1" },
    "dot-relative": { ref: "../cb?access_token=x1&ok=1", host: "h.example.test", relative: true, safe: "ok=1" },
    "query-only": { ref: "?client_secret=x1&ok=1", host: "h.example.test", relative: true, safe: "ok=1" },
    "fragment-only": { ref: "#access_token=x1", host: "h.example.test", relative: true },
    "registered value in path": { ref: `c/${fake("echoed")}/d?ok=1`, host: "h.example.test", relative: true, safe: "ok=1", registered: fake("echoed") },
    "absolute same-origin": { ref: "https://h.example.test/x?access_token=x1&ok=1", host: "h.example.test", relative: false, safe: "ok=1" },
    "scheme-relative": { ref: "//h2.example.test/x?access_token=x1&ok=1", host: "h2.example.test", relative: false, safe: "ok=1" },
  };
  const entries = ["redactUrl", "Location", "Content-Location", "collectResponse then scrub"] as const;
  type Entry = (typeof entries)[number];
  const broken = (refName: string, infoName: Info, entry: Entry): string[] => {
    const spec = refs[refName];
    const info = userinfos[infoName];
    const base = ["https://", info.info(), "@h.example.test/a/b"].join(""); // assembled at runtime: no committed literal has a credential URL's shape
    const registry = createCredentialRegistry();
    if (spec.registered) registry.collectRequest({ headers: { authorization: `Bearer ${spec.registered}` } });
    let out: string;
    if (entry === "redactUrl") out = redactUrl(spec.ref, { base, registry });
    else if (entry === "Location") out = redactHeaders({ location: spec.ref }, { base, registry }).location;
    else if (entry === "Content-Location") out = redactHeaders({ "content-location": spec.ref }, { base, registry })["content-location"];
    else {
      registry.collectResponse({ url: base, headers: { location: spec.ref } });
      out = registry.scrub(redactUrl(spec.ref, { base, registry }));
    }
    const clauses = info.parts.filter((part) => out.includes(part)).map((part) => `emits base userinfo ${part}`);
    if (out.includes("x1")) clauses.push("emits the reference's credential");
    if (spec.registered && out.includes(spec.registered)) clauses.push("emits the registered value");
    if ((entry === "Location" || entry === "Content-Location") && spec.relative && /^[a-z]+:/i.test(out)) clauses.push("relative reference made absolute");
    // Every entry keeps its target, by parsed comparison: resolved against the userinfo-free hop, the output reaches
    // the reference's host, its path segment for segment (only the masked registered segment aside) and its safe
    // parameter. An output whose authority no longer parses is read after its authority.
    const hop = "https://h.example.test/a/b";
    const want = new URL(spec.ref, hop);
    let got: URL;
    try {
      got = new URL(out, hop);
    } catch {
      const [, authority = "", rest = out] = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)(.*)$/is.exec(out) ?? [];
      got = new URL(rest, "https://unparsable.invalid");
      got.host = authority.slice(authority.lastIndexOf("@") + 1).replace(/[^a-z0-9.-]/gi, "_") || "unparsable.invalid";
    }
    const segments = (url: URL) => url.pathname.split("/");
    const masked = spec.registered ? segments(want).indexOf(spec.registered) : -1;
    const keep = (url: URL) => segments(url).filter((_, at) => at !== masked).join("/");
    if (got.host !== want.host) clauses.push(`drops host ${spec.host}`);
    if (segments(got).length !== segments(want).length || keep(got) !== keep(want)) clauses.push(`changes path to ${keep(got)}`);
    if (spec.safe) {
      const [name, value] = spec.safe.split("=");
      if (got.searchParams.get(name) !== value) clauses.push(`drops ${spec.safe}`);
    }
    return clauses;
  };
  // Failing at f35cb9c5e: redactUrl serializes a relative reference with the base's userinfo, and the decoded
  // percent-encoded password's pieces mask part of the host after collection.
  const isTodo = (refName: string, infoName: Info, entry: Entry) =>
    (entry === "redactUrl" && refs[refName].relative) || (infoName === "percent-encoded" && entry === "collectResponse then scrub");
  const rows = Object.keys(refs).flatMap((ref) => (Object.keys(userinfos) as Info[]).flatMap((info) => entries.map((entry) => [ref, info, entry] as const)));
  // The clauses those rows break at f35cb9c5e: the written base userinfo parts, or the host the masked pieces cover.
  const baseParts = (refName: string, infoName: Info, entry: Entry): string[] =>
    entry === "redactUrl" && refs[refName].relative ? userinfos[infoName].info().split(":").filter(Boolean) : [];
  const knownFailing = (refName: string, infoName: Info, entry: Entry): string[] =>
    entry === "redactUrl" && refs[refName].relative
      ? []
      : isTodo(refName, infoName, entry) ? [`drops host ${refs[refName].host}`] : [];
  for (const row of rows.filter((candidate) => isTodo(...candidate))) for (const clause of knownFailing(...row)) todo71(familyId, `${row.join(", ")}: ${clause}`);
  for (const row of rows) for (const part of baseParts(...row)) test71(familyId, `${row.join(", ")}: masks base userinfo ${part}`, () => expect(broken(...row)).toEqual([]));
  it.each(rows.filter((row) => !isTodo(...row)))("%s, base userinfo %s, %s", (ref, info, entry) => {
    expect(broken(ref, info, entry)).toEqual([]);
  });
  it.each(rows.filter((row) => isTodo(...row)))("%s, base userinfo %s, %s: every clause but the API-71 ones holds", (ref, info, entry) => {
    expect(broken(ref, info, entry).filter((clause) => !knownFailing(ref, info, entry).includes(clause))).toEqual([]);
  });
});

describe("API-71 coverage: api41-xml-start-tag-quoted-attribute", () => {
  const familyId = "api41-xml-start-tag-quoted-attribute";
  // In a credential start tag with a quoted '>' in an earlier attribute, no key=value after it survives; the close
  // tag and the tail stay, and redactText is idempotent.
  const earlier = { 'a="x>"': 'a="x>"', "a='x>'": "a='x>'", 'hint="m>n"': 'hint="m>n"', "two quoted '>'": 'a="x>" b="y>"' };
  type Earlier = keyof typeof earlier;
  const credentials = ["client_secret", "access_token", "password", "api_key"];
  const quotings = { unquoted: (value: string) => value, double: (value: string) => `"${value}"`, single: (value: string) => `'${value}'` };
  type Quoting = keyof typeof quotings;
  const followings = { none: "", 'kind="safe"': ' kind="safe"', "kind=safe": " kind=safe" };
  type Following = keyof typeof followings;
  const carriers = {
    redactText: (text: string) => redactText(text),
    "redactBody text/plain": (text: string) => redactBody(text, { contentType: "text/plain" }) ?? "",
    "redactBody application/xml": (text: string) => redactBody(text, { contentType: "application/xml" }) ?? "",
  };
  type Carrier = keyof typeof carriers;
  const broken = (e: Earlier, credential: string, quoting: Quoting, following: Following, carrier: Carrier): string[] => {
    const V = fake("attr", credential.replace(/_/g, ""));
    const out = carriers[carrier](`<password ${earlier[e]} ${credential}=${quotings[quoting](V)}${followings[following]}>content</password> tail`);
    const clauses: string[] = [];
    if (out.includes(V)) clauses.push("emits V");
    if (!out.includes("</password>")) clauses.push("drops </password>");
    if (!out.endsWith(" tail")) clauses.push("drops tail");
    if (carrier === "redactText" && redactText(out) !== out) clauses.push("not idempotent");
    return clauses;
  };
  // Failing at f35cb9c5e: an unquoted value with nothing after it (V emitted or the close tag masked), an unquoted
  // client_secret before kind=safe (V emitted), and redactText cells whose output a second pass changes.
  const isTodo = (e: Earlier, credential: string, quoting: Quoting, following: Following, carrier: Carrier) =>
    (quoting === "unquoted" && following === "none") ||
    (quoting === "unquoted" && following === "kind=safe" && credential === "client_secret") ||
    (carrier === "redactText" && (e === "a='x>'" ? quoting === "double" || following === 'kind="safe"' : quoting === "single" && following !== 'kind="safe"'));
  const rows = (Object.keys(earlier) as Earlier[]).flatMap((e) => credentials.flatMap((credential) => (Object.keys(quotings) as Quoting[]).flatMap((quoting) =>
    (Object.keys(followings) as Following[]).flatMap((following) => (Object.keys(carriers) as Carrier[]).map((carrier) => [e, credential, quoting, following, carrier] as const)))));
  // The clauses those rows break at f35cb9c5e: an unquoted client_secret's V, another unquoted value at the tag's end
  // taking the close tag, and the redactText cells a second pass changes.
  const knownFailing = (e: Earlier, credential: string, quoting: Quoting, following: Following, carrier: Carrier): string[] => {
    const takesClose = quoting === "unquoted" && following === "none" && credential !== "client_secret";
    const secondPass = e === "a='x>'" ? quoting === "double" || following === 'kind="safe"' : quoting === "single" && following !== 'kind="safe"';
    return [
      ...(quoting === "unquoted" && following !== 'kind="safe"' && credential === "client_secret" ? ["emits V"] : []),
      ...(takesClose ? ["drops </password>"] : []),
      ...(carrier === "redactText" && (secondPass || takesClose) ? ["not idempotent"] : []),
    ];
  };
  for (const row of rows.filter((candidate) => isTodo(...candidate))) for (const clause of knownFailing(...row)) todo71(familyId, `${row.join(", ")}: ${clause}`);
  it.each(rows.filter((row) => !isTodo(...row)))("%s then %s, %s value, following %s, %s", (e, credential, quoting, following, carrier) => {
    expect(broken(e, credential, quoting, following, carrier)).toEqual([]);
  });
  it.each(rows.filter((row) => isTodo(...row)))("%s then %s, %s value, following %s, %s: every clause but the API-71 ones holds", (e, credential, quoting, following, carrier) => {
    expect(broken(e, credential, quoting, following, carrier).filter((clause) => !knownFailing(e, credential, quoting, following, carrier).includes(clause))).toEqual([]);
  });
});

describe("API-71 coverage: structured-json-credential-capture", () => {
  const familyId = "structured-json-credential-capture";
  // One container shared under two owners is read once per collection; V is captured or the collection throws;
  // emission never holds V; a safe sibling stays.
  const owners = [["auth", "access_token"], ["access_token", "auth"], ["code", "client_secret"], ["state", "refresh_token"]] as const;
  const sharings = ["two members", "two name/value pairs", "nested and top level", "shared array"] as const;
  const perturbations = ["getter changes after first read", "throwing getter", "static container"] as const;
  const carriers = ["collectResponse body", "collectRequest body"] as const;
  const broken = (owner: string, sharing: (typeof sharings)[number], perturbation: (typeof perturbations)[number], carrier: (typeof carriers)[number]): string[] => {
    const [a, b] = owner.split(" then ");
    const V = fake("shared", a.replace(/_/g, ""), b.replace(/_/g, ""));
    let reads = 0;
    const get = () => {
      reads += 1;
      if (perturbation === "throwing getter") throw new Error("unreadable");
      return reads <= 1 ? V : "safe text";
    };
    const shared: object = sharing === "shared array" ? [undefined] : {};
    if (perturbation === "static container") Object.defineProperty(shared, sharing === "shared array" ? "0" : "v", { enumerable: true, value: V });
    else Object.defineProperty(shared, sharing === "shared array" ? "0" : "v", { enumerable: true, get });
    const body: Record<string, unknown> =
      sharing === "two name/value pairs" ? { list: [{ name: a, value: shared }, { name: b, value: shared }] }
      : sharing === "nested and top level" ? { [a]: shared, deep: { [b]: shared } }
      : { [a]: shared, [b]: shared };
    body.note = "safe sibling";
    const registry = createCredentialRegistry();
    let threw = false;
    try {
      const exchange = { headers: { "content-type": "application/json" }, body };
      if (carrier === "collectResponse body") registry.collectResponse(exchange);
      else registry.collectRequest(exchange);
    } catch {
      threw = true;
    }
    const clauses = reads === 1 || perturbation === "static container" ? [] : [`getter read ${reads} times`];
    if (perturbation === "throwing getter") return threw ? clauses : [...clauses, "did not throw"];
    if (!threw && registry.scrub(`echo ${V}`) !== `echo ${REDACTED}`) clauses.push("V not captured");
    const emitted = JSON.stringify(walkJson(body, contextOf({ registry })));
    if (emitted.includes(V)) clauses.push("emits V");
    if (!emitted.includes("safe sibling")) clauses.push("drops safe sibling");
    return clauses;
  };
  // Failing at f35cb9c5e: every changing-getter row reads the shared container once per owner.
  const isTodo = (_owner: string, _sharing: string, perturbation: string, _carrier: string) => perturbation === "getter changes after first read";
  const rows = owners.flatMap(([a, b]) => sharings.flatMap((sharing) => perturbations.flatMap((perturbation) => carriers.map((carrier) => [`${a} then ${b}`, sharing, perturbation, carrier] as const))));
  // The clauses those rows break at f35cb9c5e: the second read; for access_token then auth, V's capture (the changed
  // value is captured instead and masks the safe sibling), and that over-mask in one name/value collectRequest cell.
  const knownFailing = (owner: string, sharing: string, perturbation: string, carrier: string): string[] =>
    !isTodo(owner, sharing, perturbation, carrier) ? []
    : owner === "access_token then auth" ? ["getter read 2 times", "V not captured", "drops safe sibling"]
    : owner === "code then client_secret" && sharing === "two name/value pairs" && carrier === "collectRequest body" ? ["getter read 2 times", "drops safe sibling"]
    : ["getter read 2 times"];
  for (const row of rows.filter((candidate) => isTodo(...candidate))) for (const clause of knownFailing(...row)) todo71(familyId, `${row.join(", ")}: ${clause}`);
  it.each(rows.filter((row) => !isTodo(...row)))("%s, %s, %s, %s", (owner, sharing, perturbation, carrier) => {
    expect(broken(owner, sharing, perturbation, carrier)).toEqual([]);
  });
  // The reversed-owner order and every other owner: V captured or the collection threw, no V emitted, sibling kept.
  it.each(rows.filter((row) => isTodo(...row)))("%s, %s, %s, %s: every clause but the API-71 ones holds", (owner, sharing, perturbation, carrier) => {
    expect(broken(owner, sharing, perturbation, carrier).filter((clause) => !knownFailing(owner, sharing, perturbation, carrier).includes(clause))).toEqual([]);
  });
});

describe("API-71 coverage: redirect-record-incomplete-sibling-capture", () => {
  const familyId = "redirect-record-incomplete-sibling-capture";
  // A redirect entry that is not a record with readable url/location makes the collection throw, after the valid
  // hops and the response's header or body siblings were captured; a valid record does not throw.
  const hopValue = fake("hop");
  const hopUrl = (value: string, path: string) => `${["https://u", value].join(":")}@h.example.test/${path}`;
  const entries = {
    "string URL with userinfo": () => hopUrl(hopValue, "x"),
    "array holding that string": () => [hopUrl(hopValue, "x")],
    number: () => 42,
    null: () => null,
    boolean: () => true,
    "object with non-string url": () => ({ url: 42, location: 7 }),
    "object with valid url": () => ({ url: hopUrl(hopValue, "x"), location: "https://h.example.test/next" }),
  };
  type EntryName = keyof typeof entries;
  const positions = ["only entry", "before a valid hop", "after a valid hop"] as const;
  const siblings = ["response header x-api-key", "response body access_token"] as const;
  const broken = (entry: EntryName, position: (typeof positions)[number], sibling: (typeof siblings)[number]): string[] => {
    const V2 = fake("valid", "hop");
    const valid = { url: hopUrl(V2, "v"), location: "https://h.example.test/w" };
    const item = entries[entry]();
    const redirects = position === "only entry" ? [item] : position === "before a valid hop" ? [item, valid] : [valid, item];
    const S = fake("sibling", sibling === "response header x-api-key" ? "key" : "body");
    const response = sibling === "response header x-api-key"
      ? { url: "https://h.example.test/final", headers: { "x-api-key": S }, redirects }
      : { url: "https://h.example.test/final", headers: { "content-type": "application/json" }, body: { access_token: S }, redirects };
    const registry = createCredentialRegistry();
    let threw = false;
    try {
      registry.collectResponse(response);
    } catch {
      threw = true;
    }
    const record = entry === "object with valid url";
    const clauses: string[] = [];
    if (!record && !threw) clauses.push("non-record entry did not throw");
    if (record && threw) clauses.push("valid record threw");
    if (record && registry.scrub(hopValue) !== REDACTED) clauses.push("hop userinfo not captured");
    if (position !== "only entry" && registry.scrub(V2) !== REDACTED) clauses.push("valid sibling hop not captured");
    if (registry.scrub(S) !== REDACTED) clauses.push("sibling not captured");
    return clauses;
  };
  // Failing at f35cb9c5e: a string, array, number, null or boolean entry is read through record?.url and skipped.
  const isTodo = (entry: EntryName) => !entry.startsWith("object");
  const rows = (Object.keys(entries) as EntryName[]).flatMap((entry) => positions.flatMap((position) => siblings.map((sibling) => [entry, position, sibling] as const)));
  // The clause those rows break at f35cb9c5e: the entry is skipped instead of throwing (the hops and siblings are captured).
  const knownFailing = (entry: EntryName): string[] => (isTodo(entry) ? ["non-record entry did not throw"] : []);
  for (const row of rows.filter(([entry]) => isTodo(entry))) for (const clause of knownFailing(row[0])) test71(familyId, `${row.join(", ")}: an entry that is not a record makes the collection incomplete`, () => expect(broken(...row)).not.toContain(clause));
  it.each(rows.filter(([entry]) => !isTodo(entry)))("%s, %s, %s", (entry, position, sibling) => {
    expect(broken(entry, position, sibling)).toEqual([]);
  });
  it.each(rows.filter(([entry]) => isTodo(entry)))("%s, %s, %s: every clause but the API-71 one holds", (entry, position, sibling) => {
    expect(broken(entry, position, sibling).filter((clause) => !knownFailing(entry).includes(clause))).toEqual([]);
  });

  // Owner decision 2026-12-01: a throwing redirect getter fails closed. The entry throws in every row, and a valid hop
  // read before the throw is captured; the values read after it are API-71's (the test71 rows below).
  const getters = ["hop url", "hop location", "redirects index"] as const;
  const entryPoints = ["collectResponse", "finalUrl(request url, redirects)"] as const;
  type Getter = (typeof getters)[number];
  type Position = (typeof positions)[number];
  type Sibling = (typeof siblings)[number];
  type EntryPoint = (typeof entryPoints)[number];
  const throwing = (getter: Getter, position: Position, sibling: Sibling, entry: EntryPoint) => {
    const V2 = fake("valid", "hop");
    const valid = { url: hopUrl(V2, "v"), location: "https://h.example.test/w" };
    const thrower = () => {
      throw new Error("test-getter-throws");
    };
    const at = position === "after a valid hop" ? 1 : 0;
    const redirects: unknown[] = position === "only entry" ? [undefined] : position === "before a valid hop" ? [undefined, valid] : [valid, undefined];
    if (getter === "redirects index") Object.defineProperty(redirects, String(at), { get: thrower, enumerable: true, configurable: true });
    else {
      const hop: Record<string, unknown> = getter === "hop url" ? { location: "https://h.example.test/next" } : { url: "https://h.example.test/hop" };
      Object.defineProperty(hop, getter === "hop url" ? "url" : "location", { get: thrower, enumerable: true, configurable: true });
      redirects[at] = hop;
    }
    const S = fake("sibling", sibling === "response header x-api-key" ? "key" : "body");
    const response = sibling === "response header x-api-key"
      ? { url: "https://h.example.test/final", headers: { "x-api-key": S }, redirects }
      : { url: "https://h.example.test/final", headers: { "content-type": "application/json" }, body: { access_token: S }, redirects };
    const registry = createCredentialRegistry();
    let threw = false;
    try {
      if (entry === "collectResponse") registry.collectResponse(response);
      else finalUrl("https://h.example.test/start", redirects);
    } catch {
      threw = true;
    }
    return { threw, V2, S, registry };
  };
  const getterRows = getters.flatMap((getter) =>
    positions.flatMap((position) => siblings.flatMap((sibling) => entryPoints.map((entry) => [getter, position, sibling, entry] as const))),
  );
  it.each(getterRows)("throwing %s getter, %s, %s, %s: fails closed", (getter, position, sibling, entry) => {
    const { threw, V2, registry } = throwing(getter, position, sibling, entry);
    expect(threw).toBe(true);
    if (entry === "collectResponse" && position === "after a valid hop") expect(registry.scrub(V2)).toBe(REDACTED);
  });
  // Failing at 35cb5eec4: collection stops at the throw, so the response's sibling and a valid hop after the throwing
  // one are never read. finalUrl captures nothing, so it has no capture cells.
  for (const [getter, position, sibling, entry] of getterRows.filter(([, , , entry]) => entry === "collectResponse")) {
    test71(familyId, `throwing ${getter} getter, ${position}, ${sibling}, ${entry}: sibling captured after the throw`, () => {
      const { S, registry } = throwing(getter, position, sibling, entry);
      expect(registry.scrub(S)).toBe(REDACTED);
    });
    if (position === "before a valid hop") test71(familyId, `throwing ${getter} getter, ${position}, ${sibling}, ${entry}: valid hop captured after the throw`, () => {
      const { V2, registry } = throwing(getter, position, sibling, entry);
      expect(registry.scrub(V2)).toBe(REDACTED);
    });
  }

  // Round 23: a throwing response.redirects getter is on the same read path; it is reached and collectResponse throws.
  const redirectsSiblings = ["none", ...siblings] as const;
  it.each(redirectsSiblings)("throwing response.redirects getter, sibling %s, collectResponse: fails closed", (sibling) => {
    const S = fake("sibling", "redirects");
    const response: Record<string, unknown> = sibling === "response header x-api-key"
      ? { url: "https://h.example.test/final", headers: { "x-api-key": S } }
      : sibling === "response body access_token"
        ? { url: "https://h.example.test/final", headers: { "content-type": "application/json" }, body: { access_token: S } }
        : { url: "https://h.example.test/final", headers: { accept: "*/*" } };
    let reached = 0;
    Object.defineProperty(response, "redirects", {
      get() {
        reached += 1;
        throw new Error("test-getter-throws");
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => createCredentialRegistry().collectResponse(response)).toThrow();
    expect(reached).toBeGreaterThan(0);
  });
  // Failing at 07c9155e3: the collection stops at the throw, so the response's header or body sibling is not captured.
  it.each(siblings)("API-71 redirect-record-incomplete-sibling-capture: throwing response.redirects getter, sibling %s, collectResponse: sibling captured after the throw", (sibling) => {
    const S = fake("sibling", "redirects");
    const registry = createCredentialRegistry();
    expect(() => registry.collectResponse({
      ...(sibling === "response header x-api-key" ? { headers: { "x-api-key": S } } : { headers: { "content-type": "application/json" }, body: { access_token: S } }),
      url: "https://h.example.test/final",
      get redirects(): never { throw new Error("test-getter-throws"); },
    })).toThrow(/could not be read completely/);
    expect(registry.scrub(S)).toBe(REDACTED);
  });
});

describe("local review round 23: path candidate work stays linear", () => {
  // Per keyed or matrix candidate, the work is its own segment and its cut tail, never the whole pathname, for every
  // slash or backslash lead. Counted as the characters of every view sliced, joined or stubbed (each candidate's value,
  // tail and nested reading is one), which is deterministic on a loaded machine; past a cap the run stops (fails).
  const leads = ["/", "//", "///", "/\\", "/%2F"] as const;
  const shapes = {
    "credential cuts": (n: number) => Array.from({ length: n }, (_, i) => `token=test-v${i}/x/.`).join("/"),
    "cuts inside an earlier cut's tail": (n: number) => Array.from({ length: n }, (_, i) => `token=test-v${i}`).join("/"),
    "matrix credential cuts": (n: number) => Array.from({ length: n }, (_, i) => `a;token=c:/b${i}`).join("/"),
    "matrix spanning, no credential": (n: number) => Array.from({ length: n }, (_, i) => `a;x=c:/b${i}`).join("/"),
    "keyed spanning, no credential": (n: number) => Array.from({ length: n }, (_, i) => `next=//h${i}/b`).join("/"),
  };
  const carriers = {
    redactUrl: (url: string) => void redactUrl(url),
    // Past its read bound a collection fails closed (throws); the work up to that point is what is counted.
    "collectRequest url": (url: string) => {
      try {
        createCredentialRegistry().collectRequest({ url });
      } catch (error) {
        if (!String(error).includes("could not be read completely")) throw error;
      }
    },
    "Location with base": (url: string) => void redactHeaders({ location: url }, { base: "https://h.example.test/a/b" }),
    Referer: (url: string) => void redactHeaders({ referer: url }),
  };
  const work = (url: string, run: (url: string) => void): { chars: number; over: boolean } => {
    const cap = 200 * url.length;
    let [chars, over] = [0, false];
    const count = (view: View): View => {
      chars += view.text.length;
      if (chars > cap) {
        over = true;
        throw new Error("test-work-cap");
      }
      return view;
    };
    const [join, stub, slice] = [View.join, View.stub, View.prototype.slice];
    const spies = [
      vi.spyOn(View, "join").mockImplementation((views) => count(join.call(View, views))),
      vi.spyOn(View, "stub").mockImplementation((text, at) => count(stub.call(View, text, at))),
      vi.spyOn(View.prototype, "slice").mockImplementation(function (this: View, start: number, end?: number) {
        return count(slice.call(this, start, end));
      }),
    ];
    try {
      run(url);
    } catch (error) {
      if (!over) throw error;
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return { chars, over };
  };
  const rows = leads.flatMap((lead) => (Object.keys(shapes) as (keyof typeof shapes)[]).flatMap((shape) => (Object.keys(carriers) as (keyof typeof carriers)[]).map((carrier) => [lead, shape, carrier] as const)));
  it.each(rows)("lead %j, %s, %s: view characters grow linearly", (lead, shape, carrier) => {
    const [small, large] = [100, 400].map((n) => work(`https://h.example.test${lead}${shapes[shape](n)}?ok=1`, carriers[carrier]));
    // 4x the candidates: linear work grows about 4x (quadratic about 16x).
    expect([small.over, large.over]).toEqual([false, false]);
    expect(small.chars).toBeGreaterThan(0);
    expect(large.chars).toBeLessThanOrEqual(6 * small.chars);
  });

  // The emitted URL is unchanged by the bound (outputs recorded at 07c9155e3).
  const fixed: Record<"keyed segments" | "keyed matrix" | "one segment", [string, string]> = {
    "keyed segments": [`token=${fake("a")}/token=${fake("b")}/../ok/x`, "token=[REDACTED]/ok/x"],
    "keyed matrix": [`a;token=${fake("a")};ok=1/b/../c;ok=2`, "a;token=[REDACTED];ok=1/c;ok=2"],
    "one segment": [`a;token=${fake("a")};token=${fake("b")};ok=1`, "a;token=[REDACTED];token=[REDACTED];ok=1"],
  };
  const written = { "/": "/", "//": "//", "///": "///", "/\\": "//", "/%2F": "/%2F" } as const;
  it.each(leads.flatMap((lead) => (Object.keys(fixed) as (keyof typeof fixed)[]).map((shape) => [lead, shape] as const)))("lead %j, %s: redactUrl output unchanged", (lead, shape) => {
    const [path, out] = fixed[shape];
    expect(redactUrl(`https://h.example.test${lead}${path}?ok=3`)).toBe(`https://h.example.test${written[lead]}${out}?ok=3`);
  });
});

describe("PR #553 review round 1: walkJson container width, header map brands, masked key collisions", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hidden = word("test", "hidden", "value");
  const other = word("test", "other", "value");
  const TOO_LARGE = "[REDACTED: too many values]";
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  /** walkJson with a capture that counts unparsed() calls. */
  const walked = (value: unknown, options: RedactionOptions = {}): { out: unknown; unparsed: number } => {
    let unparsed = 0;
    const out = walkJson(value, { ...contextOf(options), capture: { found: () => undefined, unparsed: () => void (unparsed += 1) } });
    return { out, unparsed };
  };
  const sparse = (length: number): unknown[] => {
    const list: unknown[] = [];
    list.length = length;
    list[0] = hidden;
    return list;
  };

  describe("walkjson-unbounded-container-expansion: a container's width is reserved before it is read; past the budget it is withheld", () => {
    it.each([
      ["as the root", (list: unknown[]) => list, (out: unknown) => out],
      ["as a member", (list: unknown[]) => ({ list }), (out: unknown) => (out as Loose).list],
      ["as an array element", (list: unknown[]) => [1, list], (out: unknown) => (out as unknown[])[1]],
      ["under a credential member", (list: unknown[]) => ({ client_secret: list }), (out: unknown) => (out as Loose).client_secret],
    ] as const)("a sparse array of declared length 2^32-1 %s: withheld, capture incomplete, no slot enumerated", (_where, wrap, pick) => {
      const started = performance.now();
      const { out, unparsed } = walked(wrap(sparse(2 ** 32 - 1)));
      expect(performance.now() - started).toBeLessThan(2000);
      expect(unparsed).toBeGreaterThan(0);
      expect(JSON.stringify(out)).not.toContain(hidden);
      if (_where !== "under a credential member") expect(pick(out)).toBe(TOO_LARGE);
    });

    it("without a capture (redactJsonValue) the sparse member is the too-many-values marker", () => {
      expect(redactJsonValue({ list: sparse(2 ** 32 - 1), ok: 1 })).toEqual({ list: TOO_LARGE, ok: 1 });
    });

    it("an object with more own keys than the budget is withheld and capture is incomplete", () => {
      const wide: Record<string, number> = {};
      for (let i = 0; i <= 1_000_000; i += 1) wide[`k${i}`] = i;
      const { out, unparsed } = walked({ wide, ok: 1 });
      expect(out).toEqual({ wide: TOO_LARGE, ok: 1 });
      expect(unparsed).toBeGreaterThan(0);
    }, 60_000);

    it("the budget is per walk: containers whose widths together pass it are withheld past it", () => {
      const lists = Array.from({ length: 12 }, () => new Array<number>(100_000).fill(0));
      const { out, unparsed } = walked(lists);
      const kept = (out as unknown[]).filter((item) => Array.isArray(item));
      expect(kept.length).toBeLessThan(12);
      expect((out as unknown[]).filter((item) => item === TOO_LARGE).length).toBe(12 - kept.length);
      expect(unparsed).toBeGreaterThan(0);
    }, 60_000);

    // Architecture reset (PR round 3): a container is read from the own slots snapshotted at its admission, so a key added later is never read.
    it("a container grown by a getter after its width was reserved is emitted as admitted: the later key is never read", () => {
      const grown: Loose = { y: 1 };
      const root = { grown, trigger: { get x() { grown.extra = hidden; return 1; } } };
      const { out } = walked(root);
      expect(out).toEqual({ grown: { y: 1 }, trigger: { x: 1 } });
      expect(JSON.stringify(out)).not.toContain(hidden);
    });

    // Delta review of the round-1 fix: one shape read per admission, values only from admitted slots, a rejected container measured once.
    const lengths = (reads: number[], list: unknown[]): unknown[] => {
      let read = 0;
      return new Proxy(list, { get: (target, key, receiver) => (key === "length" ? reads[Math.min((read += 1) - 1, reads.length - 1)] : Reflect.get(target, key, receiver)) });
    };
    it.each([
      ["2, 2, then 1", [2, 2, 1]],
      ["2, then 1", [2, 1]],
      ["2, then 3", [2, 3]],
    ] as const)("an array whose length reads %s: the collection is incomplete, its admitted slots are still captured, and the credential is never emitted", (_reads, reads) => {
      // PR round 4: a width that moves by the snapshot's end withholds the array from output (its admitted slots read for capture only); one that moves later (2, 2, then 1) is incomplete once the walk ends.
      const registry = createCredentialRegistry();
      expect(() => registry.collectResponse({ body: [{ list: lengths([...reads], [1, { client_secret: hidden }]) }] } as never)).toThrow(/could not be read completely/);
      expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      expect(JSON.stringify(redactJsonValue([{ list: lengths([...reads], [1, { client_secret: hidden }]) }]))).not.toContain(hidden);
    });

    it.each([2, 3])("an object whose key %i-th read adds a getter: the getter is never run", (from) => {
      let reads = 0;
      let ran = 0;
      const target: Loose = { a: 1 };
      Object.defineProperty(target, "extra", { get: () => ((ran += 1), hidden), enumerable: false, configurable: true });
      const shifting = new Proxy(target, {
        ownKeys: () => ((reads += 1) >= from ? ["a", "extra"] : ["a"]),
        getOwnPropertyDescriptor: (t, key) => (key === "extra" ? { get: () => ((ran += 1), hidden), enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(t, key)),
      });
      const { out, unparsed } = walked({ shifting });
      expect(ran).toBe(0);
      expect(JSON.stringify(out)).not.toContain(hidden);
      // PR round 4: a key list that moves by the snapshot's end withholds the object; one that moves later is incomplete at the walk's end recheck.
      expect([reads, unparsed > 0]).toEqual([from, true]);
    });

    it.each([
      ["an array", (shared: object) => [shared, shared, shared]],
      ["an object", (shared: object) => ({ a: shared, b: shared, c: shared })],
      ["credential members (capture walks)", (shared: object) => ({ client_secret: shared, access_token: shared, other: shared })],
    ] as const)("a container past the budget referenced three times from %s is measured once", (_where, wrap) => {
      const wide: Record<string, number> = {};
      for (let i = 0; i <= 1_000_000; i += 1) wide[`k${i}`] = i;
      let measured = 0;
      const shared = new Proxy(wide, { ownKeys: (t) => ((measured += 1), Reflect.ownKeys(t)) });
      const { unparsed } = walked(wrap(shared));
      expect(measured).toBe(1);
      expect(unparsed).toBeGreaterThan(0);
    }, 60_000);

    // Second delta review: an invalid length is rejected (never reserved), and a child whose keys throw is withheld, its siblings still read.
    it.each([["NaN", NaN], ["a negative length", -1_000_000], ["a fraction", 1.5], ["a string", "3"], ["Infinity", Infinity]] as const)(
      "an array whose length reads %s is withheld and the budget still holds for a sparse sibling",
      (_length, length) => {
        const { out, unparsed } = walked([lengths([length as number], [1]), sparse(1_000_001)]);
        expect(out).toEqual([TOO_LARGE, TOO_LARGE]);
        expect(unparsed).toBeGreaterThan(0);
      },
    );

    it("a child whose keys cannot be read is withheld; a later credential sibling is still captured and masked", () => {
      const make = (): Loose => ({ broken: new Proxy({}, { ownKeys: () => { throw new Error("unreadable keys"); } }), client_secret: hidden, ok: 1 });
      expect(redactJsonValue(make())).toEqual({ broken: TOO_LARGE, client_secret: REDACTED, ok: 1 });
      const registry = createCredentialRegistry();
      expect(() => registry.collectResponse({ body: [make()] } as never)).toThrow(/could not be read completely/);
      expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
    });

    it("guard: dense containers within the budget are walked whole, capture complete", () => {
      const { out, unparsed } = walked({ list: Array.from({ length: 1000 }, (_, i) => i), nested: { a: [1, { b: 2 }] } });
      expect((out as Loose).list).toHaveLength(1000);
      expect((out as Loose).nested).toEqual({ a: [1, { b: 2 }] });
      expect(unparsed).toBe(0);
    });
  });

  describe("header-map-unsupported-collection-shape: forEach is read only from a Map or a Headers-like object", () => {
    class OnlyForEach {
      forEach(visit: (value: unknown, name: unknown) => void): void {
        visit(`Bearer ${hidden}`, "authorization");
      }
    }
    class OneArgument {
      forEach(visit: (value: unknown) => void): void {
        visit(`Bearer ${hidden}`);
      }
      get(): undefined {
        return undefined;
      }
      append(): void {}
    }

    it.each([
      ["a Set", () => new Set(["authorization", `Bearer ${hidden}`])],
      ["a cross-realm Set", () => runInNewContext(`new Set(["authorization", "Bearer " + v])`, { v: hidden })],
      ["an object with forEach only", () => new OnlyForEach()],
      ["a Headers-like whose forEach passes one argument", () => new OneArgument()],
      ["a WeakMap", () => new WeakMap()],
      ["a Set carrying get and append", () => Object.assign(new Set(["authorization", `Bearer ${hidden}`]), { get: () => undefined, append: () => undefined })],
    ] as const)("%s is incomplete and its elements are withheld", (_shape, make) => {
      const map = readHeaderMap(make());
      expect(map.complete).toBe(false);
      expect(JSON.stringify(map.headers)).not.toContain(hidden);
      expect(JSON.stringify(redactHeaders(make() as never))).not.toContain(hidden);
      const report = engineReport({ results: [{ name: "r", status: "error", error: `echo ${hidden}`, request: { method: "GET", url: "https://h.example.test/", headers: {} }, response: { status: 200, headers: make(), body: "" } }] } as never);
      expect(JSON.stringify(report)).not.toContain(hidden);
    });

    it.each([
      ["a Map", () => new Map([["x-a", "1"], ["authorization", `Bearer ${hidden}`]])],
      ["a cross-realm Map", () => runInNewContext(`new Map([["x-a", "1"], ["authorization", "Bearer " + v]])`, { v: hidden })],
      ["a Map whose own forEach misreports", () => Object.assign(new Map([["x-a", "1"], ["authorization", `Bearer ${hidden}`]]), { forEach: (visit: (value: string, name: string) => void) => visit("2", "x-a") })],
      ["a Headers", () => new Headers([["x-a", "1"], ["authorization", `Bearer ${hidden}`]])],
      ...(["Map", "Headers"] as const).flatMap((kind) => (["get", "append", "forEach"] as const).map((member) => [
        `a ${kind} whose own ${member} accessor throws`,
        () => Object.defineProperty(kind === "Map" ? new Map([["x-a", "1"], ["authorization", `Bearer ${hidden}`]]) : new Headers([["x-a", "1"], ["authorization", `Bearer ${hidden}`]]), member, { get: () => { throw new Error("unreadable member"); } }),
      ] as const)),
    ] as const)("%s is read complete through its brand's forEach", (_shape, make) => {
      const map = readHeaderMap(make());
      expect(map.complete).toBe(true);
      expect([...map.headers].sort()).toEqual([["authorization", `Bearer ${hidden}`], ["x-a", "1"]]);
      const out = redactHeaders(make() as never) as Loose;
      expect(out["x-a"]).toBe("1");
      expect(JSON.stringify(out)).not.toContain(hidden);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        registry[collect]({ url: "https://h.example.test/", headers: make() } as never);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      }
    });
  });

  describe("json-redaction-masked-key-collision: keys masked to the same text are all kept", () => {
    const suffix = `${REDACTED} (2)`;
    // Each row: its members in input order; written holds the untouched keys, whose values must stay under their own names.
    it.each([
      ["two masked keys", [[hidden, "safe-one"], [other, "safe-two"]], {}],
      ["two masked keys, then a written key equal to the first suffix", [[hidden, "safe-one"], [other, "safe-two"], [suffix, "safe-three"]], { [suffix]: "safe-three" }],
      ["a written key equal to the first suffix, then two masked keys", [[suffix, "safe-three"], [hidden, "safe-one"], [other, "safe-two"]], { [suffix]: "safe-three" }],
      ["a masked key, the written suffix key, a masked key", [[hidden, "safe-one"], [suffix, "safe-three"], [other, "safe-two"]], { [suffix]: "safe-three" }],
      ["a masked key, then a written marker key", [[hidden, "safe-one"], [REDACTED, "safe-two"]], { [REDACTED]: "safe-two" }],
      ["a written marker key, then a masked one", [[REDACTED, "safe-two"], [hidden, "safe-one"]], { [REDACTED]: "safe-two" }],
    ] as const)("%s: every member survives, each written key keeps its value, no name reveals a registered value", (_case, members, written) => {
      const make = (): Loose => Object.fromEntries(members);
      for (const extra of [[], [" (2)"]]) {
        const registry = registryOf(hidden, other, ...extra);
        for (const out of [redactJsonValue(make(), { registry }) as Loose, JSON.parse(redactBody(JSON.stringify(make()), { contentType: "application/json", registry })!) as Loose]) {
          expect(Object.values(out).sort()).toEqual(members.map(([, value]) => value).sort());
          expect(Object.keys(out)).toHaveLength(members.length);
          // A written key holding a registered value is itself masked, so only the others keep their names.
          for (const [key, value] of Object.entries(written)) if (!extra.some((part) => key.includes(part))) expect(out[key]).toBe(value);
          for (const value of [hidden, other, ...extra]) expect(Object.keys(out).join("\n")).not.toContain(value);
        }
      }
    });

    it("masked-key groups whose suffixes the registry masks are named in linear work", () => {
      const scrubs = (groups: number): number => {
        const registry = registryOf(hidden, other, word("test", "third", "value"), ...Array.from({ length: groups + 2 }, (_, n) => ` (${n + 2})`));
        let calls = 0;
        const scrub = registry.scrub.bind(registry);
        registry.scrub = (text: string) => ((calls += 1), scrub(text));
        const body = Object.fromEntries(Array.from({ length: groups }, (_, g) => [hidden, other, word("test", "third", "value")].map((value, k) => [`g${g}!${value}`, `safe-${g}-${k}`])).flat());
        const out = redactJsonValue(body, { registry }) as Loose;
        expect(Object.keys(out)).toHaveLength(groups * 3);
        return calls;
      };
      expect(scrubs(320) / scrubs(40)).toBeLessThan(8 * 2);
    });

    it("guard: a key no registry value touches keeps its name", () => {
      expect(redactJsonValue({ a: 1, b: { c: 2 } }, { registry: registryOf(hidden) })).toEqual({ a: 1, b: { c: 2 } });
    });
  });
});

describe("PR #553 review round 2: admitted slots only, one naming rule, native Headers entries, nested configured names, form media type", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hidden = word("test", "hidden", "value");
  const other = word("test", "other", "value");
  const TOO_LARGE = "[REDACTED: too many values]";
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  const walked = (value: unknown, options: RedactionOptions = {}): { out: unknown; unparsed: number } => {
    let unparsed = 0;
    const out = walkJson(value, { ...contextOf(options), capture: { found: () => undefined, unparsed: () => void (unparsed += 1) } });
    return { out, unparsed };
  };

  describe("walkjson-unbounded-container-expansion: only admitted slots, each while it is still an own member", () => {
    const arrayLength = (length: string[]): unknown[] => new Proxy([hidden], { get: (target, key, receiver) => (key === "length" ? length : Reflect.get(target, key, receiver)) });
    it.each([["an empty list", []], ["a list of one index", ["0"]]] as const)("an array whose length reads %s is withheld, capture incomplete, a credential sibling still captured", (_length, length) => {
      const { out, unparsed } = walked([arrayLength([...length]), { client_secret: other }]);
      expect(out).toEqual([TOO_LARGE, { client_secret: REDACTED }]);
      expect(unparsed).toBeGreaterThan(0);
      const registry = createCredentialRegistry();
      expect(() => registry.collectResponse({ body: [arrayLength([...length]), { client_secret: other }] } as never)).toThrow(/could not be read completely/);
      expect(registry.scrub(`echo ${other}`)).toBe(`echo ${REDACTED}`);
    });

    it("an earlier getter that deletes a later key leaks no inherited value: the admitted value is emitted", () => {
      const make = (): Loose => {
        const value = Object.create({ note: hidden }) as Loose;
        Object.defineProperty(value, "first", { enumerable: true, get: () => (delete value.note, 1) });
        value.note = "safe-note";
        return value;
      };
      const { out, unparsed } = walked(make());
      expect(out).toEqual({ first: 1, note: "safe-note" });
      expect(unparsed).toBeGreaterThan(0); // PR round 4: an accessor slot is incomplete
      expect(JSON.stringify(redactJsonValue({ list: [make()] }))).not.toContain(hidden);
    });

    it("an earlier getter that deletes a later array index leaks no inherited value: the admitted value keeps its position", () => {
      const make = (): unknown[] => {
        const list: unknown[] = Object.setPrototypeOf([0, "safe"], Object.assign(Object.create(Array.prototype), { 1: hidden }));
        Object.defineProperty(list, 0, { enumerable: true, get: () => (delete list[1], 1) });
        return list;
      };
      const { out, unparsed } = walked({ list: make() });
      expect(out).toEqual({ list: [1, "safe"] });
      expect(unparsed).toBeGreaterThan(0); // PR round 4: an accessor slot is incomplete
      expect(JSON.stringify(redactJsonValue({ list: make() }))).not.toContain(hidden);
    });

    it("an own array index that is not enumerable is still read: a credential pair is masked and captured", () => {
      const make = (): unknown[] => Object.defineProperty(["client_secret", other], 0, { enumerable: false });
      expect(redactJsonValue(make())).toEqual(["client_secret", REDACTED]);
      expect(redactJsonValue({ nested: [make()] })).toEqual({ nested: [["client_secret", REDACTED]] });
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        registry[collect]({ url: "https://h.example.test/", body: [make()] } as never);
        expect(registry.scrub(`echo ${other}`)).toBe(`echo ${REDACTED}`);
      }
    });

    // PR round 4: the descriptor trap also throws when the width is read again, so the container's width is unknown: it is withheld and a sibling container is still read.
    it("a slot whose descriptor read always throws: its container is withheld, capture incomplete, a sibling container masked and captured", () => {
      const make = (): Loose => {
        const reads = new Map<PropertyKey, number>();
        return new Proxy({ broken: "safe", client_secret: other, ok: 1 }, {
          getOwnPropertyDescriptor: (target, key) => {
            reads.set(key, (reads.get(key) ?? 0) + 1);
            if (key === "broken" && reads.get(key)! > 0) throw new Error("unreadable slot");
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        });
      };
      const { out, unparsed } = walked({ data: make(), sibling: { client_secret: other } });
      expect(out).toEqual({ data: TOO_LARGE, sibling: { client_secret: REDACTED } });
      expect(unparsed).toBeGreaterThan(0);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", body: [make(), { client_secret: other }] } as never)).toThrow(/could not be read completely/);
        expect(registry.scrub(`echo ${other}`)).toBe(`echo ${REDACTED}`);
      }
    });
  });

  describe("json-redaction-masked-key-collision: the walker and the dropped-member pass name keys by one rule", () => {
    it("a duplicate access_token, then a registered key beside a literal marker key: both values are kept", () => {
      const body = `{"access_token":"${hidden}","access_token":"${other}","data":{"${hidden}":"keep-one","${REDACTED}":"keep-two"}}`;
      const out = JSON.parse(redactBody(body, { contentType: "application/json" })!) as Loose;
      expect(out.access_token).toBe(REDACTED);
      expect(Object.values(out.data).sort()).toEqual(["keep-one", "keep-two"]);
      expect(out.data[REDACTED]).toBe("keep-two");
      expect(JSON.stringify(out)).not.toContain(hidden);
    });

    it("sibling containers of colliding masked keys draw suffixes from one count per walk: each tried once", () => {
      const groups = 200;
      const third = word("test", "third", "value");
      const body = Array.from({ length: groups }, (_, g) => ({ [hidden]: `a${g}`, [other]: `b${g}`, [third]: `c${g}` }));
      const out = redactJsonValue(body, { registry: registryOf(hidden, other, third) }) as Loose[];
      const suffixes = out.flatMap((member) => Object.keys(member).filter((key) => key !== REDACTED).map((key) => Number(/\((\d+)\)$/.exec(key)![1])));
      expect(suffixes.sort((a, b) => a - b)).toEqual(Array.from({ length: 2 * groups }, (_, i) => i + 2));
      expect(out.every((member) => Object.keys(member).length === 3)).toBe(true);
    });

    it("a registry of digit-like values ends, gives distinct names and never shows a registered number", () => {
      const keys = Array.from({ length: 120 }, (_, i) => word("test", "key", String(i)));
      const digits = Array.from({ length: 60 }, (_, i) => String(1000 + i));
      for (const registry of [registryOf(...keys, ...Array.from({ length: 120 }, (_, i) => String(i + 2).padStart(4, "0"))), registryOf(...keys, ...digits)]) {
        const body = Object.fromEntries(keys.map((key, i) => [key, `safe-${i}`]));
        for (const out of [redactJsonValue(body, { registry }) as Loose, JSON.parse(redactBody(JSON.stringify(body), { contentType: "application/json", registry })!) as Loose]) {
          expect(Object.keys(out)).toHaveLength(keys.length);
          expect(Object.values(out).sort()).toEqual(keys.map((_, i) => `safe-${i}`).sort());
          for (const value of digits) expect(Object.keys(out).join("\n")).not.toContain(`(${value})`);
        }
      }
    });
  });

  describe("header-map-unsupported-collection-shape: a native Headers is read through its intrinsic entries, and an incomplete map reaches the capture", () => {
    const make = (): Headers => {
      const headers = new Headers([["x-a", "1"], ["authorization", `Bearer ${hidden}`]]);
      Object.defineProperty(headers, Symbol.iterator, { value: function* () {} });
      return headers;
    };
    it("a Headers whose own iterator is replaced gives its real pairs, also where forEach reads the instance iterator (Node 18)", () => {
      // Node 18's undici forEach iterates `this`, so its own iterator decides what forEach sees.
      const spy = vi.spyOn(Headers.prototype, "forEach").mockImplementation(function (this: Headers, visit) {
        for (const [name, value] of this) visit(value, name, this);
      });
      try {
        const map = readHeaderMap(make());
        expect(map.complete).toBe(true);
        expect([...map.headers].sort()).toEqual([["authorization", `Bearer ${hidden}`], ["x-a", "1"]]);
        expect(JSON.stringify(redactHeaders(make() as never))).not.toContain(hidden);
        const registry = createCredentialRegistry();
        registry.collectResponse({ status: 200, headers: make() } as never);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      } finally {
        spy.mockRestore();
      }
    });

    it("redactHeaderMap reports a header whose getter throws as unparsed", () => {
      let unparsed = 0;
      const headers = Object.defineProperty({ authorization: `Bearer ${hidden}` }, "x-b", { enumerable: true, get: () => { throw new Error("unreadable header"); } });
      const out = redactHeaderMap(headers, { ...contextOf(), capture: { found: () => undefined, unparsed: () => void (unparsed += 1) } }, undefined);
      expect(unparsed).toBeGreaterThan(0);
      expect(JSON.stringify(out)).not.toContain(hidden);
    });

    it("an object-literal adapter with forEach, get and append is read as a record: incomplete, nothing it holds is shown", () => {
      const adapter = { forEach: (visit: (value: string, name: string) => void) => visit(`Bearer ${hidden}`, "authorization"), get: () => undefined, append: () => undefined };
      const map = readHeaderMap(adapter);
      expect(map.complete).toBe(false);
      expect(JSON.stringify(map.headers)).not.toContain(hidden);
    });
  });

  describe("configured-name-nested-capture-policy: a configured name after a nested ? ; or # is configured", () => {
    const digits = "123456789";
    const echoed = (registry: CredentialRegistry): boolean => registry.scrub(`echo ${digits}`) !== `echo ${digits}`;
    it.each([
      ["a query key", (registry: CredentialRegistry, name: string) => registry.collectRequest({ url: `https://h.example.test/cb?${name}=${digits}` } as never)],
      ["a fragment key", (registry: CredentialRegistry, name: string) => registry.collectRequest({ url: `https://h.example.test/cb#${name}=${digits}` } as never)],
      ["a JSON member", (registry: CredentialRegistry, name: string) => registry.collectResponse({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ [name]: Number(digits) }) } as never)],
    ] as const)("%s: return?custom-count registers its number, an unconfigured rate-limit count nested the same way does not", (_position, collect) => {
      const configured = createCredentialRegistry(["custom-count"]);
      collect(configured, "return?custom-count");
      expect(echoed(configured)).toBe(true);
      const unconfigured = createCredentialRegistry();
      collect(unconfigured, "return?x-ratelimit-remaining");
      expect(echoed(unconfigured)).toBe(false);
    });

    it("the JSON emitter masks the nested configured count and keeps the unconfigured one", () => {
      expect(redactJsonValue({ "return?custom-count": 1234 }, { redactHeaders: ["custom-count"] })).toEqual({ "return?custom-count": REDACTED });
      expect(redactJsonValue({ "return?x-auth-token-count": 1234 })).toEqual({ "return?x-auth-token-count": 1234 });
    });
  });

  describe("form-body-media-type-parameter-match: only the media type itself names a form body", () => {
    it.each([
      `note: Authorization: Bearer ${hidden}`,
      `see https://test-user:${hidden}@h.example.test/x and more`,
      `client_secret: ${hidden}`,
    ])("text/plain with a form-like parameter runs the text scanner: %s", (body) => {
      const out = redactBody(body, { contentType: "text/plain; profile=application/x-www-form-urlencoded" });
      expect(out).toBe(redactBody(body, { contentType: "text/plain" }));
      expect(out).not.toContain(hidden);
    });

    const formBody = `a=1&next=${encodeURIComponent(`https://test-user:${hidden}@h.example.test/x`)}&ok=1`;
    const form = "application/x-www-form-urlencoded";
    it("two form Content-Type fields joined by a native Headers still select the form pass, which removes and captures the userinfo", () => {
      const out = redactBody(formBody, { contentType: `${form}, ${form}` })!;
      expect(out).not.toContain(hidden);
      expect(out).toMatch(/^a=1&next=.*&ok=1$/);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        registry[collect]({ url: "https://h.example.test/", status: 200, headers: new Headers([["content-type", form], ["content-type", form]]), body: formBody } as never);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      }
    });

    it("a list mixing the form type with another type is ambiguous: the body is withheld and capture is incomplete", () => {
      for (const contentType of [`text/plain, ${form}`, `${form}; charset=utf-8, application/json`]) {
        expect(redactBody(formBody, { contentType })).not.toContain(hidden);
        expect(redactBody(formBody, { contentType })).not.toContain("ok=1");
        const registry = createCredentialRegistry();
        expect(() => registry.collectRequest({ url: "https://h.example.test/", headers: { "content-type": contentType }, body: formBody } as never)).toThrow(/could not be read completely/);
      }
    });

    it("a form body with a charset parameter still splits by key", () => {
      const body = `a=1&access_token=${hidden}&b=2`;
      expect(redactBody(body, { contentType: "Application/X-WWW-Form-Urlencoded; charset=utf-8" })).toBe(`a=1&access_token=${REDACTED}&b=2`);
    });
  });

  describe("codeql-high-alerts-body-number-regex-and-test-escaping: the number pass is one forward scan", () => {
    it("valid JSON with long runs of escaped quotes is scanned in linear time", () => {
      const time = (n: number): number => {
        const body = JSON.stringify({ a: `"\\`.repeat(n), b: 1234 });
        let best = Infinity;
        for (let run = 0; run < 3; run += 1) {
          const start = performance.now();
          redactBody(body, { contentType: "application/json", registry: registryOf("98765432") });
          best = Math.min(best, performance.now() - start);
        }
        return best;
      };
      time(1000);
      expect(time(400_000) / Math.max(time(50_000), 1)).toBeLessThan(24);
    }, 60_000);

    it("a number masked by the registry is still found beside strings that hold digits and escaped quotes", () => {
      const body = JSON.stringify({ text: `a \\" 98765432 \\"`, n: 98765432 });
      expect(JSON.parse(redactBody(body, { contentType: "application/json", registry: registryOf("98765432") })!)).toEqual({ text: `a \\" ${REDACTED} \\"`, n: REDACTED });
    });
  });
});

describe("PR #553 review round 3: own-slot snapshot at admission, quoted Content-Type lists, linear key naming", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hidden = word("test", "hidden", "value");
  const bearer = `Bearer ${hidden}`;
  const registryOf = (...values: string[]): CredentialRegistry => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    return registry;
  };
  /** A context whose capture records found values and counts unparsed() calls. */
  const recording = (options: RedactionOptions = {}) => {
    const state = { found: [] as unknown[], unparsed: 0 };
    const ctx = { ...contextOf(options), capture: { found: (_key: string, values: readonly unknown[]) => void state.found.push(...values), unparsed: () => void (state.unparsed += 1) } };
    return { ctx, state };
  };
  const inherited = (slots: Record<number, unknown>): object => Object.assign(Object.create(Array.prototype) as object, slots);

  describe("walkjson-unbounded-container-expansion: every slot is read from the own slots snapshotted at admission", () => {
    it("a [name, value] pair whose index-0 getter deletes own index 1 (no prototype value): the value is masked and captured", () => {
      const make = (): unknown[] => {
        const pair: unknown[] = [undefined, hidden];
        Object.defineProperty(pair, 0, { enumerable: true, configurable: true, get: () => (delete pair[1], "client_secret") });
        return pair;
      };
      const { ctx, state } = recording();
      expect(walkJson(make(), ctx)).toEqual(["client_secret", REDACTED]);
      expect(state.found).toContain(hidden);
      expect(state.unparsed).toBeGreaterThan(0); // PR round 4: an accessor slot is incomplete
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", body: { data: make() } } as never)).toThrow(/could not be read completely/);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      }
    });

    it.each([
      ["no prototype value", (): object => ({})],
      ["a prototype holding the same name", (): object => ({ client_secret: "test-inherited-value" })],
    ])("an object member deleted by an earlier getter, %s: the admitted value is masked and captured, never an inherited one", (_proto, proto) => {
      const make = (): Loose => {
        const value = Object.create(proto()) as Loose;
        Object.defineProperty(value, "first", { enumerable: true, get: () => (delete value.client_secret, 1) });
        value.client_secret = hidden;
        return value;
      };
      const { ctx, state } = recording();
      const out = walkJson({ data: make() }, ctx);
      expect(out).toEqual({ data: { first: 1, client_secret: REDACTED } });
      expect(state.found).toContain(hidden);
      expect(JSON.stringify(out)).not.toContain("test-inherited-value");
    });

    it.each([
      ["a JSON member getter", (call: () => string): unknown => ({ data: Object.defineProperty({}, "client_secret", { enumerable: true, get: Object.assign(() => hidden, { call }) }) })],
      ["a [name, value] pair getter", (call: () => string): unknown => ({ data: Object.defineProperty(["client_secret", "x"], 1, { enumerable: true, get: Object.assign(() => hidden, { call }) }) })],
    ])("%s whose function carries its own call member: the admitted getter itself runs and its value is captured", (_case, make) => {
      const call = (): string => "test-decoy-value";
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        // PR round 4: an accessor slot is incomplete, so the collection throws after collecting.
        expect(() => registry[collect]({ url: "https://h.example.test/", body: make(call) } as never)).toThrow(/could not be read completely/);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      }
      expect(JSON.stringify(redactJsonValue(make(call)))).not.toContain(hidden);
    });

    it("a Proxy pair whose length reads 1 at admission and 2 afterwards reports capture incomplete", () => {
      const make = (): unknown[] => {
        let reads = 0;
        return new Proxy(["client_secret", hidden], { get: (target, key, receiver) => (key === "length" ? ((reads += 1) === 1 ? 1 : 2) : Reflect.get(target, key, receiver)) });
      };
      const { ctx, state } = recording();
      expect(JSON.stringify(walkJson({ data: make() }, ctx))).not.toContain(hidden);
      expect(state.unparsed).toBeGreaterThan(0);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", body: { data: make() } } as never)).toThrow(/could not be read completely/);
      }
    });

    it("a record Proxy whose credential member turns enumerable after its descriptor was read reports capture incomplete", () => {
      const make = (): object => {
        let flipped = false;
        return new Proxy({ client_secret: hidden, ok: 1 }, {
          getOwnPropertyDescriptor: (target, key) => {
            const slot = Reflect.getOwnPropertyDescriptor(target, key);
            if (key === "ok") flipped = true;
            return key === "client_secret" && slot ? { ...slot, enumerable: flipped } : slot;
          },
        });
      };
      const { ctx, state } = recording();
      expect(JSON.stringify(walkJson({ data: make() }, ctx))).not.toContain(hidden);
      expect(state.unparsed).toBeGreaterThan(0);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", body: { data: make() } } as never)).toThrow(/could not be read completely/);
      }
    });

    it("an array sparse at admission reports nothing unparsed and keeps its positions", () => {
      const { ctx, state } = recording();
      // eslint-disable-next-line no-sparse-arrays
      expect(walkJson({ list: ["a", , "b"] }, ctx)).toEqual({ list: ["a", undefined, "b"] });
      expect(state.unparsed).toBe(0);
    });

    it("a hole the prototype backs at admission is never read: capture incomplete, siblings kept", () => {
      const list: unknown[] = Object.setPrototypeOf(["client_secret"], inherited({ 1: hidden }));
      list.length = 2;
      const { ctx, state } = recording();
      const out = walkJson({ list, ok: ["client_secret", "test-other-value"] }, ctx);
      expect(JSON.stringify(out)).not.toContain(hidden);
      expect(out).toMatchObject({ ok: ["client_secret", REDACTED] });
      expect(state.unparsed).toBeGreaterThan(0);
    });

    it("a Proxy array's traps run at most once per slot", () => {
      const counts = new Map<string, number>();
      const count = (key: string): void => void counts.set(key, (counts.get(key) ?? 0) + 1);
      const proxy = new Proxy(["client_secret", hidden], {
        getOwnPropertyDescriptor: (target, key) => (count(`descriptor ${String(key)}`), Reflect.getOwnPropertyDescriptor(target, key)),
        get: (target, key, receiver) => (count(`get ${String(key)}`), Reflect.get(target, key, receiver)),
        has: (target, key) => (count(`has ${String(key)}`), Reflect.has(target, key)),
      });
      const { ctx, state } = recording();
      expect(walkJson([proxy], ctx)).toEqual([["client_secret", REDACTED]]);
      expect(state.found).toContain(hidden);
      // The length is read at admission, after the snapshot and once the walk ends (PR round 4).
      expect([...counts].every(([key, n]) => n === (key === "get length" ? 3 : 1))).toBe(true);
    });
  });

  describe("header-map-incomplete-sibling-capture: header lists and records are read from their own slots only", () => {
    const ok: [string, string] = ["x-ok", "1"];
    const pairWith = (own: unknown[], slots: Record<number, unknown>): unknown[] => {
      const pair: unknown[] = Object.setPrototypeOf(own, inherited(slots));
      pair.length = 2;
      return pair;
    };
    it.each([
      // eslint-disable-next-line no-sparse-arrays
      ["an outer hole a prototype pair backs", (): unknown[] => Object.setPrototypeOf([, ok], inherited({ 0: ["authorization", bearer] }))],
      ["an inherited pair[0]", (): unknown[] => [pairWith([], { 0: "authorization" }), ok]],
      ["an inherited pair[1]", (): unknown[] => [pairWith(["authorization"], { 1: bearer }), ok]],
      // eslint-disable-next-line no-sparse-arrays
      ["an outer hole with nothing behind it", (): unknown[] => [, ok]],
    ])("%s: nothing inherited is emitted, the map is incomplete and its readable siblings are read", (_case, make) => {
      const map = readHeaderMap(make());
      expect(map).toEqual({ headers: [ok], complete: false });
      const { ctx, state } = recording();
      const out = redactHeaderMap(make(), ctx, undefined);
      expect(JSON.stringify(out)).not.toContain(hidden);
      expect(out).toMatchObject({ "x-ok": "1" });
      expect(state.unparsed).toBeGreaterThan(0);
      const registry = createCredentialRegistry();
      expect(() => registry.collectRequest({ url: "https://h.example.test/", headers: make() } as never)).toThrow(/could not be read completely/);
    });

    it.each([
      ["a pair list", (): unknown => [["x-ok", "1"], ["authorization", bearer]]],
      ["a record", (): unknown => Object.assign(Object.create(null) as object, { "x-ok": "1", authorization: bearer })],
    ])("%s Proxy whose width shrinks on its first read: incomplete, the readable header kept", (_case, make) => {
      const shrinking = (): unknown => {
        let reads = 0;
        return new Proxy(make() as object, {
          get: (target, key, receiver) => (key === "length" && (reads += 1) === 1 ? 1 : Reflect.get(target, key, receiver)),
          ownKeys: (target) => ((reads += 1) === 1 ? ["x-ok"] : Reflect.ownKeys(target)),
        });
      };
      const map = readHeaderMap(shrinking());
      expect(map).toEqual({ headers: [["x-ok", "1"]], complete: false });
      const { ctx, state } = recording();
      expect(JSON.stringify(redactHeaderMap(shrinking(), ctx, undefined))).not.toContain(hidden);
      expect(state.unparsed).toBeGreaterThan(0);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", headers: shrinking() } as never)).toThrow(/could not be read completely/);
      }
    });

    it("a record whose getter deletes a later key: the admitted value is read, masked and captured, and the shifted width reports the map incomplete", () => {
      const make = (): Loose => {
        const record: Loose = {};
        Object.defineProperty(record, "x-a", { enumerable: true, configurable: true, get: () => (delete record.authorization, "1") });
        record.authorization = bearer;
        return record;
      };
      expect(readHeaderMap(make())).toEqual({ headers: [["x-a", "1"], ["authorization", bearer]], complete: false });
      expect(JSON.stringify(redactHeaders(make() as never))).not.toContain(hidden);
      const registry = createCredentialRegistry();
      expect(() => registry.collectRequest({ url: "https://h.example.test/", headers: make() } as never)).toThrow(/could not be read completely/);
      expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
    });
  });

  describe("form-body-media-type-parameter-match: a comma inside a quoted parameter does not split the list", () => {
    const form = "application/x-www-form-urlencoded";
    const body = `safe=1&client_secret=${hidden}&ok=2`;
    it.each([
      ["a quoted comma", `${form}; profile="a,b"`],
      ["an escaped quote and a comma", `${form}; profile="a\\",b"`],
      ["a quoted ; and , before a charset", `${form}; note="x;y,z"; charset=utf-8`],
      ["two form fields, one with a quoted comma", `${form}; profile="a,b", ${form}`],
    ])("%s selects the form pass: safe fields kept, the secret masked, capture complete", (_case, contentType) => {
      const { ctx, state } = recording();
      expect(redactBodyIn(body, ctx, contentType)).toBe(`safe=1&client_secret=${REDACTED}&ok=2`);
      expect(state.unparsed).toBe(0);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": contentType }, body } as never);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      }
    });

    it.each([
      ["an unterminated quote", `${form}; profile="a,b`],
      ["an unterminated quote hiding a later form type", `text/plain; profile="unfinished, ${form}`],
      ["two fields a native Headers coalesced, the first quote closed by the second", `text/plain; p="unfinished, ${form}; profile="`],
      ["a stray quote in an unquoted parameter hiding a form type", `text/plain; p=a"b, ${form}; q="c"`],
      ["a stray quote hiding a text type after a form type", `${form}; p=a"b, text/plain; q="c"`],
      ["a quoted comma, then text/plain", `${form}; profile="a,b", text/plain`],
    ])("%s is ambiguous: the body is withheld and capture is incomplete", (_case, contentType) => {
      const { ctx, state } = recording();
      expect(redactBodyIn(body, ctx, contentType)).not.toContain("safe=1");
      expect(state.unparsed).toBeGreaterThan(0);
    });

    it("native Headers fields coalesced with a quote spanning them withhold a form body with encoded userinfo", () => {
      const encoded = `a=1&next=${encodeURIComponent(`https://test-user:${hidden}@h.example.test/x`)}`;
      const headers = (): Headers => new Headers([["content-type", `text/plain; p="unfinished`], ["content-type", `${form}; profile="`]]);
      expect(redactBody(encoded, { contentType: headers().get("content-type")! })).not.toContain(hidden);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: headers(), body: encoded } as never)).toThrow(/could not be read completely/);
      }
    });

    it("a quote opened in one Content-Type field never closes in the next: the fields stay apart and the body is withheld", () => {
      const encoded = `a=1&next=${encodeURIComponent(`https://test-user:${hidden}@h.example.test/x`)}`;
      for (const headers of [[["content-type", `text/plain; profile="unfinished`], ["content-type", form]], [["content-type", `${form}; p="x`], ["content-type", `text/plain"`]]]) {
        for (const collect of ["collectRequest", "collectResponse"] as const) {
          const registry = createCredentialRegistry();
          expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers, body: encoded } as never)).toThrow(/could not be read completely/);
        }
        expect(redactBody(encoded, { contentType: headerValue(headers as Array<[string, string]>, "content-type") })).not.toContain(hidden);
      }
    });

    it("every Content-Type field is read: a form field followed by a text/plain field withholds the body for both request and response", () => {
      expect(headerValue([["Content-Type", form], ["x-a", "1"], ["content-type", "text/plain"]], "content-type")).toBe(`${form},\ntext/plain`);
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        for (const headers of [[["content-type", "text/plain"], ["content-type", form]], [["content-type", form], ["Content-Type", "text/plain"]]]) {
          const registry = createCredentialRegistry();
          expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers, body } as never)).toThrow(/could not be read completely/);
        }
      }
    });
  });

  describe("json-redaction-masked-key-collision: the naming work across walkJson and the dropped-member pass is linear", () => {
    /** Characters every registry scrub is handed while run runs (the walker's and the dropped-member pass's local registry share the class). */
    const scrubbed = (run: () => string): { chars: number; size: number } => {
      const proto = Object.getPrototypeOf(createCredentialRegistry()) as { scrub(text: string): string };
      const original = proto.scrub;
      let chars = 0;
      const spy = vi.spyOn(proto, "scrub").mockImplementation(function (this: unknown, text: string) {
        chars += text.length;
        return original.call(this, text);
      });
      try {
        const out = run();
        return { chars, size: out.length };
      } finally {
        spy.mockRestore();
      }
    };
    /** n long keys that all mask alike, n literal "<masked> (k)" keys holding the suffixes tried first, and two duplicate credential members, in each of 4 sibling objects. */
    const input = (n: number): { body: string; registry: CredentialRegistry } => {
      const pad = "k".repeat(200);
      const values = Array.from({ length: n }, (_, i) => word("test", "reg", String(i)));
      const member = (key: string, value: string): string => `${JSON.stringify(key)}:${JSON.stringify(value)}`;
      const object = (g: number): string =>
        `{${[...values.map((value, i) => member(`${pad}${value}`, `safe-${i}`)), ...values.map((_, k) => member(`${pad}${REDACTED} (${k + 2})`, `literal-${k}`)), member("access_token", word("test", "first", String(g))), member("access_token", word("test", "second", String(g)))].join(",")}}`;
      return { body: `{${Array.from({ length: 4 }, (_, g) => `"s${g}":${object(g)}`).join(",")}}`, registry: registryOf(...values) };
    };
    it("the characters scrubbed grow linearly with input plus output, and every member is kept", () => {
      const measure = (n: number): number => {
        const { body, registry } = input(n);
        let out = "";
        const { chars, size } = scrubbed(() => (out = redactBody(body, { contentType: "application/json", registry })!));
        const parsed = JSON.parse(out) as Record<string, Loose>;
        for (const object of Object.values(parsed)) expect(Object.keys(object)).toHaveLength(2 * n + 1);
        expect(out).not.toContain(word("test", "reg"));
        return chars / (body.length + size);
      };
      const [small, large] = [measure(40), measure(320)];
      expect(large).toBeLessThan(small * 1.5);
      expect(large).toBeLessThan(10);
    }, 60_000);
  });
});

describe("PR #553 review round 4: stable-read provenance (no accessor, width rechecked after the reads), form parameters", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const hidden = word("test", "hidden", "value");
  const replacement = word("test", "replacement", "value");
  const recording = () => {
    const state = { found: [] as unknown[], unparsed: 0 };
    const ctx = { ...contextOf({}), capture: { found: (_key: string, values: readonly unknown[]) => void state.found.push(...values), unparsed: () => void (state.unparsed += 1) } };
    return { ctx, state };
  };
  const collects = ["collectRequest", "collectResponse"] as const;
  const TOO_LARGE = "[REDACTED: too many values]";

  describe("header-map-incomplete-sibling-capture: an accessor, a pair's width drift or a non-text name is incomplete", () => {
    it("H1: a pair whose name getter appends a third slot is incomplete; its readable sibling is read", () => {
      const pair: unknown[] = [undefined, "1"];
      Object.defineProperty(pair, 0, { enumerable: true, configurable: true, get: () => (pair.push("extra"), "x-a") });
      expect(readHeaderMap([pair, ["x-ok", "1"]])).toMatchObject({ complete: false, headers: expect.arrayContaining([["x-ok", "1"]]) });
    });

    it("H1: a Proxy pair whose descriptor trap appends a third slot after its name was read is incomplete", () => {
      const pair = new Proxy(["x-a", "1"], { getOwnPropertyDescriptor: (target, key) => ((key === "1" && target.push("extra")), Reflect.getOwnPropertyDescriptor(target, key)) });
      expect(readHeaderMap([pair, ["x-ok", "1"]])).toEqual({ headers: [["x-a", "1"], ["x-ok", "1"]], complete: false });
      expect(readHeaderMap([["x-a", "1", "extra"], ["x-ok", "1"]])).toEqual({ headers: [["x-ok", "1"]], complete: false });
    });

    it("H2: a non-text name with an undefined value is incomplete; a text name with an undefined value stays an absent header", () => {
      expect(readHeaderMap([[42, undefined], ["x-ok", "1"]])).toEqual({ headers: [["x-ok", "1"]], complete: false });
      expect(readHeaderMap([["x-ok", undefined], ["x-b", "1"]])).toEqual({ headers: [["x-b", "1"]], complete: true });
      expect(readHeaderMap(new Map<unknown, unknown>([[42, undefined]]))).toEqual({ headers: [], complete: false });
    });

    it("H3: a record getter that overwrites a later admitted member makes collection throw; the replacement is never emitted raw", () => {
      const make = (): Loose => {
        const record: Loose = {};
        Object.defineProperty(record, "x-a", { enumerable: true, configurable: true, get: () => ((record.authorization = `Bearer ${replacement}`), "1") });
        record.authorization = `Bearer ${hidden}`;
        return record;
      };
      expect(readHeaderMap(make())).toEqual({ headers: [["x-a", "1"], ["authorization", `Bearer ${hidden}`]], complete: false });
      expect(JSON.stringify(redactHeaders(make() as never))).not.toContain(hidden);
      expect(JSON.stringify(redactHeaders(make() as never))).not.toContain(replacement);
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: make(), body: `echo ${replacement}` } as never)).toThrow(/could not be read completely/);
      }
    });

    it("delta review: a three-slot pair whose descriptor trap installs a replacement and shrinks it to two is incomplete", () => {
      const make = (): unknown[] => new Proxy(["authorization", `Bearer ${hidden}`, "x"], {
        getOwnPropertyDescriptor: (target, key) => {
          const slot = Reflect.getOwnPropertyDescriptor(target, key);
          if (key === "1") (target[1] = `Bearer ${replacement}`), (target.length = 2);
          return slot;
        },
      });
      expect(readHeaderMap([make(), ["x-ok", "1"]])).toMatchObject({ complete: false, headers: expect.arrayContaining([["x-ok", "1"]]) });
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: [make(), ["x-ok", "1"]], body: `echo ${replacement}` } as never)).toThrow(/could not be read completely/);
      }
    });

    it("delta review: a Proxy pair whose length reads as the list [0, 1] is incomplete", () => {
      const pair = new Proxy(["x-a", "1"], { get: (target, key, receiver) => (key === "length" ? [0, 1] : Reflect.get(target, key, receiver)) });
      expect(readHeaderMap([pair, ["x-ok", "1"]])).toEqual({ headers: [["x-ok", "1"]], complete: false });
    });

    it("controls: plain records, pair lists, a Map and a native Headers stay complete", () => {
      const pairs: Array<[string, string]> = [["x-ok", "1"], ["authorization", `Bearer ${hidden}`]];
      for (const map of [Object.fromEntries(pairs), pairs, new Map(pairs), new Headers(pairs)]) expect(readHeaderMap(map).complete).toBe(true);
    });
  });

  describe("walkjson-unbounded-container-expansion: an accessor is incomplete, and a drifted container is withheld", () => {
    it("W1 (CodeRabbit's construction): a Proxy [name, value] pair admitted at width 3 that reads 2 afterwards is withheld without a capture", () => {
      const make = (): unknown[] => {
        let reads = 0;
        return new Proxy(["client_secret", hidden], { get: (target, key, receiver) => (key === "length" ? ((reads += 1) === 1 ? 3 : 2) : Reflect.get(target, key, receiver)) });
      };
      expect(JSON.stringify(redactJsonValue({ pair: make(), ok: 1 }))).not.toContain(hidden);
      expect(redactJsonValue({ pair: make(), ok: 1 })).toMatchObject({ ok: 1 });
      const { ctx, state } = recording();
      expect(JSON.stringify(walkJson({ pair: make() }, ctx))).not.toContain(hidden);
      expect(state.unparsed).toBeGreaterThan(0);
    });

    it("W2: a getter that overwrites a later admitted member reports the walk incomplete; the admitted value is masked", () => {
      const make = (): Loose => {
        const value: Loose = {};
        Object.defineProperty(value, "a", { enumerable: true, configurable: true, get: () => ((value.client_secret = replacement), "1") });
        value.client_secret = hidden;
        return value;
      };
      const { ctx, state } = recording();
      expect(walkJson(make(), ctx)).toEqual({ a: "1", client_secret: REDACTED });
      expect(state.unparsed).toBeGreaterThan(0);
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", body: { data: make() } } as never)).toThrow(/could not be read completely/);
      }
    });

    it.each([
      ["queued after the getter's container", (x: Loose, z: Loose): Loose => ({ x, z })],
      ["walked before the getter's container", (x: Loose, z: Loose): Loose => ({ z, x })],
    ])("W3: an object %s, reshaped by a sibling's getter, reports the walk incomplete; its readable leaf is still captured", (_case, root) => {
      const x: Loose = { client_secret: hidden };
      const z: Loose = {};
      Object.defineProperty(z, "g", { enumerable: true, get: () => ((x.access_token = replacement), "1") });
      const { ctx, state } = recording();
      walkJson(root(x, z), ctx);
      expect(state.unparsed).toBeGreaterThan(0);
      expect(state.found).toContain(hidden);
    });

    it("W3: an object a Proxy ownKeys trap of a later container reshapes is rechecked at the end of the walk", () => {
      const x: Loose = { client_secret: hidden };
      const trap = new Proxy({ ok: 1 }, { ownKeys: (target) => ((x.access_token = replacement), Reflect.ownKeys(target)) });
      const { ctx, state } = recording();
      walkJson({ x, trap }, ctx);
      expect(state.unparsed).toBeGreaterThan(0);
    });

    it("W3: a sibling's ownKeys trap that reshapes an admitted object on its second call (the admission recheck) is caught once the walk ends", () => {
      const x: Loose = { client_secret: hidden };
      let calls = 0;
      const trap = new Proxy({ ok: 1 }, { ownKeys: (target) => (((calls += 1) === 2 && (x.access_token = replacement)), Reflect.ownKeys(target)) });
      const { ctx, state } = recording();
      walkJson({ x, trap }, ctx);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(state.unparsed).toBeGreaterThan(0);
      expect(state.found).toContain(hidden);
    });

    it("delta review: a drifted root is withheld from output, its admitted slots still captured", () => {
      let reads = 0;
      const root = new Proxy([1, { client_secret: hidden }], { get: (target, key, receiver) => (key === "length" ? ((reads += 1) === 1 ? 2 : 1) : Reflect.get(target, key, receiver)) });
      const { ctx, state } = recording();
      expect(walkJson(root, ctx)).toBe(TOO_LARGE);
      expect(state.found).toContain(hidden);
      expect(state.unparsed).toBeGreaterThan(0);
    });

    it("controls: data-only containers and a sparse-at-admission hole stay complete", () => {
      const { ctx, state } = recording();
      // eslint-disable-next-line no-sparse-arrays
      expect(walkJson({ a: [1, , 3], b: { client_secret: hidden, c: [["access_token", hidden]] } }, ctx)).toEqual({ a: [1, undefined, 3], b: { client_secret: REDACTED, c: [["access_token", REDACTED]] } });
      expect(state.unparsed).toBe(0);
    });
  });

  describe("form-body-media-type-parameter-match: a form's well-formed quoted parameter never names a media type", () => {
    const form = "application/x-www-form-urlencoded";
    const body = `safe=1&client_secret=${hidden}&ok=2`;
    it.each([
      ["a quoted text/plain list", `${form}; note="text/plain, text/html"`],
      ["a quoted text/plain with a parameter", `${form}; profile="a, text/plain;b"`],
    ])("%s runs the text pass on the input, then the form pass (round 5): the field before the secret kept, the secret masked and captured, collection complete", (_case, contentType) => {
      const { ctx, state } = recording();
      // The text pass masks a keyword value as far as the base does (to whitespace), so a field after it may be masked too: fail closed, never emitted.
      const out = redactBodyIn(body, ctx, contentType);
      expect(out).toMatch(/^safe=1&client_secret=\[REDACTED\]/);
      expect(out).not.toContain(hidden);
      expect(state.found).toContain(hidden);
      expect(state.unparsed).toBe(0);
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": contentType }, body } as never);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      }
    });

    it.each([
      [`${form}; p="unfinished`, `text/plain; q="`],
      [`text/plain; p="unfinished`, `${form}; q="`],
    ])("native Headers fields %s and %s, coalesced into one quoted span, withhold the body and make collection incomplete (delta review)", (first, second) => {
      const marked = `safe=1&note=<client_secret>${hidden}</client_secret>`;
      const headers = (): Headers => { const value = new Headers(); value.append("content-type", first); value.append("content-type", second); return value; };
      expect(redactBody(marked, { contentType: headers().get("content-type")! })).not.toContain(hidden);
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: headers(), body: marked } as never)).toThrow(/could not be read completely/);
      }
    });

    it.each([
      [`${form}; note="text/plain, text/html"`, undefined],
      [`${form}; p="unfinished`, `text/plain"`],
      // Round 5: this coalesce is the same well-formed field as Pullfrog's single form field with a quoted "examples, text/plain; charset=utf-8" (a form body), so both passes run instead of withholding.
      [`${form}; p="unfinished`, `text/plain; q=x"`],
    ])("a form type whose quoted parameter holds a bare type (%s, %s): the text pass on the input, then the form pass (round 5), so neither reading emits or misses the credential (delta review)", (first, second) => {
      const marked = `safe=1&note=<client_secret>${hidden}</client_secret>&client_secret=${replacement}`;
      const headers = (): Headers => { const value = new Headers(); value.append("content-type", first); if (second) value.append("content-type", second); return value; };
      const { ctx, state } = recording();
      const out = redactBodyIn(marked, ctx, headers().get("content-type")!);
      expect(out).toContain("safe=1");
      expect(out).not.toContain(hidden);
      expect(out).not.toContain(replacement);
      expect(state.found).toEqual(expect.arrayContaining([hidden, replacement]));
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        // The text pass registers what it registers for a text/plain body (an XML element value is masked in output, not registered).
        registry[collect]({ url: "https://h.example.test/", status: 200, headers: headers(), body: marked } as never);
        expect(registry.scrub(`echo ${replacement}`)).toBe(`echo ${REDACTED}`);
      }
    });

    it("a text/plain field whose well-formed quoted parameter mentions the form type stays on the text path, collection complete (delta review)", () => {
      const contentType = `text/plain; note="examples, ${form}"`;
      const { ctx, state } = recording();
      const out = redactBodyIn(body, ctx, contentType);
      expect(out).toContain("safe=1");
      expect(out).not.toContain(hidden);
      expect(state.unparsed).toBe(0);
      for (const collect of collects) createCredentialRegistry()[collect]({ url: "https://h.example.test/", status: 200, headers: new Headers({ "content-type": contentType }), body } as never);
    });

    it.each([
      ["an even count of stray quotes hiding text/plain after a form type", `${form}; p=a"b, text/plain; q=c"`],
      ["a quoted value followed by more text", `${form}; p="x"y, text/plain`],
      ["a quote after an = inside a malformed parameter value (delta review)", `${form}; p=a="x, text/plain;y"`],
      ["a quote after a bare = with no parameter name", `${form}; ="x, text/plain;y"`],
    ])("%s is ambiguous: the body is withheld and capture is incomplete", (_case, contentType) => {
      const { ctx, state } = recording();
      expect(redactBodyIn(body, ctx, contentType)).not.toContain("safe=1");
      expect(state.unparsed).toBeGreaterThan(0);
    });
  });
});

describe("PR #553 review round 5: one RFC 9110 media-type scan, both passes on the input", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const [hidden, sibling] = [word("test", "hidden", "value"), word("test", "sibling", "value")];
  const form = "application/x-www-form-urlencoded";
  const collects = ["collectRequest", "collectResponse"] as const;
  const recording = () => {
    const state = { found: [] as unknown[], unparsed: 0 };
    const ctx = { ...contextOf({}), capture: { found: (_key: string, values: readonly unknown[]) => void state.found.push(...values), unparsed: () => void (state.unparsed += 1) } };
    return { ctx, state };
  };

  describe("form-body-media-type-parameter-match: the media type is read from tokens, and an ambiguous one never emits a marked value", () => {
    it.each(["examples, text/plain; charset=utf-8", "text/plain, text/html"])("F1a: quoted type mention %s keeps the safe prefix and completes collection", (note) => {
      const contentType = `${form}; note="${note}"`;
      const body = `safe=1&client_secret=${hidden}&ok=2`;
      const { ctx, state } = recording();
      expect(redactBodyIn(body, ctx, contentType)).toBe(`safe=1&client_secret=${REDACTED}`);
      expect(state.unparsed).toBe(0);
      expect(state.found).toContain(hidden);
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": contentType }, body } as never);
        expect(registry.scrub(`echo ${hidden}`)).toBe(`echo ${REDACTED}`);
      }
    });

    it.each([`${form}; p="text/plain"`, `${form}; note="examples, text/plain; charset=utf-8"`, `${form}; p="unfinished, text/plain"`])(
      "F1b: %s never emits a value an element marks after the form pass would have cut its start tag (empty registry)",
      (contentType) => {
        const body = `token=<password>&x=${hidden}</password>`;
        expect(redactBody(body, { contentType })).not.toContain(hidden);
        const { ctx } = recording();
        expect(redactBodyIn(body, ctx, contentType)).not.toContain(hidden);
        for (const collect of collects) createCredentialRegistry()[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": contentType }, body } as never);
      },
    );

    it.each([
      [form, true],
      [`${form}; charset=utf-8`, true],
      [`Application/X-WWW-Form-Urlencoded ; charset = utf-8`, true],
      [`${form}; p= "a, b"; q=1`, true],
      [`${form}; profile="a,b", ${form}`, true],
      [`${form},\n${form}; q="x;y"`, true],
      ["text/plain; charset=utf-8", false],
      ["text/plain; profile=application/x-www-form-urlencoded", false],
      [`text/plain, ${form}`, undefined],
      [`${form}; p="a,b`, undefined],
      [`${form}; p="a\nb"`, undefined],
      [`${form}; p=a"b`, undefined],
      ['"', undefined],
      ["", false],
    ])("normal classification: %j is %s", (contentType, expected) => {
      expect(isFormBody("a=1", contentType)).toBe(expected);
    });

    it.each(["\u00a0", "\u2003", "\ufeff"])("whitespace %j before a quoted media type still triggers safe handling of ambiguous metadata", (space) => {
      const mediaTypes = `text/plain; note="example,${space}${form}; q=`;
      const body = "page=1&limit=2";
      const { ctx, state } = recording();
      expect(isFormBody(body, `${mediaTypes}x"`)).toBe("both");
      const contentType = `${mediaTypes}"`;
      expect(redactBodyIn(body, ctx, contentType)).toBe(REDACTED);
      expect(state.unparsed).toBeGreaterThan(0);
      for (const collect of collects) {
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": contentType }, body } as never))
          .toThrow(/could not be read completely/);
      }
    });
  });

  // Due in API-80 (owner split, 2026-12-13): the base matches "Bearer" and "Basic" as written; any other letter case stays as written here.
  describe("free-text-auth-scheme-case-sensitivity (API-80)", () => {
    it.todo("API-80 free-text-auth-scheme-case-sensitivity: a synthetic credential after bEaReR or bAsIc is masked and captured by both collectors, plain words kept");
    it.todo("API-80 free-text-auth-scheme-case-sensitivity: a rejected candidate leaves an adjacent scheme label to be read on its own");
  });

  describe("codeql-high-alerts-body-number-regex-and-test-escaping: the Content-Type scan does linear work", () => {
    /** Every index, length and method read the scan makes on the Content-Type, counted through a proxy over the text. */
    const work = (text: string): { result: unknown; reads: number } => {
      let reads = 0;
      const value = new Proxy(new String(text), {
        get: (target, key) => {
          reads += 1;
          const item = Reflect.get(target, key) as unknown;
          return typeof item === "function" ? (item as (...args: unknown[]) => unknown).bind(text) : item;
        },
      }) as unknown as string;
      return { result: isFormBody("a=1", value), reads };
    };
    it.each([
      ["a leading quote followed by escaped quotes", (n: number) => `"${'\\"'.repeat(n)}`, undefined],
      ["a form type with an unterminated quoted value of escaped quotes", (n: number) => `${form}; p="${'\\"'.repeat(n)}`, undefined],
      ["a form type with commas in a quoted value", (n: number) => `${form}; p="${"a,".repeat(n)}"`, true],
      ["a form type with commas and types in a quoted value", (n: number) => `${form}; p="${"x, text/plain; q=1".repeat(n)}"`, "both"],
    ])("%s: the same outcome at every size, at most a constant number of reads per character", (_case, build, expected) => {
      for (const n of [1_000, 10_000, 100_000]) {
        const text = build(n);
        const { result, reads } = work(text);
        expect(result).toBe(expected);
        expect(reads).toBeLessThanOrEqual(6 * text.length + 64);
      }
    });

    it("ordinary body redaction is unchanged: a form body splits by key, a text body is scanned", () => {
      expect(redactBody(`a=1&access_token=${hidden}&b=2`, { contentType: `${form}; charset=utf-8` })).toBe(`a=1&access_token=${REDACTED}&b=2`);
      expect(redactBody(`note: client_secret=${hidden}`, { contentType: "text/plain" })).not.toContain(hidden);
    });
  });

  // Per-slot unreadable fields with readable sibling capture are due in API-80 (owner split, 2026-12-13): here a throwing
  // getter still ends its own container's read, so only a sibling in a container queued before it is pinned as a test.
  describe("walkjson-unbounded-container-expansion: a throwing getter ends the walk; a sibling container queued first is still captured", () => {
    const throwing = (target: Record<string, unknown>, counter: { reads: number }): Record<string, unknown> =>
      Object.defineProperty(target, "a", { enumerable: true, get: () => { counter.reads += 1; throw new Error("unreadable"); } });
    const shapes: Array<[string, (counter: { reads: number }) => Record<string, unknown>]> = [
      ["in a container queued before the sibling's", (counter) => ({ first: throwing({}, counter), later: { client_secret: sibling } })],
    ];
    it.todo("API-80 per-slot unreadable fields: a sibling beside a throwing getter is captured, the collector still throws and the getter runs once");
    it.todo("API-80 per-slot unreadable fields: a sibling nested beside a throwing getter is captured");
    it.todo("API-80 per-slot unreadable fields: a container shared under two credential owners beside a throwing getter has its sibling captured");
    it.each(shapes)("F3: %s: the sibling is captured, the collector still throws and the getter runs once", (_case, build) => {
      for (const collect of collects) {
        const counter = { reads: 0 };
        const registry = createCredentialRegistry();
        expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": "application/json" }, body: build(counter) } as never)).toThrow();
        expect(registry.scrub(`echo ${sibling}`)).toBe(`echo ${REDACTED}`);
        expect(counter.reads).toBe(1);
      }
      const { ctx, state } = recording();
      expect(() => walkJson(build({ reads: 0 }), ctx)).toThrow("unreadable");
      expect(state.found).toContain(sibling);
      expect(state.unparsed).toBeGreaterThan(0);
      // Emission never holds the sibling: the walk throws once its other slots are read, or masks a credential member unread.
      let emitted = "";
      try { emitted = JSON.stringify(redactJsonValue(build({ reads: 0 }))); } catch (error) { expect(String(error)).toContain("unreadable"); }
      expect(emitted).not.toContain(sibling);
    });
  });
});

describe("PR #553 review round 5, delta review: a real union of both readings, a media-type piece only, linear list work", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const value = word("test", "fixture", "value");
  const form = "application/x-www-form-urlencoded";
  const collects = ["collectRequest", "collectResponse"] as const;

  it("both readings: a configured form key the registry also masks as written still has its value masked, and the field after it is kept", () => {
    const registry = createCredentialRegistry(["control-flag"]);
    registry.add("control%2Dflag");
    const out = redactBody(`safe=1&control%2Dflag=${value}&ok=2`, { contentType: `${form}; profile="examples, text/plain"`, redactHeaders: ["control-flag"], registry })!;
    expect(out).not.toContain(value);
    expect(out).toMatch(/^safe=1&.*&ok=2$/);
  });

  it("both readings: a configured form value part of which the registry knows is masked whole, though the text pass edits its key and that part (delta review 2)", () => {
    const [prefix, inner, tail] = [word("test", "prefix"), word("test", "inner", "value"), word("test", "tail")];
    const registry = createCredentialRegistry(["control-flag"]);
    registry.add("control%2Dflag");
    registry.add(inner);
    const body = `safe=1&control%2Dflag=${prefix}-${inner}-${tail}&ok=2`;
    for (const contentType of [`${form}; profile="examples, text/plain"`, ((h: Headers) => (h.append("content-type", `${form}; p="unfinished`), h.append("content-type", `text/plain; q=x"`), h.get("content-type")!))(new Headers())]) {
      const out = redactBody(body, { contentType, redactHeaders: ["control-flag"], registry })!;
      for (const part of [prefix, inner, tail]) expect(out).not.toContain(part);
      expect(out).toMatch(/^safe=1&.*&ok=2$/);
    }
  });

  it.each([
    [`${form}; p="unfinished`, `text/plain; q=x"`],
    [`text/plain; p="unfinished`, `${form}; q=x"`],
  ])("native Headers coalescing %s and %s: an element value either reading masks is captured, so its later echo is masked (delta review 2)", (first, second) => {
    const body = `safe=1&note=<client_secret>${value}</client_secret>&ok=2`;
    const headers = (): Headers => { const h = new Headers(); h.append("content-type", first); h.append("content-type", second); return h; };
    expect(redactBody(body, { contentType: headers().get("content-type")! })).not.toContain(value);
    for (const collect of collects) {
      const registry = createCredentialRegistry();
      let threw = false;
      try { registry[collect]({ url: "https://h.example.test/", status: 200, headers: headers(), body } as never); } catch { threw = true; }
      expect(threw || registry.scrub(`echo ${value}`) === `echo ${REDACTED}`).toBe(true);
    }
  });

  it.each([
    [`${form}; p="text/plain"`, undefined],
    [`${form}; p="unfinished`, `text/plain; q=x"`],
  ])("a text value too short to register withholds the body, yet the form values are captured and collection is incomplete (%s, %s; delta review 3)", (first, second) => {
    const short = ["a", "b", "c"].join("");
    const body = `control%2Dflag=${value}&note=<password>${short}</password>`;
    const headers = (): Headers => { const h = new Headers(); h.append("content-type", first); if (second) h.append("content-type", second); return h; };
    expect(redactBody(body, { contentType: headers().get("content-type")!, redactHeaders: ["control-flag"] })).toBe(REDACTED);
    for (const collect of collects) {
      const registry = createCredentialRegistry(["control-flag"]);
      expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: headers(), body } as never)).toThrow(/could not be read completely/);
      expect(registry.scrub(`echo ${value}`)).toBe(`echo ${REDACTED}`);
    }
  });

  it("both readings: a registered hostname written in another letter case inside a form value's prose is masked, as the text reading masks it (delta review 4)", () => {
    const host = `${word("test", "host", "value")}.example.test`;
    const registry = createCredentialRegistry();
    registry.add(host);
    // As written, beside a character that expands when lowercased (delta review 5), and with a full-width letter the host parser folds.
    // ...and percent-escaped or with an ideographic full stop (delta review 6): the text pass's own edits are merged, not reconstructed.
    for (const body of ["a=1&note=see https://Test-Host-Value.Example.Test/x for more&ok=2", "a=1&note=\u0130 see https://Test-Host-Value.Example.Test/x for more&ok=2", "a=1&note=see https://\uff34est-Host-Value.Example.Test/x for more&ok=2", "a=1&note=see https://%54est-Host-Value.Example.Test/x for more&ok=2", "a=1&note=see https://test-host-value\u3002example.test/x for more&ok=2"]) {
      const out = redactBody(body, { contentType: `${form}; p="a, text/plain"`, registry })!;
      expect(out.normalize("NFKC").toLowerCase()).not.toContain(host);
      expect(out).toMatch(/^a=1&note=.*see .*&ok=2$/);
    }
  });

  it("an internationalized host registered in its ASCII form is masked where prose writes it in Unicode, and a registered host's other-case spelling as a plain field value is kept (delta review 6)", () => {
    const registry = createCredentialRegistry();
    registry.add("xn--bcher-kva.example.test");
    const out = redactBody("a=1&note=see https://b\u00fccher.example.test/x for more&ok=2", { contentType: `${form}; p="a, text/plain"`, registry })!;
    expect(out).not.toContain("b\u00fccher");
    const plain = createCredentialRegistry();
    plain.add(`${word("test", "host", "value")}.example.test`);
    expect(redactBody("a=1&host=Test-Host-Value.Example.Test&ok=2", { contentType: `${form}; p="a, text/plain"`, registry: plain })).toBe("a=1&host=Test-Host-Value.Example.Test&ok=2");
  });

  it("a text-pass URL edit that starts where the form mask starts never copies the masked bytes back (delta review 7)", () => {
    const out = redactBody("a=1&control%2Dflag=https://h.example.test/private-credential-path?access_token=test-credential&ok=2", { contentType: `${form}; p="a, text/plain"`, redactHeaders: ["control-flag"] })!;
    expect(out).not.toContain("private-credential-path");
    expect(out).not.toContain("test-credential");
    expect(out).toMatch(/^a=1&/);
  });

  it.each([`text/plain; p=a"b`, `text/plain, "unfinished`, `text/plain; bad; p="unfinished`])("a malformed list holding a quote (%s) is ambiguous (delta review 6)", (contentType) => {
    expect(isFormBody("a=1", contentType)).toBeUndefined();
    expect(redactBody(`safe=1&control%2Dflag=${value}&ok=2`, { contentType, redactHeaders: ["control-flag"] })).toBe(REDACTED);
  });

  it("an unterminated quote is ambiguous whatever the type: the body is withheld and collection is incomplete (delta review 5)", () => {
    const body = `a=1&control%2Dflag=${value}&ok=2`;
    expect(isFormBody(body, `text/plain; p="unfinished`)).toBeUndefined();
    expect(redactBody(body, { contentType: `text/plain; p="unfinished`, redactHeaders: ["control-flag"] })).toBe(REDACTED);
    for (const collect of collects) {
      const registry = createCredentialRegistry(["control-flag"]);
      expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": `text/plain; p="unfinished` }, body } as never)).toThrow(/could not be read completely/);
    }
  });

  it.each([
    [`${form}; profile="https://example.test/schema"`, true],
    [`${form}; profile="a/b; x="`, "both"],
    [`${form}; p=", a/b; x="`, undefined],
    [`text/plain; profile="https://example.test/${form}"`, false],
  ])("only a quoted piece that starts with a media type counts: %j is %s", (contentType, expected) => {
    expect(isFormBody("a=1", contentType)).toBe(expected);
  });

  it("a quoted URL profile keeps the form pass: every safe field kept, collection complete", () => {
    const [contentType, body] = [`${form}; profile="https://example.test/schema"`, `safe=1&client_secret=${value}&ok=2`];
    expect(redactBody(body, { contentType })).toBe(`safe=1&client_secret=${REDACTED}&ok=2`);
    for (const collect of collects) {
      const registry = createCredentialRegistry();
      registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": contentType }, body } as never);
      expect(registry.scrub(`echo ${value}`)).toBe(`echo ${REDACTED}`);
    }
  });

  it("many form elements, each with a quoted media type: list work stays linear in the number of elements", () => {
    const methods = ["every", "some", "includes", "filter", "map", "forEach", "find", "indexOf"] as const;
    const visits = (contentType: string): number => {
      const originals = methods.map((name) => Array.prototype[name]);
      let visited = 0;
      methods.forEach((name, k) => {
        (Array.prototype as unknown as Record<string, unknown>)[name] = function (this: unknown[], ...args: unknown[]) {
          visited += this.length;
          return (originals[k] as (...rest: unknown[]) => unknown).apply(this, args);
        };
      });
      try {
        expect(isFormBody("a=1", contentType)).toBe("both");
      } finally {
        methods.forEach((name, k) => void ((Array.prototype as unknown as Record<string, unknown>)[name] = originals[k]));
      }
      return visited;
    };
    for (const n of [100, 1_000, 10_000]) expect(visits(Array.from({ length: n }, () => `${form}; p="a/b"`).join(", "))).toBeLessThanOrEqual(12 * n + 64);
  });

  it.todo("API-80 per-slot unreadable fields: two containers sharing one getter function, the receiver that throws loses its slot and the other receiver's value is captured");
  it.todo("API-80 per-slot unreadable fields: a code exchange read beside a throwing getter settles its deferred code capture, code first or grant first");
});

describe("form-body-media-type-parameter-match: a text-pass edit over a form body masks only the fields it changes", () => {
  const word = (...parts: string[]): string => parts.join("-");
  const value = word("test", "fixture", "value");
  const contentType = `application/x-www-form-urlencoded; p="a, text/plain"`;
  const collects = ["collectRequest", "collectResponse"] as const;
  /** Each collector reads the body: it completes (or throws as unreadable when incomplete) and captures the value either way. */
  const collected = (body: string, complete: boolean): void => {
    for (const collect of collects) {
      const registry = createCredentialRegistry();
      const run = (): void => void registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": contentType }, body } as never);
      if (complete) run();
      else expect(run).toThrow(/could not be read completely/);
      expect(registry.scrub(`echo ${value}`)).toBe(`echo ${REDACTED}`);
    }
  };

  it.each([
    ["a URL field reaching across the safe field before the credential", `safe=1&next=https://h.example.test/cb?x=1&ok=2&access_token=${value}&tail=3`, `safe=1&next=https://h.example.test/cb?x=1&ok=2&access_token=${REDACTED}&tail=3`],
    ["a safe URL field, then a URL field holding the credential", `a=1&u=https://h.example.test/p&q=https://h.example.test/?access_token=${value}&ok=2`, `a=1&u=https://h.example.test/p&q=${REDACTED}&ok=2`],
  ])("%s: exact output, every safe field kept, captured by both collectors", (_case, body, expected) => {
    expect(isFormBody(body, contentType)).toBe("both");
    expect(redactBody(body, { contentType })).toBe(expected);
    collected(body, true);
  });

  it("a URL field with userinfo reaching across the fields after it: its value is masked, the fields after it kept", () => {
    const body = `a=1&next=https://user:${value}@h.example.test/x?y=1&ok=2&tail=3`;
    const out = redactBody(body, { contentType })!;
    expect(out).toMatch(/^a=1&next=(?:\[REDACTED\])+&ok=2&tail=3$/);
    expect(out).not.toContain(value);
    collected(body, true);
  });

  it("a URL field whose serialization only changes its host's letter case is kept: case alone is not a mask", () => {
    const body = `next=https://EXAMPLE.test/cb?x=1&access_token=${value}&ok=2`;
    expect(redactBody(body, { contentType })).toBe(`next=https://EXAMPLE.test/cb?x=1&access_token=${REDACTED}&ok=2`);
    collected(body, true);
  });

  it("a value captured inside a masked element is masked where a later field echoes it, and captured by both collectors", () => {
    const body = `note=<password>prefix ${value} suffix</password>&echo=${value}`;
    expect(redactBody(body, { contentType })).toBe(`note=<password>${REDACTED}</password>&echo=${REDACTED}`);
    collected(body, true);
  });

  it.each(["\r", "\u0000", "\u007f"])("a control character %j inside a quoted parameter leaves the Content-Type ambiguous: withheld, collection incomplete", (control) => {
    const type = `application/x-www-form-urlencoded; p="a${control},b"`;
    const body = `note=<password>${value}</password>`;
    expect(isFormBody(body, type)).toBeUndefined();
    expect(redactBody(body, { contentType: type })).toBe(REDACTED);
    for (const collect of collects) {
      const registry = createCredentialRegistry();
      expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": type }, body } as never)).toThrow(/could not be read completely/);
    }
  });

  it("a URL field whose serialization only drops a default port is kept: the same href is not a mask", () => {
    const body = `next=https://example.test:443/cb?x=1&access_token=${value}&ok=2`;
    expect(redactBody(body, { contentType })).toBe(`next=https://example.test:443/cb?x=1&access_token=${REDACTED}&ok=2`);
    collected(body, true);
  });

  it.each([
    ["an unquoted parameter value that is not a token", "application/x-www-form-urlencoded; p=a(b)"],
    ["a raw CR after a quoted parameter", `application/x-www-form-urlencoded; p="a"\r`],
    ["a raw LF not after a field's comma", "application/x-www-form-urlencoded; p=a\nb"],
    ["an unquoted slash value that is not a media type", "application/x-www-form-urlencoded; p=///"],
    ["an unquoted value with a second slash", "application/x-www-form-urlencoded; p=a/b/c"],
  ])("%s leaves a form Content-Type ambiguous: withheld, collection incomplete", (_case, type) => {
    const body = `note=<password>${value}</password>`;
    expect(isFormBody(body, type)).toBeUndefined();
    expect(redactBody(body, { contentType: type })).toBe(REDACTED);
    for (const collect of collects) {
      const registry = createCredentialRegistry();
      expect(() => registry[collect]({ url: "https://h.example.test/", status: 200, headers: { "content-type": type }, body } as never)).toThrow(/could not be read completely/);
    }
  });

  it("a safe field the URL serializer percent-encodes (a query apostrophe) keeps its written spelling", () => {
    const body = `next=https://example.test/cb?x=1&access_token=${value}&ok=don't`;
    expect(redactBody(body, { contentType })).toBe(`next=https://example.test/cb?x=1&access_token=${REDACTED}&ok=don't`);
    collected(body, true);
  });

  it("an unquoted media type as a parameter value is still a token pair: text/plain with a form profile stays text", () => {
    expect(isFormBody("a=1", "text/plain; profile=application/x-www-form-urlencoded")).toBe(false);
  });

  it("the field separator headerValue writes (a comma, then a line break) still lists two form fields", () => {
    expect(isFormBody("a=1", "application/x-www-form-urlencoded,\napplication/x-www-form-urlencoded; charset=utf-8")).toBe(true);
  });

  it.each([true, false])("a value the supplied registry knows, produced by cutting userinfo, is masked in the emitted form body (both readings: %s)", (both) => {
    const registry = createCredentialRegistry();
    registry.add("https://example.test/path");
    const body = `a=1&next=${encodeURIComponent(["https://user:", value, "@example.test/path"].join(""))}&ok=2`;
    const out = redactBody(body, { contentType: both ? contentType : "application/x-www-form-urlencoded", registry })!;
    expect(out).not.toContain(value);
    expect(out).not.toContain(encodeURIComponent("https://example.test/path"));
    expect(out).toMatch(/^a=1&next=.*&ok=2$/);
  });

  it("a tab inside a quoted parameter is quoted-string text: the form pass runs", () => {
    expect(isFormBody("a=1", `application/x-www-form-urlencoded; p="a\tb"`)).toBe(true);
  });

  it("an element whose start tag is a form value's whole text is masked to its close tag: the text pass reads the input, so no form edit hides the tag", () => {
    const body = `token=<password>&x=${value}</password>&ok=2`;
    const out = redactBody(body, { contentType })!;
    expect(out).not.toContain(value);
    collected(body, false);
  });

  it("a keyword value the text reading marks past the form's next field is masked, never emitted (the base's reach, to whitespace)", () => {
    const body = `note=see client_secret: ${value} here&ok=2`;
    expect(redactBody(body, { contentType })).toBe(`note=see client_secret: ${REDACTED}`);
    collected(body, true);
  });
});
