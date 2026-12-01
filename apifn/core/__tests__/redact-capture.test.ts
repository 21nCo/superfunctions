/**
 * The capture layer (API-41 architecture reset, local review round 25): every marker the emitter writes over input
 * goes through mask(), which reports the replaced text to the capture, and the registry derives what it records from
 * that text alone (derivePieces). Fake values are assembled at runtime, so no committed literal has a detector's shape.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REDACTED, contextOf, createCredentialRegistry, redactBodyIn, redactHeaderMap, redactTextIn, urlIn, type Context } from "../src/redact.js";
import { derivePieces, droppedMembers } from "../src/redact-syntax.js";
import { formDecode, percentDecode } from "../src/redact-keys.js";

const fake = (label: string) => ["test", label, "value"].join("-");
const vectors = JSON.parse(readFileSync(new URL("../../collections/__tests__/fixtures/redaction-vectors.json", import.meta.url), "utf8"));
const value = fake("vector");
const fill = (template: string) =>
  Object.entries(vectors.fill as Record<string, string>).reduce((text, [placeholder, with_]) => text.split(placeholder).join(with_), template.split(vectors.placeholder).join(value));

/** The text an input can hold a found value as: as written, without tabs and newlines, and decoded up to three times. */
function readings(input: string): string[] {
  const out = new Set([input, input.replace(/[\t\n\r]/g, "")]);
  for (let round = 0; round < 3; round += 1) {
    for (const text of [...out]) {
      out.add(percentDecode(text));
      out.add(formDecode(text));
      out.add(text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_m, escape: string) => (escape.length === 5 ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : escape)));
    }
  }
  return [...out];
}

const markers = (text: string): number => text.split(REDACTED).length - 1;

/**
 * Runs one emitter with a recording capture. Unless the emitter reported unreadable input (unparsed: provenance is
 * incomplete, so the field is withheld), every new marker in its output was reported by a found() call, and every
 * found() call reports text the input holds (as written or decoded).
 */
function expectCaptured(input: string, emit: (ctx: Context) => string, redactHeaders: string[] = []): void {
  const found: unknown[][] = [];
  let unparsed = false;
  const ctx: Context = { ...contextOf({ redactHeaders }), capture: { found: (_key, values) => void found.push([...values]), unparsed: () => void (unparsed = true) } };
  const output = emit(ctx);
  if (unparsed) return;
  expect(markers(output) - markers(input), `${JSON.stringify(input)} -> ${JSON.stringify(output)}`).toBeLessThanOrEqual(found.length);
  const sources = readings(input);
  for (const values of found) {
    // The base rule's final pass re-reads the emitter's own output: text with a marker in it is never registered.
    const held = values.length === 0 || values.some((item) => typeof item !== "string" || item === "" || item.includes("[REDACTED") || sources.some((text) => text.includes(item)));
    expect(held, `${JSON.stringify(input)} reported ${JSON.stringify(values)}`).toBe(true);
  }
}

const BASE = "https://h.example.test/a/b";
const V = fake("shape");
const W = fake("shape-other");
const esc = [...V].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const ui = (secret: string) => `${["u", secret].join(":")}@`;
/** Header shapes from local review rounds 20-25 (strong headers, every delimiter and wrapper), [name, value]. */
const HEADER_SHAPES: Array<[string, string]> = [
  ["authorization", `Bearer ${V} extra`], ["authorization", `Bearer ${V},${W}`], ["x-api-key", `"${V},${W}" second`],
  ["authorization", `Bearer https://${ui(V)}o.example.test/`], ["x-api-key", `x"y ${V}`], ["x-api-key", `"unclosed ${V}`],
  ["x-api-key", `"${V}\\\\" second`], ["authorization", `Custom ["${V}"]`], ["x-api-key", `{"note":"${V}"}`], ["x-api-key", `${W};${V}`],
  ["authorization", `Custom aaaa bbbb {"access_token": "${V}",`], ["authorization", `Custom {access_token:${V}}`], ["authorization", `Custom key='${V}'`],
  ["x-api-key", `(${V}) second`], ["x-api-key", `<${V}> second`], ["authorization", `Bearer ${V}|${W}`], ["x-api-key", `${V}:${W}`],
  ["authorization", `Custom [true,"${esc}"]`], ["authorization", `Custom [null,"${esc}"]`], ["x-api-key", `[false,"${esc}"]`], ["x-api-key", `[true,"${esc}"`],
  ["authorization", `Digest realm="api.example.test", qop=auth, response="${V}"`], ["authorization", `Basic ${Buffer.from(`alice:${V}`).toString("base64")}`],
  ["x-auth-request-redirect", "https://a.example.test/cb?state=pending"], ["x-ratelimit-remaining-tokens", "149984"], ["x-custom-credential", `pre ${V} post`],
];
/** URL shapes from rounds 20-25 (keyed tails, matrix, opaque paths, explicit delimiters), read on every URL position. */
const URL_SHAPES = [
  `https://h.example.test/token=a/https:/${ui(V)}o.example.test/x`, `https://h.example.test/token=a/https:\\${ui(V)}o.example.test/x`,
  `https://h.example.test/token=a//${ui(V)}o.example.test/x`, `https://h.example.test/x;jsessionid=${V};v=2`, `https://h.example.test/token=${V}/../safe`,
  `https://o.example.test/cb??access_token=${V}&page=2`, `https://o.example.test/cb?x=1##access_token=${V}`, `custom:token=${V}?#`,
  `mailto:token=${V}&x=1`, `urn:x:token=${V};client_secret=${W}`, `../callback?access_token=${V}`, `https:alice:${V}@h.example.test/p`,
  `https://h.example.test/a;access_token=${encodeURIComponent(`https://u:${V}@o.example.test/cb?client_secret=${W}`)}`,
];

describe("capture through the mask() choke point", () => {
  it("reports every marker the emitter writes over a redaction vector", () => {
    for (const shape of vectors.shapes as string[]) expectCaptured(fill(shape), (ctx) => redactTextIn(fill(shape), ctx));
    for (const { text, redactHeaders } of vectors.configured as Array<{ text: string; redactHeaders: string[] }>) expectCaptured(fill(text), (ctx) => redactTextIn(fill(text), ctx), redactHeaders);
    const { prefixes, forms, suffixes } = vectors.combinations as Record<string, string[]>;
    for (const prefix of prefixes) for (const form of forms) for (const suffix of suffixes) expectCaptured(prefix + fill(form) + suffix, (ctx) => redactTextIn(prefix + fill(form) + suffix, ctx));
    const urls = vectors.urls;
    for (const scheme of urls.schemes as string[]) {
      for (const separator of urls.separators as string[]) {
        for (const info of urls.userinfo as string[]) for (const host of urls.hosts as string[]) expectCaptured(fill(`${scheme}${separator}${info}{AT}${host}`), (ctx) => urlIn(fill(`${scheme}${separator}${info}{AT}${host}`), ctx, urls.base));
      }
    }
    for (const { kind, input, name } of vectors.structured.cases as Array<{ kind: string; input: string; name?: string }>) {
      const text = fill(input);
      if (kind === "url") expectCaptured(text, (ctx) => urlIn(text, ctx, vectors.structured.base));
      else if (kind === "form") expectCaptured(text, (ctx) => redactBodyIn(text, ctx, "application/x-www-form-urlencoded"));
      else if (kind === "json") expectCaptured(text, (ctx) => redactBodyIn(text, ctx, "application/json"));
      else expectCaptured(text, (ctx) => redactHeaderMap({ [name ?? "x"]: text }, ctx, vectors.structured.base)[name ?? "x"]!);
    }
  });

  it("reports every marker the emitter writes over the round 20-25 header and URL shapes", () => {
    for (const [name, header] of HEADER_SHAPES) expectCaptured(header, (ctx) => redactHeaderMap({ [name]: header }, ctx, BASE)[name]!, ["x-custom-credential"]);
    for (const url of URL_SHAPES) {
      expectCaptured(url, (ctx) => urlIn(url, ctx, undefined));
      for (const name of ["location", "content-location", "referer"]) expectCaptured(url, (ctx) => redactHeaderMap({ [name]: url }, ctx, BASE)[name]!);
      expectCaptured(url, (ctx) => urlIn(url, ctx, BASE));
    }
  });

  it("writes a marker over input only through mask()", () => {
    const code = readFileSync(new URL("../src/redact.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const uses = [...code.matchAll(/^.*\bREDACTED\b.*$/gm)].map((match) => match[0].trim());
    const allowed = [
      /^REDACTED,$/, // the import
      /^(export )?const (WITHHELD|TOO_DEEP|REPEATED|TOO_LARGE) = "\[REDACTED: [a-z ]+\]";$/, // the other markers' text
      /^export \{ DEFAULT_REDACT_HEADERS, REDACTED, isSensitiveKey \}/,
      /^const MARKERS = \[REDACTED, /,
      /^return REDACTED;$/, // mask() itself
      /[!=]== REDACTED\b/, // comparisons with a marker already in the input
      /REDACTED\.slice\(0, 9\)/,
      /^const ENCODED_REDACTED = encodeURIComponent\(REDACTED\);$/,
      /\.split\(ENCODED_REDACTED\)\.join\(REDACTED\)/, // a marker kept through percent-encoding
      /\\\[REDACTED\\\]/, // a regex reading the input's own marker
      /\}\$\{marked\[2\]\}\$\{REDACTED\}\$\{inner\.slice/, // the input's own host marker written back
    ];
    for (const use of uses) expect(allowed.some((pattern) => pattern.test(use)), use).toBe(true);
    expect(uses.filter((use) => use === "return REDACTED;")).toHaveLength(1);
  });
});

describe("droppedMembers", () => {
  it("classifies each enclosing key once and bounds wrapping by the text's length (a deterministic work count)", () => {
    // A long key around an array of duplicate-bearing objects: the characters the classifiers read and the keys the
    // wrapped members carry grow with the input, so scaling the key and the child count 4x scales the work about 4x.
    const work = (keyLength: number, children: number) => {
      const key = "K".repeat(keyLength);
      const text = `{"${key}":[${Array.from({ length: children }, () => '{"x":0,"x":1}').join(",")}]}`;
      let count = 0;
      const read = (name: string) => ((count += name.length + 1), false);
      const scan = droppedMembers(text, read, (name) => (read(name), undefined), read);
      const wrapped = JSON.stringify(scan.dropped).length;
      return { units: count + wrapped, size: text.length };
    };
    const small = work(2_000, 200);
    const large = work(8_000, 800);
    expect(large.size / small.size).toBeLessThan(4.1);
    expect(large.units / small.units).toBeLessThan(6);
    expect(large.units).toBeLessThan(6 * large.size);
  });
});

describe("derivePieces", () => {
  it("derives the span, its decode closure and its credential runs, minus the closed exclusions only", () => {
    const pieces = (span: string, key?: string) => [...derivePieces(span, key)];
    expect(pieces(`Custom [true,"${esc}"]`)).toContain(V);
    expect(pieces(encodeURIComponent(`["${V}"]`))).toContain(V);
    expect(pieces(`Bearer ${V}|${W}`)).toEqual(expect.arrayContaining([V, W]));
    // (a) a known scheme only as an Authorization value's first token; elsewhere it is a run.
    expect(pieces(`Bearer ${V}`, "authorization")).not.toContain("Bearer");
    expect(pieces(`Bearer ${V}`, "x-api-key")).toContain("Bearer");
    // (b) a name before =, (c) a scheme before :/ or :\, (d) an authority host and port, (e) a descriptive Digest value.
    const url = pieces(`https://${ui(V)}o.example.test:8443/cb?client_secret=${W}`);
    expect(url).toEqual(expect.arrayContaining([V, W]));
    for (const left of ["https", "o.example.test", "8443", "client_secret", "o.example.test:8443"]) expect(url, left).not.toContain(left);
    expect(pieces(`https:\\\\${ui(V)}o.example.test`)).not.toContain("https");
    expect(pieces(`Digest realm="api.example.test", response="${V}"`, "authorization")).not.toContain("api.example.test");
    expect(pieces(`Digest realm="${V}Q9", response="abc"`, "authorization")).toContain(`${V}Q9`);
    expect(pieces(`{{${V}}}`)).toContain(V);
    // A token used as a URL's user before :x is userinfo, not a host.
    const asUser = (user: string) => `${[user, "x-oauth-basic"].join(":")}@`;
    expect(pieces(`https://${asUser(V)}o.example.test/`)).toContain(V);
    // A malformed \\u escape leaves its form out and never throws.
    expect(() => pieces("\\u12 \\uZZZZ \\")).not.toThrow();
  });

  it("derives in linear time and registers only through the weak-name gate", () => {
    // A deterministic work count: the characters derivePieces hands to keep grow exactly with the input (measured
    // 8.00 at 8x for every unit; quadratic piece slicing gives 64). The wall-clock backstop takes the fastest of
    // seven samples at 8k and 64k units, since load only adds time; measured 5.0-9.2 under three parallel runs.
    const handed = (input: string) => {
      let count = 0;
      derivePieces(input, undefined, (piece) => {
        count += piece.length + 1;
        return true;
      });
      return count;
    };
    const fastest = (work: () => void) => {
      work();
      let best = Infinity;
      for (let sample = 0; sample < 7; sample += 1) {
        const started = performance.now();
        work();
        best = Math.min(best, performance.now() - started);
      }
      return Math.max(best, 0.05);
    };
    for (const unit of ['"x" ', "a=b&", "//h.example.test", "https:/u:p@", "\\u0041", "%41", "{a}", "[true,", "a/b=c "]) {
      expect(handed(unit.repeat(64_000)) / handed(unit.repeat(8_000)), unit).toBeLessThanOrEqual(8.01);
      const ratio = fastest(() => derivePieces(unit.repeat(64_000))) / fastest(() => derivePieces(unit.repeat(8_000)));
      expect(ratio, unit).toBeLessThan(16);
    }
    const weak = createCredentialRegistry();
    weak.collectResponse({ headers: { "x-auth-request-redirect": "https://a.example.test/cb?state=pending", "x-ratelimit-remaining-tokens": "149984" } });
    expect(weak.scrub("pending 149984")).toBe("pending 149984");
  }, 30_000);
});
