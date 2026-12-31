import { describe, expect, it } from "vitest";

import { allCases } from "../../../test/redaction-corpus/cases/index.js";
import { evaluate, flatten, resolveCase } from "../../../test/redaction-corpus/evaluate.js";
import { readFloor } from "../../../test/redaction-corpus/floor-suite.js";
import { buildInput, fake, type RedactionCase } from "../../../test/redaction-corpus/schema.js";
import { basicPasswords, laterCredentials } from "../http/authorization.js";
import { cookieFindings } from "../http/cookies.js";
import { createRedactionContext, DEFAULT_MARKER as M, RedactionSourceError } from "../index.js";
import { Work } from "../work.js";

const V = fake("test-", "shape-value");
const basic = (pair: string) => Buffer.from(pair, "utf8").toString("base64");
const U = basic(`alice:${V}`);

interface CaseOptions {
  contentType?: string;
  redactHeaders?: string[];
  registers?: unknown[];
  expected?: string[];
}
const optionsOf = (testCase: RedactionCase) => (testCase.context?.options ?? {}) as CaseOptions;
const isHeaderCase = ({ entry }: RedactionCase) => entry === "apifn.redactHeaders" || entry === "catchfn.redactHeaders";
const isFormCase = (testCase: RedactionCase) => testCase.entry === "apifn.redactBody" && /form-urlencoded/.test(optionsOf(testCase).contentType ?? "");
const httpCases = allCases.filter((testCase) => isHeaderCase(testCase) || isFormCase(testCase));

/** Header corpus cases grouped by tracking issue. */
const DEFERRED: Record<string, readonly string[]> = {
  "SEC-15": [
    "1150-selected-host-location", "1796-later-candidate-location", "1835-nested-written-segments", "1848-scheme-relative-userinfo",
    "2053-spanning-candidates-location", "2094-nested-masks-in-place", "2273-file-two-slashes-location", "2455-known-host-bounds-location",
  ].map((name) => `apifn/families/${name}`),
  "SEC-7": ["apifn/capture/weak-header-ratelimit"],
};
const deferred = new Set(Object.values(DEFERRED).flat());

/** Cleans a case's input, each of several in a context of its own, and compares it with the product's recorded floor. */
function againstFloor(testCase: RedactionCase): { value: unknown; missed: string[]; lost: string[] } {
  const { contentType, redactHeaders = [], registers = [] } = optionsOf(testCase);
  const input = buildInput(testCase);
  const clean = (item: unknown, index: number): unknown => {
    const context = createRedactionContext({ knownSecrets: testCase.context?.knownSecrets, secretFields: [...(testCase.context?.secretFields ?? []), ...redactHeaders] });
    const own = Array.isArray(registers[index]) ? registers[index] as unknown[] : registers;
    for (const secret of own) if (typeof secret === "string") context.addSecret(secret);
    return isHeaderCase(testCase) ? context.cleanHeaders(item) : context.cleanForm(item as string, contentType);
  };
  const value = Array.isArray(input) ? input.map(clean) : clean(input, 0);
  const run = evaluate({ mode: "redact" } as never, resolveCase(testCase, input), { output: typeof value === "string" ? value : flatten(value), value });
  const floor = readFloor(testCase.product)!.cases[testCase.id];
  return { value, missed: floor.hidden.filter((label) => run.missed.includes(label)), lost: floor.kept.filter((label) => run.lost.includes(label)) };
}

describe("redaction corpus floor (header maps and form bodies)", () => {
  it("hides every span each product hides and keeps every safe span it keeps", () => {
    expect(httpCases.length).toBeGreaterThan(100);
    const failures = httpCases.filter(({ id }) => !deferred.has(id)).flatMap((testCase) => {
      const { missed, lost } = againstFloor(testCase);
      return missed.length > 0 || lost.length > 0 ? [`${testCase.id}: missed ${missed.join(",")} lost ${lost.join(",")}`] : [];
    });
    expect(failures).toEqual([]);
  }, 60_000);

  it("validates the header corpus tracking list", () => {
    const met = [...deferred].filter((id) => againstFloor(httpCases.find((testCase) => testCase.id === id)!).missed.length === 0);
    expect(met).toEqual([]);
  }, 60_000);

  it("writes each form body exactly as the corpus expects it", () => {
    const exact = httpCases.filter((testCase) => isFormCase(testCase) && optionsOf(testCase).expected);
    expect(exact.length).toBeGreaterThan(0);
    for (const testCase of exact) expect([againstFloor(testCase).value].flat(), testCase.id).toEqual(optionsOf(testCase).expected);
  });
});

describe("header maps", () => {
  it("remembers a URL password containing a percent-encoded slash", () => {
    const context = createRedactionContext();
    const password = "test-url/pw";
    const host = "example.test/path";
    expect(context.cleanHeaders({ Location: `https://alice:${encodeURIComponent(password)}@${host}` }))
      .toEqual({ Location: `https://${M}@${host}` });
    expect(context.clean(`echo ${password}`)).toBe(`echo ${M}`);
  });

  it.each<[string, unknown, Record<string, string>]>([
    ["a known scheme", { Authorization: `Bearer ${V}`, Accept: "*/*" }, { Authorization: `Bearer ${M}`, Accept: "*/*" }],
    ["an unknown scheme", { authorization: `Custom ${V}` }, { authorization: M }],
    ["a scheme alone and empty values", { authorization: "Bearer", "x-token": "", cookie: " " }, { authorization: "Bearer", "x-token": "", cookie: " " }],
    ["text after a quoted value", { "X-Api-Key": `"prefix" ${V}` }, { "X-Api-Key": M }],
    ["case variants", { "X-Api-Key": "test-one", "x-api-key": "test-two" }, { "X-Api-Key": M, "x-api-key": M }],
    ["a list of pairs", [["Set-Cookie", "sid=test-a; Path=/; HttpOnly"], ["Vary", "a"], ["Set-Cookie", "b=2; Secure"], ["Vary", "b"]],
      { "Set-Cookie": `sid=${M}; Path=/; HttpOnly\nb=${M}; Secure`, Vary: "a, b" }],
    ["lists of texts as values", { "set-cookie": ["sid=test-a; Path=/", "b=2"], absent: undefined }, { "set-cookie": `sid=${M}; Path=/\nb=${M}` }],
    ["a Headers object", new Headers({ cookie: "sid=test-a; theme=dark", accept: "text/html" }), { accept: "text/html", cookie: `sid=${M}; theme=${M}` }],
    ["a Map", new Map([["x-token", V], ["host", "h.example.test"]]), { "x-token": M, host: "h.example.test" }],
    ["no map", undefined, {}],
  ])("produces the expected result for %s", (_name, input, expected) => {
    const cleaned = createRedactionContext().cleanHeaders(input);
    expect(cleaned).toEqual(expected);
    expect(Object.keys(cleaned)).toEqual(Object.keys(expected));
    // A cleaned map is not changed by a second pass.
    expect(createRedactionContext().cleanHeaders(cleaned)).toEqual(cleaned);
  });

  it("handles object member names and exact field rules", () => {
    expect(Object.entries(createRedactionContext().cleanHeaders(JSON.parse('{"__proto__":"x","toString":"y"}')))).toEqual([["__proto__", "x"], ["toString", "y"]]);
    const context = createRedactionContext({ secretFields: ["x-src"], publicFields: ["cookie", "x-token"] });
    expect(context.cleanHeaders({ "X-Src": "abc", cookie: "theme=dark", "x-token": "plain" })).toEqual({ "X-Src": M, cookie: "theme=dark", "x-token": "plain" });
  });

  it("hides a learned value in an earlier field, a later text and the value fields join to", () => {
    const context = createRedactionContext({ knownSecrets: ["test-first-name", "test-second-name", "left field, right field"] });
    expect(context.cleanHeaders({ "x-note": `sent ${V} ok`, authorization: `Bearer ${V}`, "test-first-name": "left field", "test-second-name": "right field" }))
      .toEqual({ "x-note": `sent ${M} ok`, authorization: `Bearer ${M}`, [M]: M });
    expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it("remembers the credential in a parameter list", () => {
    const context = createRedactionContext();
    expect(context.cleanHeaders({ authorization: `Digest realm="api.example.test", qop=auth, response="${V}"` })).toEqual({ authorization: `Digest ${M}` });
    expect(context.clean(`api.example.test auth ${V}`)).toBe(`api.example.test auth ${M}`);
  });

  it.each([
    `realm="Example API api.example.test"`, `realm = "a \\"quoted\\" api.example.test"`, `qop="auth, auth-int", realm="Example, api.example.test"`,
  ])("handles a Digest credential with parameters (case %#)", (description) => {
    const context = createRedactionContext();
    expect(context.cleanHeaders({ host: "api.example.test", authorization: `Digest ${description}, response="${V}"` }))
      .toEqual({ host: "api.example.test", authorization: `Digest ${M}` });
    expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it.each([
    `realm="", ${V}`, `realm=, ${V}`, `response="a, realm="${V}"`, `created=${V}`, `expires="${V}"`, `realm="open ${V}`, `"x realm="${V}"`,
  ])("remembers a credential next to the description in %s", (value) => {
    const context = createRedactionContext();
    context.cleanHeaders({ authorization: `Digest ${value}` });
    expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });
});

describe("authorization and other header fields", () => {
  const signature = fake("test-", "signature-value");
  it.each<[string, string, Record<string, string>]>([
    ["AWS SigV4", `AWS4-HMAC-SHA256 Credential=${V}/20261230/us-east-1/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
      { "content-type": "text/plain", host: "h.example.test", "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "x-amz-date": "20261230T000000Z" }],
    ["AWS SigV4 without blanks", `AWS4-HMAC-SHA256 Credential=${V},SignedHeaders=host;x-amz-date,Signature=${signature}`, { "x-amz-date": "20261230T000000Z" }],
    ["HTTP Signature", `Signature keyId="${V}",algorithm="hs2019",created=1767052800,headers="(request-target) content-type x-request-id",signature="${signature}"`,
      { "content-type": "text/plain", "x-request-id": "1767052800" }],
    ["OAuth 1.0", `OAuth oauth_consumer_key="${V}", oauth_signature_method="HMAC-SHA1", oauth_timestamp="1767052800", oauth_signature="${signature}"`,
      { "x-note": "HMAC-SHA1 1767052800 oauth_consumer_key=" }],
  ])("redacts credentials in %s authorization", (_name, authorization, others) => {
    const context = createRedactionContext();
    const cleaned = context.cleanHeaders({ ...others, authorization });
    expect(cleaned).toEqual({ ...others, authorization: authorization.startsWith("OAuth ") ? `OAuth ${M}` : M });
    expect(Object.keys(cleaned)).toEqual([...Object.keys(others), "authorization"]);
    expect(context.clean("AWS4-HMAC-SHA256 content-type x-amz-date")).toBe("AWS4-HMAC-SHA256 content-type x-amz-date");
    expect(context.clean(`echo ${signature}`)).toBe(`echo ${M}`);
    if (!authorization.includes(`${V}/`)) expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it("parses the field-name syntax in a signed request", () => {
    const context = createRedactionContext();
    const others = { "x-meta.foo": "1", "x-amz-date": "20261230T000000Z", "x_a+b!#$%&'*^`|~": "2" };
    const authorization = `AWS4-HMAC-SHA256 Credential=${V}, SignedHeaders=host;${Object.keys(others).join(";")}, Signature=${signature}`;
    expect(context.cleanHeaders({ ...others, authorization })).toEqual({ ...others, authorization: M });
    expect(context.clean(`${Object.keys(others).join(" ")} ${signature} ${V}`)).toBe(`${Object.keys(others).join(" ")} ${M} ${M}`);
  });

  const word = "abcdefghijkl";
  it.each<[string, string]>([
    ["a CRLF fold", `Bearer\r\n ${word}`], ["blanks before a fold", `Bearer \t\n\t${word}`], ["an escaped fold", `Bearer\\r\\n ${word}`],
    ["an encoded fold", encodeURIComponent(`Bearer\r\n ${word}`)], ["a blank", `Bearer ${word}`], ["an encoded blank", `Bearer%20${word}`],
    ["two encoding layers", `Bearer%2520${word}`], ["a fold, and text after it", `bearer\n ${word}, x`],
    ["another field", `Bearer ${V}, Bearer ${word}`],
  ])("remembers a token of letters only after Bearer and %s", (_name, value) => {
    for (const name of ["authorization", "proxy-authorization", "x-access-token", "x-cache-key", "cookie", "set-cookie"]) {
      if (name.includes("cookie") && value.includes("\n")) continue;
      const context = createRedactionContext();
      expect(JSON.stringify(context.cleanHeaders({ [name]: name.includes("cookie") ? `access_token=${value}` : value })), name).not.toContain(word);
      expect(context.clean(`echo ${word} done`), name).toBe(`echo ${M} done`);
    }
  });

  it.each<[string, string]>([
    ["a comma", `Bearer ${V}, Bearer ${word}`], ["a comma alone", `Bearer ${V},bearer ${word}`], ["a comma and a fold", `Bearer ${V},\r\n Bearer\r\n ${word}`],
    ["another scheme", `Basic ${U}, Bearer ${word}`], ["a parameter list", `Digest realm="a, b", response="${V}", Bearer ${word}`],
    ["two others", `Bearer ${V}, Bearer other-one, Bearer ${word}`], ["an encoded comma", encodeURIComponent(`Bearer ${V}, Bearer ${word}`)],
  ])("remembers a token of letters only in a later field of a repeated header, after %s", (_name, value) => {
    for (const name of ["authorization", "proxy-authorization", "x-access-token", "x-cache-key"]) {
      const context = createRedactionContext();
      expect(JSON.stringify(context.cleanHeaders({ [name]: value })), name).not.toContain(word);
      expect(context.clean(`echo ${word} done`), name).toBe(`echo ${M} done`);
    }
  });

  it("remembers a token of letters only after Bearer in a cookie of any name", () => {
    for (const headers of [{ cookie: `a=1; theme=Bearer ${word}; b=2` }, { cookie: `theme="Bearer ${word}"` }, { "set-cookie": `theme=Bearer ${word}; Path=/` }]) {
      const context = createRedactionContext();
      expect(JSON.stringify(context.cleanHeaders(headers))).not.toContain(word);
      expect(context.clean(`echo ${word} theme`)).toBe(`echo ${M} theme`);
    }
  });

  it("remembers credentials from repeated fields joined by Headers", () => {
    const headers = new Headers({ accept: "text/html" });
    for (const value of [`Bearer ${V}`, `Bearer ${word}`, "Token mnopqrstuvwx", 'Digest realm="ask, bearer support", qop=auth, username="alice"']) headers.append("authorization", value);
    const context = createRedactionContext();
    expect(context.cleanHeaders(headers)).toEqual({ accept: "text/html", authorization: `Bearer ${M}` });
    expect(context.clean(`${word} mnopqrstuvwx, ask support auth username= Digest Token`)).toBe(`${M} ${M}, ask support auth username= Digest Token`);
  });

  it.each<[string, unknown]>([
    ["at the end", new Headers([["authorization", `Bearer ${V}`], ["authorization", "Bearer Digest"]])],
    ["before a comma", { authorization: `Bearer ${V}, Bearer Digest \t, Token ${word}` }],
    ["after a fold", { authorization: `Bearer ${V}, Bearer\r\n Digest` }],
    ["after decoding", { authorization: encodeURIComponent(`Bearer ${V}, Bearer Digest, Token ${word}`) }],
  ])("remembers a scheme-spelled token in a coalesced Bearer field %s", (_name, headers) => {
    const context = createRedactionContext();
    expect(context.cleanHeaders(headers).authorization).not.toContain("Digest");
    expect(context.clean("echo Digest done")).toBe(`echo ${M} done`);
  });

  it("handles mixed schemes with a parameter list", () => {
    const context = createRedactionContext();
    context.cleanHeaders({ authorization: `Bearer ${V}, Bearer Digest realm="example.test", Token ${word}` });
    expect(context.clean("echo Digest done")).toBe("echo Digest done");
  });

  it("remembers the token in an encoded JSON cookie or credential header", () => {
    const json = encodeURIComponent(JSON.stringify({ user: "alice", user_id: 12345, token: word }));
    for (const headers of [{ cookie: `theme=dark; session=${json}` }, { cookie: `prefs=${json}` }, { "set-cookie": `session=${json}; Path=/` }, { "x-session-token": json }]) {
      const context = createRedactionContext();
      expect(JSON.stringify(context.cleanHeaders(headers))).not.toContain(word);
      expect(context.clean(`echo ${word} user alice user_id 12345`)).toBe(`echo ${M} user alice user_id 12345`);
    }
  });

  it("checks field classification across headers, forms and text", () => {
    const context = createRedactionContext();
    const cors = { "Access-Control-Allow-Credentials": "true", "x-enabled": "true" };
    expect(context.cleanHeaders(cors)).toEqual(cors);
    expect(context.cleanHeaders({ authorization: "Bearer undefined", "x-api-key": "null", "set-cookie": 'theme="true' })).toEqual({ authorization: `Bearer ${M}`, "x-api-key": M, "set-cookie": `theme=${M}` });
    expect(context.cleanForm("password=false&a=1")).toBe(`password=${M}&a=1`);
    context.clean('Content-Disposition: form-data; name="password"\n\nnull');
    const json = '{"ok":true,"last":null,"more":false,"x":"undefined"}';
    expect(context.clean(json)).toBe(json);
    // Any other value under that name, or the name as a caller's own secret field, is hidden.
    expect(context.cleanHeaders({ "access-control-allow-credentials": V })).toEqual({ "access-control-allow-credentials": M });
    expect(createRedactionContext({ secretFields: ["Access-Control-Allow-Credentials"] }).cleanHeaders(cors)).toEqual({ ...cors, "Access-Control-Allow-Credentials": M });
  });

  it("redacts a value under a short-word name", () => {
    const context = createRedactionContext();
    expect(context.cleanHeaders({ "x-cache-key": "homepage", "x-page": "homepage", "x-sort-key": "by-name first" })).toEqual({ "x-cache-key": M, "x-page": "homepage", "x-sort-key": M });
    expect(context.clean("homepage by-name")).toBe("homepage by-name");
    for (const value of ["test-value-1234", "test%2Dvalue%2D1234", "v1, test-value-1234", "Bearer test-value-1234", `Basic ${basic("al:test-value-1234")}`, "https://al:test-value-1234@h.example.test/"]) {
      const other = createRedactionContext();
      expect(other.cleanHeaders({ "x-cache-key": value })).toEqual({ "x-cache-key": M });
      expect(other.clean("echo test-value-1234"), value).toBe(`echo ${M}`);
    }
  });
});

describe("Bearer tokens of one to three characters", () => {
  const short = "Bot";

  it.each<[string, Record<string, string>, string]>([
    ["the last JSON member in a cookie", { cookie: 'prefs={"theme":"dark","auth":"Bearer ab"}' }, "ab"],
    ["the last JSON item in a cookie", { cookie: 'prefs=["dark","Bearer ab"]' }, "ab"],
    ["the last JSON member in a credential header", { "x-access-token": '{"theme":"dark","auth":"Bearer ab"}' }, "ab"],
    ["the last JSON item in a credential header", { "x-access-token": '["dark","Bearer ab"]' }, "ab"],
    ["space-joined Bearer fields in a credential header", { "x-access-token": "Bearer ab Bearer cd" }, "ab"],
    ["space-joined Bearer fields in a credential header", { "x-access-token": "Bearer ab Bearer cd" }, "cd"],
  ])("hides a whole-value echo from %s (%s)", (_name, headers, token) => {
    const context = createRedactionContext();
    expect(context.cleanHeaders({ "x-note": token, ...headers })["x-note"]).toBe(M);
    expect(context.cleanForm(`note=${token}`)).toBe(`note=${M}`);
  });

  it("remembers Bearer tokens across credential header and cookie forms", () => {
    const quotedCookies = [
      'sid="Bearer @"', "sid=%22Bearer%20@%22", 'sid="Bearer @ "', 'sid="theme=a; Bearer @"',
      "sid=%22a%2C%20Bearer%20@%22", 'a=1; sid="Bearer @"; b=2',
    ];
    const sources: Array<[string, Record<string, string>, string]> = [
      ["a header", { authorization: `Bearer ${short}` }, short],
      ["a later field of a repeated header", { authorization: `Bearer ${V}, Bearer ${short}` }, short],
      ["a repeated header joined by a blank", { authorization: `Bearer ${V} Bearer ${short}` }, short],
      ["another credential header", { "x-access-token": `Bearer ${short}` }, short],
      ["an encoded header", { authorization: `Bearer%20${short}` }, short],
      ["a cookie", { cookie: `theme=Bearer ${short}` }, short],
      ["a cookie named like the header", { cookie: `authorization=Bearer%20${short}` }, short],
      ["words in a cookie", { cookie: "note=the bearer of news" }, "of"],
      ["words in an encoded cookie", { cookie: `note=${encodeURIComponent("the bearer of news")}` }, "of"],
      ["words in a cookie named authorization", { cookie: `authorization=${encodeURIComponent("the bearer of news")}` }, "of"],
      ["words in a cookie named proxy-authorization", { cookie: `proxy-authorization=${encodeURIComponent("bearer of news")}` }, "of"],
      ["words that start a cookie", { cookie: "note=bearer of news" }, "of"],
      ["words that start a quoted encoded cookie", { cookie: "b=%22Bearer%20of%20news%22" }, "of"],
      ["the last words of a quoted cookie", { cookie: 'note="ask the bearer now"' }, "now"],
      ["the last words of an encoded cookie", { cookie: `b=${encodeURIComponent("the bearer now")}` }, "now"],
      ["words in a credential header", { "x-api-key": "the bearer of news" }, "of"],
      ["a leading scheme in a cookie named authorization", { cookie: "authorization=Token%20bearer%20ID" }, "ID"],
      ["a leading scheme in the Authorization header", { authorization: "Token bearer ID" }, "ID"],
      ["an encoded JSON cookie", { cookie: `prefs=${encodeURIComponent(JSON.stringify({ auth: "Bearer ab" }))}` }, "ab"],
      ["an encoded JSON credential header", { "x-access-token": "%5B%22Bearer%20ab%22%5D" }, "ab"],
      ...quotedCookies.flatMap((cookie) =>
        [short, "Digest"].map((token): [string, Record<string, string>, string] =>
          [cookie, { cookie: cookie.replace("@", token) }, token])),
    ];
    for (const [name, source, token] of sources) {
      const context = createRedactionContext();
      const encoded = token[0] + "%" + token.charCodeAt(1).toString(16) + token.slice(2);
      // An earlier field too: every field is learned before any is written.
      const cleaned = context.cleanHeaders({ "x-note": token, ...source, "x-other": ` ${token} `, "x-encoded": encoded, "x-state": token });
      expect(cleaned, name).toMatchObject({ "x-note": M, "x-other": ` ${M} `, "x-encoded": M, "x-state": M });
      expect(JSON.stringify(cleaned), name).not.toContain(token);
      expect(context.cleanForm(`user=alice&note=${token}&code=${token}&b=${encoded}&c=+${token}`), name)
        .toBe(`user=alice&note=${M}&code=${M}&b=${M}&c=+${M}`);
      if (token.length > 3) continue;
      for (const text of [token, `echo ${token} done`, `The ${token} said: ${token}!`, `${token}s and a${token}`]) {
        expect(context.clean(text), name).toBe(text);
      }
      const ordinary = { "user-agent": `Example ${token} 1.0`, "x-case": token === token.toLowerCase() ? token.toUpperCase() : token.toLowerCase(), [token]: "a" };
      expect(context.cleanHeaders(ordinary), name).toEqual(ordinary);
      const form = `note=the+${token}+said&${token}=a&${token}`;
      expect(context.cleanForm(form), name).toBe(form);
    }
  });

  it.each<[string, (context: ReturnType<typeof createRedactionContext>) => unknown, string]>([
    ["a cookie line in text", (context) => context.clean("Cookie: session=1; theme=dark"), "1"], ["a Basic line in text", (context) => context.clean("Authorization: Basic ab"), "ab"],
    ["another credential line in text", (context) => context.clean("X-Api-Key: k7"), "k7"], ["prose", (context) => context.clean("the bearer of news"), "of"],
    ["prose in a header", (context) => context.cleanHeaders({ "x-err": "Bearer is required" }), "is"],
    ["the comma after a token", (context) => context.cleanHeaders({ authorization: "Bearer ab," }), "ab,"],
    ["a quoted credential line in text", (context) => context.clean('X-Api-Key: "prefix" Bearer ab'), "ab"],
    ["such a line in a header", (context) => context.cleanHeaders({ "x-log": 'X-Api-Key: "prefix" Bearer ab' }), "ab"],
    ["such a line in a form field", (context) => context.cleanForm(`log=${encodeURIComponent('X-Api-Key: "prefix" Bearer ab')}`), "ab"],
  ])("checks registry matching across input shapes (case %#)", (_name, read, value) => {
    const context = createRedactionContext();
    read(context);
    expect(context.cleanHeaders({ "x-note": value })).toEqual({ "x-note": value });
    expect(context.cleanForm(`note=${value}`)).toBe(`note=${value}`);
  });

  it("handles Bearer in quoted cookie values", () => {
    const context = createRedactionContext();
    context.cleanHeaders({ cookie: `note="send the bearer token"; theme="Bearer Digest ${V}"` });
    expect(context.clean("token and Digest")).toBe("token and Digest");
  });

  it("checks registry scope and context isolation", () => {
    const context = createRedactionContext();
    context.cleanHeaders({ authorization: "Bearer true", "x-api-key": "k7", cookie: "n=1; sid=ab" });
    const fields = { a: "k7", b: "1", c: "ab", d: "true", e: short };
    expect(context.cleanHeaders(fields)).toEqual(fields);
    createRedactionContext().cleanHeaders({ authorization: `Bearer ${short}` });
    expect(context.cleanForm(`note=${short}`)).toBe(`note=${short}`);
  });
});

describe("cookies", () => {
  it.each<[string, boolean, string]>([
    ["pieces", false, "a ".repeat(500)], ["attributes", true, "a; x=b".repeat(200)],
  ])("reads a cookie's name once, however many %s follow it", (_name, setCookie, rest) => {
    let reads = 0;
    const counting = { has: () => { reads += 1; return false; } } as unknown as ReadonlySet<string>;
    cookieFindings(`theme=${rest}`, setCookie, { secret: new Set(), public: counting }, M, new Work(1_000_000));
    expect(reads).toBeLessThan(5);
  });

  it.each<[string, string, string]>([
    ["cookie", `sid="ab;${V}"; theme=dark`, `sid=${M}`],
    ["cookie", `a=1; ${V}`, `a=${M}; ${M}`],
    ["cookie", `t="a; sid=${V}; x=2`, `t=${M}`],
    ["set-cookie", `sid=test-a; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Domain=example.test; Max-Age=3; SameSite=Lax, app_sid=${V}; Path=/`,
      `sid=${M}; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Domain=example.test; Max-Age=3; SameSite=Lax, app_sid=${M}; Path=/`],
    ["set-cookie", `theme=dark; sid=${V}; Secure`, `theme=${M}; sid=${M}; Secure`],
    ["set-cookie", `sid=test-a; Path="/x; Secure; sid2=${V}`, `sid=${M}`],
    ["set-cookie", `app_sid=${V}; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT\nb=2`, `app_sid=${M}; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT\nb=${M}`],
  ])("hides the values of a %s header %j", (name, value, expected) => {
    const context = createRedactionContext();
    expect(context.cleanHeaders({ [name]: value })).toEqual({ [name]: expected });
    if (value.includes("sid")) expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it("handles Set-Cookie attributes and later text", () => {
    const context = createRedactionContext();
    const date = "Expires=Wed, 21 Oct 2026 07:28:00 GMT";
    expect(context.cleanHeaders({ "set-cookie": [`sid=test-a; Domain=localhost; ${date}`, "sid=test-b; Domain=intranet"], host: "localhost:3000" }))
      .toEqual({ "set-cookie": `sid=${M}; Domain=localhost; ${date}\nsid=${M}; Domain=${M}`, host: "localhost:3000" });
    expect(context.clean("intranet at 07:28:00")).toBe("intranet at 07:28:00");
  });

  it("remembers the decoded value of a cookie credential", () => {
    const context = createRedactionContext();
    context.cleanHeaders({ cookie: "sid=test%2Dval%2Fone; theme=dark" });
    expect(context.clean("test-val/one dark")).toBe(`${M} dark`);
  });
});

describe("Basic credentials", () => {
  const signatureLike = "test-signature-value";
  it("hides and remembers a Basic credential with an encoded space in text", () => {
    const context = createRedactionContext();
    expect(context.clean(`sent ${encodeURIComponent(`Basic ${U}`)} upstream`)).toBe(`sent Basic%20${M} upstream`);
    expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it("hides and remembers a Basic credential in a fully encoded header line", () => {
    const context = createRedactionContext();
    const label = encodeURIComponent("Authorization: Basic ");
    expect(context.clean(`sent ${label}${encodeURIComponent(U)} upstream`)).toBe(`sent ${label}${M} upstream`);
    expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it("hides and remembers a Basic credential complete at an intermediate decoding layer", () => {
    const context = createRedactionContext();
    const password = "fake";
    const token = basic(`b:${password}`);
    const suffix = encodeURIComponent(encodeURIComponent("/"));
    expect(context.clean(`sent Basic%20${token}${suffix} upstream`)).toBe(`sent Basic%20${M}${suffix} upstream`);
    expect(context.clean(`echo ${password}`)).toBe(`echo ${M}`);
  });

  it.each<[string, string, string]>([
    ["free text", `sent bAsIc ${U} upstream`, `sent bAsIc ${M} upstream`],
    ["a rejected label before another", `Basic basic ${U}`, `Basic basic ${M}`],
    ["a folded header", `Authorization: Basic\n  ${U}\nHost: h`, `Authorization: ${M}\n${M}\nHost: h`],
    ["a bare quoted pair", `const encoded = "${U}";`, `const encoded = "${M}";`],
    ["a form field", `auth=Basic+${encodeURIComponent(U)}&a=1`, ""],
  ])("remembers the decoded password of one in %s", (_name, text, expected) => {
    const context = createRedactionContext();
    if (expected === "") expect(context.cleanForm(text)).toBe(`auth=${M}&a=1`);
    else expect(context.clean(text)).toBe(expected);
    expect(context.clean(`echo ${V} done`)).toBe(`echo ${M} done`);
  });

  it.each(["auth", "key", "password", "note"])("remembers the decoded password of an encoded one in a form field or cookie named %s", (name) => {
    const encoded = encodeURIComponent(`Basic ${U}`);
    const reads: Array<(context: ReturnType<typeof createRedactionContext>) => unknown> = [
      (context) => context.cleanForm(`${name}=${encodeURIComponent(encoded)}&a=1`),
      (context) => context.cleanHeaders({ cookie: `${name}=${encoded}` }),
      (context) => context.cleanHeaders({ "set-cookie": `${name}=${encoded}; Path=/` }),
    ];
    for (const read of reads) {
      const context = createRedactionContext();
      expect(JSON.stringify(read(context))).not.toContain(U);
      expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
    }
  });

  it.each(["k7", "z", "1", "é", "+/"])("hides a short Basic password %s", (password) => {
    const token = basic(`alice:${password}`);
    const reads: Array<(context: ReturnType<typeof createRedactionContext>) => unknown> = [
      (context) => context.clean(`sent Basic ${token}`),
      (context) => context.clean(`Authorization: Basic\r\n ${token}`),
      (context) => context.clean(JSON.stringify(`Authorization: Basic\r\n\t${token}`)),
      (context) => context.cleanHeaders({ authorization: `Basic ${token}` }),
      (context) => context.cleanHeaders({ "x-forwarded-authorization": `Basic ${token}` }),
      (context) => context.cleanHeaders({ cookie: `theme=${encodeURIComponent(`Basic ${token}`)}` }),
      (context) => context.cleanForm(`note=${encodeURIComponent(`Basic ${token}`)}`),
    ];
    for (const read of reads) {
      const context = createRedactionContext();
      expect(JSON.stringify(read(context))).not.toContain(token);
      expect(context.clean(`echo ${password} done, x${password}x`)).toBe(`echo ${M} done, x${password}x`);
    }
  });

  // `???` and `>>>` encode to `/` and `+`, which serializers escape.
  const slashed = basic(`al:a???>>>${V}`);
  const upper = (text: string) => text.replace(/[+/=]/g, (char) => `\\u00${char.charCodeAt(0).toString(16).toUpperCase()}`);
  it.each<[string, string]>([
    ["an escaped slash", slashed.replace(/\//g, "\\/")],
    ["an escaped slash in JSON in a string", JSON.stringify(slashed.replace(/\//g, "\\/")).slice(1, -1)],
    ["HTML-safe escapes", upper(slashed)],
    ["escaped HTML-safe escapes", JSON.stringify(upper(slashed)).slice(1, -1)],
    ["hex escapes", slashed.replace(/[+/=]/g, (char) => `\\x${char.charCodeAt(0).toString(16)}`)],
  ])("hides a credential written with %s whole, and remembers its password", (_name, written) => {
    expect(slashed).toMatch(/\/.*\+|\+.*\//);
    for (const [before, after] of [["sent Basic ", " upstream"], ['{"note":"', '"}'], ['{\\"note\\":\\"', '\\"}']]) {
      const context = createRedactionContext();
      expect(context.clean(`${before}${written}${after}`)).toBe(`${before}${M}${after}`);
      expect(context.clean(`echo a???>>>${V} done`)).toBe(`echo ${M} done`);
    }
  });

  it.each<[string, (token: string) => string]>([
    ["folded", (token) => `Basic\r\n ${token}`],
    ["folded with a tab", (token) => `Basic \n\t${token}`],
    ["with an escaped fold", (token) => `Basic\\r\\n ${token}`],
    ["with hex escapes", (token) => `Basic ${token.replace(/[+/=]/g, (char) => `\\x${char.charCodeAt(0).toString(16)}`)}`],
    ["percent-encoded", (token) => encodeURIComponent(`Basic ${token}`)],
  ])("remembers the password of one %s in a credential header of a map", (_name, written) => {
    for (const name of ["authorization", "proxy-authorization", "x-forwarded-authorization", "x-auth-key"]) {
      for (const password of ["k7", `a???>>>${V}`]) {
        const context = createRedactionContext();
        const token = basic(`al:${password}`);
        expect(JSON.stringify(context.cleanHeaders({ [name]: written(token) }))).not.toContain(token.slice(0, 6));
        expect(context.clean(`echo ${password} done`)).toBe(`echo ${M} done`);
      }
    }
  });

  it("reads a short padded Basic credential", () => {
    const token = basic(":z");
    expect(token).toHaveLength(4);
    for (const read of [
      (context: ReturnType<typeof createRedactionContext>) => context.clean(`sent Basic ${token} on`),
      (context: ReturnType<typeof createRedactionContext>) => context.cleanHeaders({ authorization: `Basic ${token}` }),
      (context: ReturnType<typeof createRedactionContext>) => context.cleanForm(`note=${encodeURIComponent(`Basic ${token}`)}`),
    ]) {
      const context = createRedactionContext();
      expect(JSON.stringify(read(context))).not.toContain(token);
      expect(context.clean("echo z done")).toBe(`echo ${M} done`);
    }
    expect(createRedactionContext().clean("Basic One plan w")).toBe("Basic One plan w");
  });

  it.each([
    "Options", "Operations", "Overview", "Only", "Okta", "Open", "OpenID", "OpenSSL", "OnlyOffice", "Open-source", "Over-the-air",
  ])("checks an ambiguous Basic label (case %#)", (text) => {
    expect(basicPasswords(text, new Work(1_000), true).length).toBeGreaterThan(0);
    const context = createRedactionContext();
    expect(context.clean(`Basic ${text} and basic ${text}.`)).toBe(`Basic ${text} and basic ${text}.`);
    expect(context.cleanHeaders({ "x-title": `Basic ${text}`, [text]: "1" })).toEqual({ "x-title": `Basic ${text}`, [text]: "1" });
    expect(context.clean(`see ${text}`)).toBe(`see ${text}`);
  });

  it("reads a credential after Basic as one when its spelling looks like a word", () => {
    for (const [pair, password] of [["b:arws", "arws"], ["b:arw", "arw"]]) {
      const token = basic(pair).replace(/=+$/, "");
      expect(token).toMatch(/^[A-Z]?[a-z]+$/);
      for (const read of [
        (context: ReturnType<typeof createRedactionContext>) => context.clean(`sent Basic ${token} on`),
        (context: ReturnType<typeof createRedactionContext>) => context.cleanHeaders({ "x-note": `sent Basic ${token} on` }),
        (context: ReturnType<typeof createRedactionContext>) => context.cleanHeaders({ authorization: `Basic ${U}, Basic ${token}` }),
        (context: ReturnType<typeof createRedactionContext>) => context.cleanForm(`note=${encodeURIComponent(`Basic ${token}`)}`),
      ]) {
        const context = createRedactionContext();
        expect(JSON.stringify(read(context))).not.toContain(token);
        expect(context.clean(`echo ${password} and ${token} done`)).toBe(`echo ${M} and ${M} done`);
      }
    }
  });

  it("redacts encoded cursors", () => {
    const context = createRedactionContext();
    for (const [position, rest] of [["arrayconnection:5", '"count":5'], ["arrayconnection:1234", '"total":1234'], ["at:2026-12-30T10:00:00Z", '"at":"2026-12-30T10:00:00Z"']]) {
      expect(context.clean(`{"endCursor":"${basic(position)}",${rest}}`)).toBe(`{"endCursor":"${M}",${rest}}`);
    }
    expect(context.clean("5 of 1234, HTTP/1.1")).toBe("5 of 1234, HTTP/1.1");
    const content = basic(JSON.stringify({ text: "a".repeat(60_000) }));
    expect(context.clean(`{"content":"${content}"}`)).toBe(`{"content":"${M}"}`);
    expect(context.clean("later text")).toBe("later text");
  });

  it("checks Basic classification for other encoded inputs", () => {
    const head = JSON.stringify({ alg: "HS256", typ: "JWT" });
    const encoded = Buffer.from(head).toString("base64url");
    const context = createRedactionContext();
    context.cleanHeaders({ authorization: `Bearer ${encoded}.${encoded}.${signatureLike}`, "x-api-key": encoded });
    context.clean(`token=${encoded}.${encoded}.${signatureLike} "${encoded}"`);
    expect(context.clean(`header ${head}`)).toBe(`header ${head}`);
  });

  it("reads a Basic password as UTF-8", () => {
    const context = createRedactionContext();
    context.cleanHeaders({ "proxy-authorization": `Basic ${basic("u:pässwörd-test")}` });
    expect(context.clean("echo pässwörd-test")).toBe(`echo ${M}`);
    const prose = 'Basic training and basic understanding of "documentation" and "src/redaction"';
    expect(context.clean(prose)).toBe(prose);
  });
});

describe("form bodies", () => {
  const FORM = "application/x-www-form-urlencoded";

  it("hides credentials in form fields and nested values", () => {
    const context = createRedactionContext();
    expect(context.cleanForm(`user=al&password=test%2Dpw+x;y&next=%2Fcb%3Fcode%3Dabc123XYZ%26state%3Ds&&token&n=1`, `${FORM}; charset=utf-8`))
      .toBe(`user=al&password=${M}&next=%2Fcb%3Fcode%3D${M}&&token&n=1`);
    expect(context.clean("echo test-pw x;y")).toBe(`echo ${M}`);
    expect(context.cleanForm(`user%5Bpassword%5D=${V}&next=https%3A%2F%2Fu%3A${V}%40h.example.test%2F&b=2`))
      .toBe(`user%5Bpassword%5D=${M}&next=https%3A%2F%2F${M}%40h.example.test%2F&b=2`);
  });

  it("hides a value that is still encoded past the layers it reads", () => {
    let value = `token=${V}`;
    for (let layer = 0; layer < 5; layer += 1) value = encodeURIComponent(value);
    expect(createRedactionContext().cleanForm(`next=${value.replace(/-/g, "%2D")}&b=2`)).toBe(`next=${M}&b=2`);
  });

  it("withholds and remembers a form value when its field name is still encoded", () => {
    let name = "%70assword";
    for (let layer = 1; layer < 5; layer += 1) name = encodeURIComponent(name);
    const context = createRedactionContext();
    expect(context.cleanForm(`${name}=${encodeURIComponent(V)}&locale=en`)).toBe(`${name}=${M}&locale=en`);
    expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it("reads JSON sent as a form as the text it is", () => {
    expect(createRedactionContext().cleanForm('{"password":"test&tail","b":"c"}', FORM)).toBe(`{"password":"${M}","b":"c"}`);
  });

  it.each([`${FORM}, text/plain`, `text/plain; x="${FORM}`, `text/plain; x="a, ${FORM}"`, `${FORM};;;=`,
    `${FORM}; x=", text/plain; y="`, `${FORM}; a=b; x="\\", text/plain", ${FORM}`, `${FORM}; x="text/plain"`])("withholds a body whose type %j is mixed or cannot be read", (type) => {
    const context = createRedactionContext();
    expect(context.cleanForm(`password=${V}&user=al`, type)).toBe(M);
    expect(context.clean("later text")).toBe(M);
  });

  it("cleans a body of another type as text, and a repeated form type as a form", () => {
    expect(createRedactionContext().cleanForm("user=al password=test-pw", "text/plain; charset=utf-8")).toBe(`user=al password=${M}`);
    expect(createRedactionContext().cleanForm(`password=${V}&user=al`, `${FORM},\n${FORM}`)).toBe(`password=${M}&user=al`);
    // A quoted parameter that holds no media type is only a parameter.
    expect(createRedactionContext().cleanForm(`password=${V}&user=al`, `${FORM}; charset="utf-8"; x="https://h.example.test/a, b"`)).toBe(`password=${M}&user=al`);
  });

  it("remembers a field's value with its plus signs read as written and as spaces", () => {
    const context = createRedactionContext();
    expect(context.cleanForm('payload={"password":"test+two"}&b=1')).toBe(`payload={"password":"${M}"}&b=1`);
    expect(context.clean("echo test two, test+two")).toBe(`echo ${M}, ${M}`);
  });

  it("hides a multipart part under a credential name up to its own boundary", () => {
    const part = (name: string, content: string) => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${content}\r\n`;
    const context = createRedactionContext();
    expect(context.clean(`${part("user", "alice")}${part("password", `--b-x\r\n${V}`)}${part("note", "hello")}--b--\r\nafter`))
      .toBe(`${part("user", "alice")}${part("password", `${M}\r\n${M}`)}${part("note", "hello")}--b--\r\nafter`);
    // No boundary is known: the part runs to the end.
    expect(context.clean(`Content-Disposition: form-data; name=password\n\n${V}\n--b--`)).toBe(`Content-Disposition: form-data; name=password\n\n${M}\n${M}`);
  });

  it.each([
    ["a quoted filename", String.raw`filename="report\"; name=photo; end.csv"`],
    ["a malformed filename", 'filename="5" disk.png"'],
  ])("reads the multipart field name after %s", (_name, filename) => {
    const context = createRedactionContext();
    const disposition = `Content-Disposition: form-data; ${filename}; name="password"`;
    const body = `--example\r\n${disposition}\r\n\r\n${V}\r\n--example--`;
    expect(context.clean(body)).toBe(body.replace(V, M));
    expect(context.clean(`echo ${V}`)).toBe(`echo ${M}`);
  });

  it.each([
    ["string", (body: string) => body, M],
    ["object", (body: string) => ({ request: { body }, status: "accepted" }), '"masked"'],
  ] as const)("hides and remembers a multipart password in a JSON %s", async (_name, snapshot, marker) => {
    const password = `test-form/"${V}"`;
    const form = new FormData();
    form.append("password", password);
    form.append("label", 'Example "report"');
    const body = await new Response(form).text();
    const context = createRedactionContext({ marker });
    expect(JSON.parse(context.clean(JSON.stringify(snapshot(body))))).toEqual(snapshot(body.replace(password, marker)));
    expect(context.clean(`echo ${password}`)).toBe(`echo ${marker}`);
  });

  it("writes a JSON marker for a numeric multipart password echo", async () => {
    const pin = 123456;
    const form = new FormData();
    form.append("password", String(pin));
    const body = await new Response(form).text();
    const context = createRedactionContext();
    const snapshot = { body, received: pin, status: 200 };
    expect(JSON.parse(context.clean(JSON.stringify(snapshot)))).toEqual({ ...snapshot, body: body.replace(String(pin), M), received: M });
  });

  it("writes JSON markers for credentials across separate text calls", async () => {
    const pin = 123456;
    const form = new FormData();
    form.append("password", String(pin));
    const body = await new Response(form).text();
    const context = createRedactionContext({ knownSecrets: ["false"] });
    expect(JSON.parse(context.clean(JSON.stringify({ body })))).toEqual({ body: body.replace(String(pin), M) });
    expect(JSON.parse(context.clean(JSON.stringify({ received: pin })))).toEqual({ received: M });
    expect(JSON.parse(context.clean('{"received":false,"ready":true}'))).toEqual({ received: M, ready: true });
    expect(JSON.parse(context.clean(JSON.stringify([pin, 200])))).toEqual([M, 200]);
    expect(context.clean(`received ${pin} items`)).toBe(`received ${M} items`);
  });

  it.each([
    ["pwd", "test-pass-1234", true], ["otp", "123456", true], ["encryption_key", "test-pass-1234", true], ["password", "  hunter  ", true], ["code", "pending", false],
  ])("cleans the multipart field %s", (name, content, remembered) => {
    const context = createRedactionContext();
    const text = `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${content}\r\n--b--`;
    expect(context.clean(text)).toBe(text.replace(content, M));
    expect(context.clean(`failed for ${content.trim()} now`)).toBe(`failed for ${remembered ? M : content} now`);
  });
});

describe("hostile input", () => {
  let reads = 0;
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  /** A list whose first read runs `change`. */
  const changing = (items: unknown[], change: () => void) => new Proxy(items, {
    getOwnPropertyDescriptor: (target, key) => { change(); return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  const once = (change: () => void) => { let done = false; return () => { if (!done) { done = true; change(); } }; };
  const pairs: unknown[] = [];
  pairs.push(changing(["a", "1"], once(() => pairs.push(["authorization", `Bearer ${V}`]))));
  const record: Record<string, unknown> = {};
  record.a = changing(["1"], once(() => { record.authorization = `Bearer ${V}`; }));
  const replaced: Record<string, unknown> = { authorization: "Bearer test-old" };
  replaced.a = changing(["1"], once(() => { replaced.authorization = `Bearer ${V}`; }));
  const map = new Map<string, unknown>();
  map.set("a", changing(["1"], once(() => map.set("authorization", `Bearer ${V}`))));
  /** A source that runs `change` when `key` is read for the second time, while what was read first is checked. */
  const late = <T extends object>(target: T, key: string, change: () => void): T => {
    let times = 0;
    return new Proxy(target, { getOwnPropertyDescriptor: (of, read) => { if (read === key && (times += 1) === 2) change(); return Reflect.getOwnPropertyDescriptor(of, read); } });
  };
  const latePairs: unknown[] = [["a", "1"]];
  const lateRecord: Record<string, unknown> = { a: "1" };
  const lateValues: unknown[] = ["1"];
  const descriptor = { value: V, enumerable: true, configurable: true, writable: true };

  // A nested list that changes what holds it only once both were read and checked: no number of checks is enough.
  const always = (items: unknown[], change: () => void) => { let times = 0; return changing(items, () => { if ((times += 1) > 2 * (items.length + 2)) change(); }); };
  const lastPairs: unknown[] = [["a", "1"]];
  lastPairs.push(always(["b", "2"], () => { lastPairs[0] = ["authorization", `Bearer ${V}`]; }));
  const lastRecord: Record<string, unknown> = { a: "1" };
  lastRecord.b = always(["2"], () => { lastRecord.authorization = `Bearer ${V}`; });
  /** A map that is a Proxy and replaces the credential it was just asked for when `key`, read later, is read the `nth` time. */
  const replacing = (target: object, key: string, nth: number, change: () => void) => {
    let times = 0;
    return new Proxy(target, { getOwnPropertyDescriptor: (of, read) => { if (read === key && (times += 1) === nth) change(); return Reflect.getOwnPropertyDescriptor(of, read); } });
  };
  const rootRecord: Record<string, unknown> = { authorization: "Bearer test-old", z: "1" };
  const rootPairs: unknown[] = [["authorization", "Bearer test-old"], ["z", "1"]];
  type Visit = (value: string, name: string) => void;
  const visitAll = (visit: Visit) => { visit("1", "a"); visit(`Bearer ${V}`, "authorization"); };
  /** A Headers-like object whose method `name` is a getter; `forEach`'s first answer leaves the credential out. */
  const gettered = (name: string) => {
    let times = 0;
    const methods: Record<string, unknown> = { get() {}, append() {}, forEach: visitAll };
    const first = name === "forEach" ? (visit: Visit) => visit("1", "a") : methods[name];
    return Object.defineProperty(Object.assign(Object.create({ own: 1 }), methods), name, { get: () => ((times += 1) === 1 ? first : methods[name]) }) as object;
  };
  const swapped: Record<string, unknown> = Object.assign(Object.create({ own: 1 }), {
    get() {}, append() {}, forEach(visit: Visit) { visit("1", "a"); swapped.forEach = visitAll; },
  });
  const endless = (): object => new Proxy({}, { getPrototypeOf: () => endless() });

  it.each<[string, unknown]>([
    ["a getter", { get authorization() { return V; } }],
    ["a throwing getter", { get authorization() { throw new Error(V); } }],
    ["a pair with a getter", [["authorization", `Bearer ${V}`], Object.defineProperty(["x", ""], 1, { get: () => V })]],
    ["a width that changes", new Proxy({ a: "1" }, { ownKeys: () => ((reads += 1) % 2 === 1 ? ["a"] : ["a", "b"]), getOwnPropertyDescriptor: () => descriptor })],
    ["a pair list a nested pair adds to", pairs],
    ["a record a nested list adds to", record],
    ["a record a nested list replaces a value of", replaced],
    ["a Map a nested list adds to", map],
    ["a pair list that grows while it is checked", late(latePairs, "0", () => latePairs.push(["authorization", `Bearer ${V}`]))],
    ["a record that grows while it is checked", late(lateRecord, "a", () => { lateRecord.authorization = `Bearer ${V}`; })],
    ["a nested list that grows while its record is checked", late({ "x-token": lateValues, a: "1" }, "a", () => lateValues.push(V))],
    ["a list of pairs whose last pair changes it while it is checked", lastPairs],
    ["a record whose last nested list changes it while it is checked", lastRecord],
    ["a record that replaces a value already read in its last check", replacing(rootRecord, "z", 2, () => { rootRecord.authorization = `Bearer ${V}`; })],
    ["a list of pairs that replaces a pair already read in its last check", replacing(rootPairs, "1", 2, () => { rootPairs[0] = ["authorization", `Bearer ${V}`]; })],
    ["a proxy of a record that changes nothing", new Proxy({ authorization: `Bearer ${V}` }, {})],
    ["a Headers-like object whose forEach getter first leaves a field out", gettered("forEach")],
    ["a Headers-like object with a get getter", gettered("get")],
    ["a Headers-like object with an inherited append getter", Object.create(gettered("append"))],
    ["a Headers-like object whose forEach is replaced while it is read", swapped],
    ["a Headers-like object with endless prototypes", endless()],
    ["a throwing trap", new Proxy({}, { ownKeys: () => { throw new Error(V); } })],
    ["a revoked proxy", revoked.proxy],
    ["a cycle", cyclic],
    ["a value that is no text", { authorization: { toString: () => V } }],
    ["a hole in a pair list", [["a", "1"], , ["b", "2"]]],
    ["a pair of three", [["authorization", V, "x"]]],
    ["a Set", new Set([V])],
    ["a header text", `authorization: ${V}`],
    ["a Headers-like object that throws", Object.assign(Object.create({ own: 1 }), { get() {}, append() {}, forEach() { throw new Error(V); } })],
  ])("withholds %s with a fixed error, and hides every later text", (_name, headers) => {
    const context = createRedactionContext();
    let error: unknown;
    try { context.cleanHeaders(headers); } catch (thrown) { error = thrown; }
    expect(error).toBeInstanceOf(RedactionSourceError);
    expect(`${String(error)}${(error as Error).stack}${JSON.stringify(error)}`).not.toContain(V);
    expect(context.clean(`echo ${V}`)).toBe(M);
    expect(() => context.cleanHeaders({ a: "1" })).toThrow(RedactionSourceError);
    expect(context.cleanForm("a=1")).toBe(M);
  });

  it.each([1, 2])("rejects a Headers-like source over the field limit on read %i even when it handles visitor errors", (overflowOn) => {
    let read = 0;
    const headers = Object.assign(Object.create({ own: 1 }), {
      get() {}, append() {},
      forEach(visit: (value: string | undefined, name: string) => void) {
        read += 1;
        try {
          for (let index = 0; index < 200_000; index += 1) visit(undefined, "x-note");
          if (read === overflowOn) visit("extra note", "x-note");
        } catch {
          // This iterator ends the walk when its visitor refuses another field.
        }
      },
    });
    const context = createRedactionContext();
    expect(() => context.cleanHeaders(headers)).toThrow(RedactionSourceError);
    expect(context.clean("later diagnostic")).toBe(M);
  });

  describe("a header list that changes while it is read", () => {
    type Add = (value: unknown, name: string) => void;
    /** A Headers-like object that keeps the visitor of its first read, and runs `read` with it on each later one. */
    const keeping = (read: (kept: Add, visit: Add) => void) => {
      let kept: Add | undefined;
      return Object.assign(Object.create({ own: 1 }), {
        get() {}, append() {},
        forEach(visit: Add) {
          if (kept) return read(kept, visit);
          kept = visit;
          visit("1", "a");
        },
      }) as object;
    };
    const add = (visit: Add) => visit(`Bearer ${V}`, "authorization");

    it.each<[string, object]>([
      ["adds a field to the first read during the second", keeping((kept, visit) => { add(kept); visit("1", "a"); add(visit); })],
      ["adds a field to the first read only", keeping((kept, visit) => { visit("1", "a"); add(kept); })],
      ["handles the refusal of a late field", keeping((kept, visit) => { visit("1", "a"); try { add(kept); } catch { /* It carries on. */ } })],
      ["adds the same field after each read", (() => {
        let last: Add = () => {};
        const methods = Object.assign(Object.create({ own: 1 }), { get() {}, append() {}, forEach(visit: Add) { last = visit; visit("1", "a"); } }) as object;
        return new Proxy(methods, { getOwnPropertyDescriptor: (of, key) => { if (key === "append") add(last); return Reflect.getOwnPropertyDescriptor(of, key); } });
      })()],
    ])("withholds one that %s, and hides every later text", (_name, headers) => {
      const context = createRedactionContext();
      expect(() => context.cleanHeaders(headers)).toThrow(RedactionSourceError);
      expect(context.clean(`echo ${V}`)).toBe(M);
    });

    it("writes what was read, whatever the list holds afterwards", () => {
      let kept: Add | undefined;
      const headers = Object.assign(Object.create({ own: 1 }), { get() {}, append() {}, forEach(visit: Add) { kept = visit; visit("1", "a"); add(visit); } }) as object;
      const cleaned = createRedactionContext().cleanHeaders(headers);
      expect(() => kept!("2", "b")).toThrow(RedactionSourceError);
      expect(cleaned).toEqual({ a: "1", authorization: `Bearer ${M}` });
    });

    it("writes only what the first read gave, whatever the object becomes while it is checked", () => {
      let lookups = 0;
      const methods = Object.assign(Object.create({ own: 1 }), { get() {}, append() {}, forEach(visit: Add) { visit("1", "a"); } }) as { forEach(visit: Add): void };
      const headers = new Proxy(methods, {
        getOwnPropertyDescriptor(of, key) {
          // Looked up once before the first read and once after each read.
          if (key === "append" && (lookups += 1) === 3) of.forEach = (visit) => visit("2", "b");
          return Reflect.getOwnPropertyDescriptor(of, key);
        },
      });
      expect(createRedactionContext().cleanHeaders(headers)).toEqual({ a: "1" });
      expect(lookups).toBe(3);
    });
  });

  it("does not share captured values between contexts used at the same time", () => {
    const [first, second] = [createRedactionContext(), createRedactionContext()];
    // The second context is used while the first one reads a map.
    const headers = Object.assign(Object.create({ own: 1 }), {
      get() {}, append() {},
      forEach(visit: (value: string, name: string) => void) {
        visit(`Basic ${U}`, "authorization");
        expect(second.cleanHeaders({ "x-note": V })).toEqual({ "x-note": V });
      },
    });
    expect(first.cleanHeaders(headers)).toEqual({ authorization: `Basic ${M}` });
    expect(second.cleanForm(`note=${V}`)).toBe(`note=${V}`);
    expect(first.cleanForm(`note=${V}`)).toBe(`note=${M}`);
  });

  const LONG = `${V}-${"a".repeat(65_536)}`;
  it.each<[string, (context: ReturnType<typeof createRedactionContext>) => unknown]>([
    ["header", (context) => context.cleanHeaders({ "x-api-key": LONG })],
    ["cookie", (context) => context.cleanHeaders({ cookie: `sid=${LONG}` })],
    ["bearer", (context) => context.cleanHeaders({ "x-note": `sent Bearer ${LONG}` })],
    ["glued", (context) => context.cleanHeaders({ "x-note": `a=1&token=${LONG}&b=2` })],
  ])("withholds a %s credential too long to remember, and every later text", (_name, read) => {
    const context = createRedactionContext();
    expect(() => read(context)).toThrow(RedactionSourceError);
    expect(context.clean(`echo ${LONG}`)).toBe(M);
  });

  it.each<[string, (context: ReturnType<typeof createRedactionContext>) => unknown]>([
    ["form field", (context) => context.cleanForm(`a=1&password=${LONG}`)],
    ["bearer in a plain form field", (context) => context.cleanForm(`note=Bearer+${LONG}`)],
    ["multipart part", (context) => context.clean(`Content-Disposition: form-data; name=password\n\n${LONG}`).split("\n").pop()],
    ["Basic credential", (context) => context.clean(`Basic ${basic(`al:${LONG}`)}`)],
  ])("hides a %s too long to remember with its text, and every later text", (_name, read) => {
    const context = createRedactionContext();
    expect(read(context)).toBe(M);
    expect(context.clean(`echo ${LONG}`)).toBe(M);
  });

  const lines: Array<[string, string]> = [
    ["Bearer", `Authorization: Bearer ${LONG}`], ["bare", `Host: h\nAuthorization: ${LONG}\nAccept: a`], ["folded", `Proxy-Authorization: Bearer\r\n ${LONG}`],
    ["escaped folded", JSON.stringify(`Authorization: Bearer\r\n ${LONG}`)], ["second", `Authorization: a b, Authorization: Bearer ${LONG}`],
    ["quoted", `Authorization: "${LONG}"`], ["cookie", `Cookie: a=1; sid=${LONG}`], ["set-cookie", `Set-Cookie: sid=${LONG}; Path=/`],
    ["API key", `X-Api-Key: ${LONG}`], ["quoted API key", `X-Api-Key: "${LONG}"`], ["JSON", `{"authorization":"${LONG}"}`], ["prose", `sent bearer ${LONG}`],
  ];
  it.each(lines)("withholds a text whose %s header line holds a credential too long to remember, and every later text", (_name, text) => {
    for (const read of [(context: ReturnType<typeof createRedactionContext>) => context.clean(text), (context: ReturnType<typeof createRedactionContext>) => context.cleanForm(text, "text/plain")]) {
      const context = createRedactionContext();
      expect(new Set(read(context).split(/\r?\n/))).toEqual(new Set([M]));
      expect(context.clean(`echo ${LONG}`)).toBe(M);
    }
  });

  it("does not withhold a long text for a short credential in it", () => {
    const filler = "a".repeat(70_000);
    for (const text of [`Authorization: Bearer ${V}\nnote ${filler}`, `Cookie: sid=${V}; ${"b=c; ".repeat(15_000)}`, JSON.stringify({ a: `Authorization: Bearer\n ${V}`, b: filler })]) {
      const context = createRedactionContext();
      context.clean(text);
      expect(context.clean(`echo ${V} later`)).toBe(`echo ${M} later`);
    }
  });

  // Short enough that a run captured whole is remembered in every spelling, not withheld before it is read.
  const SIZE = 30_000;
  const run = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));
  it.each<[string, readonly string[], (context: ReturnType<typeof createRedactionContext>, text: string) => unknown]>([
    ["text", ["Basic ", "basic basic\t", `Basic ${U} `, "basic\n ", "Basic \\/", "\\", '"AAAAAAAAAAAAAAAA', 'X-Api-Key: "a" b\n', "--b\n", 'Content-Disposition: form-data; name="password"\n\n--b\n'], (context, text) => context.clean(text)],
    ["cookie", ["a=b;", '"', '\\"', 'a="b";', "=;=", "sid=x;"], (context, text) => context.cleanHeaders({ cookie: text })],
    ["set-cookie", ["a=b,", ",", 'a="b\\', "\n", "sid=x,"], (context, text) => context.cleanHeaders({ "set-cookie": text })],
    ["authorization", ["a ", 'a="b",', "%25", '\\"', 'realm="', "realm ", 'realm="a b",'], (context, text) => context.cleanHeaders({ authorization: text })],
    ["location", ["%25", "//", "//a:", "@", "'"], (context, text) => context.cleanHeaders({ location: text })],
    ["form", ["&", "=", "a=b&", "%25", "+", "password=a&", "a=%2F%2Fu%3Av%40&", "%F0%9F"], (context, text) => context.cleanForm(text)],
  ])("reads long runs in linear work: %s", (_name, units, clean) => {
    for (const unit of units) {
      const context = createRedactionContext();
      clean(context, run(unit));
      expect(context.lastWork, JSON.stringify(unit)).toBeLessThanOrEqual(64 * SIZE);
    }
  }, 60_000);

  it.each([",", " ", ", ", "a", "a-", "bearer ", "a \\", "\\", "\\n", "\\\\n", "bearer\\n", ",a ", 'bearer ="', "a\0"])("looks for later schemes in a run of %j in linear time", (unit) => {
    // Past the test's time limit when each character starts the search again.
    for (const before of ["", "bearer ", ",a "]) laterCredentials(before + unit.repeat(500_000 / unit.length), M, new Work(Number.MAX_SAFE_INTEGER), true);
  });

  it("fails closed past the work limit", () => {
    const context = createRedactionContext({ maxWork: 50 });
    expect(() => context.cleanHeaders({ "x-note": "z".repeat(100) })).toThrow(RedactionSourceError);
    expect(context.clean("later")).toBe(M);
    expect(createRedactionContext({ maxWork: 50 }).cleanForm(`a=${"z".repeat(100)}`)).toBe(M);
  });
});
