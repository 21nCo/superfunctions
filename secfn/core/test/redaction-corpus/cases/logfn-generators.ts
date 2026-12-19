/**
 * LogFn default-redaction generators, imported from `next` at 3258385847:
 * `logfn/typescript/src/core/default-redaction.test.ts` and
 * `logfn/python/tests/test_default_redaction.py` build the same inputs from the
 * same key table, separator list, spellings, forms and contexts (the Python suite
 * pins the same output digests), so one generator here covers both runtimes.
 *
 * Each family enumerates its whole cross product in a fixed order; the corpus
 * keeps a seeded sample of it, and a case ID names the item's index in the
 * product, so a sample is stable for a fixed seed.
 */
import { fake, type HiddenSpec, type SafeSpec } from "../schema.js";

/** `secretKeyTable` from `next:logfn/typescript/src/pipeline/default-redaction.ts`. */
export const KEY_TABLE: ReadonlyArray<readonly [words: string, extent: "token" | "line"]> = [
  ["api key", "token"], ["x api key", "token"], ["token", "token"], ["access token", "token"],
  ["refresh token", "token"], ["id token", "token"], ["session token", "token"], ["auth token", "token"],
  ["x auth token", "token"], ["password", "token"], ["passwd", "token"], ["pwd", "token"], ["secret", "token"],
  ["client secret", "token"], ["secret key", "token"], ["secret access key", "token"],
  ["aws secret access key", "token"], ["private key", "token"], ["credentials", "token"],
  ["user id", "token"], ["tenant id", "token"],
  ["authorization", "line"], ["proxy authorization", "line"], ["cookie", "line"], ["set cookie", "line"],
];

/** `separatorCodePoints`: "-", "_" and every code point JavaScript or Python `\s` matches. */
export const SEPARATOR_CODE_POINTS: readonly number[] = [
  0x2d, 0x5f, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];

/** One generated input in the vector shape both LogFn drivers build events from. */
export interface Generated {
  input: { msg: string; ctx?: Record<string, unknown> };
  hidden: HiddenSpec[];
  safe: SafeSpec[];
}

export interface Family {
  name: string;
  /** The `it` name in both suites the family comes from. */
  test: string;
  items: () => Generated[];
}

const HIDDEN = ["frag-one", "frag-two"];
const hex = (code: number, width: number) => code.toString(16).padStart(width, "0");
const capital = (word: string) => word[0]!.toUpperCase() + word.slice(1);
const present = (text: string, spans: string[]) => spans.filter((span) => text.includes(span));
const message = (text: string, safe: string[] = []): Generated => ({ input: { msg: text }, hidden: present(text, HIDDEN), safe });
const body = (text: string, safe: string[] = []): Generated => ({ input: { msg: "captured", ctx: { body: text } }, hidden: present(text, HIDDEN), safe });

/** Spellings of a key: camel, kebab, snake, spaced, upper and mixed separator runs before, inside and after it. */
export function spellings(words: string[]): string[] {
  const snake = words.join("_");
  return [words[0] + words.slice(1).map(capital).join(""), words.map(capital).join("-"), snake, words.join("-"),
    words.join(" "), snake.toUpperCase(), `_${snake}`, `${snake}_`,
    `${snake}_ _`, `${snake} -_ `, `_ -${snake}`, `${snake}\t_`, words.join(" _-")];
}

/** Forms a key's value takes: a token value (scalar, JSON container, bracketed) or a whole line. */
export function forms(key: string, extent: "token" | "line"): string[] {
  return extent === "line"
    ? [`${key}=a=frag-one; b=frag-two`, `${key}: Digest a="frag-one", b="frag-two"`, `${key}: a=frag-one; b=frag-two`,
      JSON.stringify({ [key]: 'Digest a="frag-one", b="frag-two"', safe: "kept" })]
    : [`${key}=frag-one`, `${key}: frag-one`, JSON.stringify({ [key]: "frag-one frag-two", safe: "kept" }),
      JSON.stringify({ [key]: ["frag-one", "frag-two"], safe: "kept" }),
      JSON.stringify({ [key]: { kty: "RSA", d: "frag-one", p: "frag-two" }, safe: "kept" }),
      JSON.stringify({ [key]: { inner: { note: "frag-one", list: [{ x: "frag-two" }] } }, safe: "kept" }),
      JSON.stringify({ [key]: ['frag-one"],}', "frag-two"], safe: "kept" }),
      `${key}=["frag-one", {"a": "frag-two"}] after`, `${key}: {frag-one, frag-two}, after`];
}

const keptSafe = (text: string) => (text.includes('"safe":"kept"') ? ['"safe":"kept"'] : text.includes(" after") ? [" after"] : []);

/** Every table key in every spelling and form, in a message and a body string, plus the structured field. */
const keyForm: Family = {
  name: "key-form",
  test: "masks every table key in every spelling, form and context through its whole value extent",
  items: () => KEY_TABLE.flatMap(([words, extent]) => spellings(words.split(" ")).flatMap((key) => [
    ...forms(key, extent).flatMap((form) => [message(`login ${form}\nsafe-tail`, ["safe-tail", ...keptSafe(form)]), body(form, keptSafe(form))]),
    { input: { msg: "structured", ctx: { [key]: "frag-one frag-two", safe: "kept" } }, hidden: HIDDEN, safe: [{ path: "ctx.safe" }] },
  ])),
};

const SHORT_ESCAPES: Record<number, string> = { 0x09: "\\t", 0x0a: "\\n", 0x0b: "\\v", 0x0c: "\\f", 0x0d: "\\r" };
/** A separator spelled literally or as a JSON, JavaScript or Python escape. */
export const separatorSpellings = (code: number): string[] => [String.fromCharCode(code), `\\u${hex(code, 4)}`, `\\u${hex(code, 4).toUpperCase()}`,
  ...(SHORT_ESCAPES[code] ? [SHORT_ESCAPES[code]!] : []), ...(code < 0x100 ? [`\\x${hex(code, 2)}`, `\\x${hex(code, 2).toUpperCase()}`] : [])];
const placed = (key: string, separator: string) => [separator + key, key[0] + separator + key.slice(1), key + separator];

/** Every table key with every separator before, inside and after it, literal or escaped (29,025 texts in both suites). */
const separatorEscape: Family = {
  name: "separator-escape",
  test: "masks every table key with any separator spelled literally or escaped, as structural masking does",
  items: () => KEY_TABLE.flatMap(([words]) => {
    const key = words.replace(/ /g, "_");
    return SEPARATOR_CODE_POINTS.flatMap((code) => separatorSpellings(code).flatMap((separator) => placed(key, separator).flatMap((spelled) => [
      message(`login {"${spelled}":"frag-one","safe":"kept"}`, ['"safe":"kept"']),
      message(`login {'${spelled}': 'frag-one', 'safe': 'kept'}`, ["'safe': 'kept'"]),
      message(`login ${spelled}=frag-one`, ["login"]),
    ])));
  }),
};

/**
 * Letters and digits from fixed BMP ranges that every Unicode version since 1.1 assigns the same way, so the
 * family does not depend on the runtime's Unicode tables: ASCII, Latin-1, Greek, Cyrillic, CJK and Hangul.
 */
const STABLE_LETTER_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x30, 0x39], [0x41, 0x5a], [0x61, 0x7a], [0xc0, 0xd6], [0xd8, 0xf6], [0xf8, 0xff],
  [0x391, 0x3a1], [0x3a3, 0x3a9], [0x3b1, 0x3c9], [0x410, 0x44f], [0x4e00, 0x9fa5], [0xac00, 0xd7a3],
];

/**
 * Separator agreement over the BMP: a separator inside "password" still names the key; a letter or digit
 * there makes a different, public key.
 */
const bmpSeparator: Family = {
  name: "bmp-separator",
  test: "matches the separator class to the one separator list over every BMP code point",
  items: () => {
    const codes = [...SEPARATOR_CODE_POINTS];
    for (const [first, last] of STABLE_LETTER_RANGES) for (let code = first; code <= last; code++) codes.push(code);
    return codes.map((code) => {
      const separator = SEPARATOR_CODE_POINTS.includes(code);
      const text = `login pass${String.fromCharCode(code)}word=${separator ? "frag-one" : "frag-kept"}\nsafe-tail`;
      return separator ? message(text, ["safe-tail"]) : { input: { msg: text }, hidden: [], safe: ["frag-kept", "safe-tail"] };
    });
  },
};

const INNER_VALUES = (extent: "token" | "line"): unknown[] => extent === "token"
  ? ["frag-one frag-two", 'frag-one"frag-two', ["frag-one", "frag-two"], { kty: "RSA", d: "frag-one", p: ["frag-two"] }, { user: "u1", pass: fake("frag-one", '"],}') }]
  : ["frag-one frag-two", 'frag-one"frag-two', "Bearer frag-one.frag-two", "a=frag-one; b=frag-two"];

/** JSON inside JSON strings, one to three layers deep, in a message and a body string. */
const nestedJson: Family = {
  name: "nested-json",
  test: "masks JSON inside JSON strings in messages, context strings and body previews",
  items: () => KEY_TABLE.flatMap(([words, extent]) => {
    const key = words.replace(/ /g, "_");
    return INNER_VALUES(extent).flatMap((value) => [1, 2, 3].flatMap((depth) => {
      let text = JSON.stringify({ [key]: value, safe: "kept" });
      for (let layer = 1; layer < depth; layer++) text = JSON.stringify({ payload: text, safe: "kept" });
      // The outermost object is the only one whose quotes are not escaped.
      const safe = [',"safe":"kept"}'];
      return [message(`login ${text}`, safe), body(text, safe)];
    }));
  }),
};

/** Escape letters one decoded layer hides: an escaped key letter, a case-folded letter. */
const escapeLayer: Family = {
  name: "escape-layer",
  test: "decodes one escape layer: escaped key letters and JSON inside JSON strings are masked",
  items: () => KEY_TABLE.flatMap(([words]) => {
    const key = words.replace(/ /g, "_");
    const items: Generated[] = [];
    [...key].forEach((letter, index) => {
      if (letter === "_") return;
      const code = letter.charCodeAt(0);
      for (const spelled of [`\\u${hex(code, 4)}`, `\\u${hex(code, 4).toUpperCase()}`, `\\x${hex(code, 2)}`, `\\x${hex(code, 2).toUpperCase()}`]) {
        const escaped = key.slice(0, index) + spelled + key.slice(index + 1);
        items.push(message(`login {"${escaped}":"frag-one","safe":"kept"}`, ['"safe":"kept"']),
          message(`login {'${escaped}': 'frag-one', 'safe': 'kept'}`, ["'safe': 'kept'"]), message(`login ${escaped}=frag-one`, ["login"]));
      }
    });
    for (const [letter, folded] of [["k", "K"], ["s", "ſ"]] as const) {
      [...key].forEach((char, index) => {
        if (char !== letter) return;
        for (const spelled of [folded, `\\u${hex(folded.charCodeAt(0), 4)}`, `\\u${hex(folded.charCodeAt(0), 4).toUpperCase()}`]) {
          items.push(message(`login {"${key.slice(0, index)}${spelled}${key.slice(index + 1)}": "frag-one frag-two", "safe": "kept"}`, ['"safe": "kept"']));
        }
      });
    }
    return items;
  }),
};

const SEPARATOR_RUNS = [" ", "_", "-", "\t", "_ "];
const KEY_PREFIXES = ["", '"', "'", "_", "/"];
/** A separator run longer than 64 KiB after every table key (no value), and a 64-unit run before a value. */
const longSeparator: Family = {
  name: "long-separator",
  test: "redacts a >64 KiB separator run after every table key in linear time",
  items: () => KEY_TABLE.flatMap(([words]) => {
    const key = words.replace(/\s/g, "");
    return SEPARATOR_RUNS.flatMap((run) => KEY_PREFIXES.flatMap((prefix) => [
      { input: { msg: `${prefix}${key}${run.repeat(65536)}x safe-tail` }, hidden: [], safe: ["x safe-tail"] },
      message(`${prefix}${key}${run.repeat(64)}=frag-one safe-tail`, ["safe-tail"]),
    ]));
  }),
};

/** Keys that prefix a longer table key ("secret", "secret key"): both mask, and a longer public word does not. */
const sharedPrefix: Family = {
  name: "shared-prefix",
  test: "generates linear patterns for any table where one key prefixes another",
  items: () => {
    const keys = KEY_TABLE.map(([words]) => words.replace(/ /g, "_"));
    const items: Generated[] = [];
    for (const short of keys) for (const long of keys) {
      if (short === long || !long.replace(/_/g, "").startsWith(short.replace(/_/g, ""))) continue;
      items.push({ input: { msg: `login ${long}=frag-one ${short}=frag-two ${short}ary=frag-kept` }, hidden: HIDDEN, safe: ["frag-kept"] });
    }
    return items;
  },
};

/** `adversarialRuns`: prefix + unit * count + suffix, shared by both suites; each is followed by an email to mask. */
const ADVERSARIAL_RUNS: Array<[prefix: string, unit: string, count: number, suffix: string]> = [
  ["", "a.", 32768, ""], ["", "-a", 32768, ""], ["", " ", 65536, ""], ["", "_", 65536, ""], ["", '"password ', 6553, ""],
  ["", '" ', 32768, ""], ["", "p ", 32768, ""], ["", "proxy ", 10922, ""], ["", "set-", 16384, ""], ["", '"cookie_ ', 7281, ""], ["", "secret ", 9362, ""],
  ['{"password":[', "[", 32768, ""], ['{"password":["', '\\"', 32768, '"]}x'], ['{"password":{"a":"', "\\\\", 32768, ""],
  ["password", "_ ", 32768, "x"], ["", "_ ", 32768, "x"], ["", "x _ -password=[1] ", 4000, ""], ["", "token={", 10922, ""],
  ['{"password', "\\t", 32768, "x"],
  ['{"password', "\\u00a0", 10923, "x"], ["password", "\\u00A0", 10923, "x"], ["", "\\t", 32768, "x"],
  ['"secret', "\\f", 32768, "x"], ["token", "\\x0b", 16384, "x"], ["", "\\", 65536, "t"], ["", "", 65536, "x"],
  ['{\\"payload\\":\\"', '\\"password\\":\\"', 6553, "x"], ["", "\\u0070\\u0061ss", 5957, ""],
  ['\\"pass\\u0077ord\\"', "\\u00a0", 10923, "x"], ['{\\"password\\":[', '\\"', 32768, ""], ["", '\\"', 32768, "x"],
];
const noAtSign: Family = {
  name: "no-at-sign",
  test: "redacts adversarial runs without an @ in linear time while still masking emails",
  items: () => ADVERSARIAL_RUNS.map(([prefix, unit, count, suffix]) => ({
    input: { msg: `${prefix}${unit.repeat(count)}${suffix}\nmail x.y+tag@example.co.uk now` },
    hidden: ["x.y+tag@example.co.uk"], safe: [],
  })),
};

/**
 * A body preview cut at 200 characters with a secret crossing the bound: the preview a cut-then-mask
 * redactor sees holds the head of the secret's value, which must not survive. The key or scheme word stays
 * visible; heads with a part under three characters are left out.
 */
function previewBoundary(kind: string, lead: string, value: string): Family {
  return {
    name: `preview-${kind}`,
    test: "masks body text before cutting its preview, so no secret crossing the bound leaves a fragment",
    items: () => {
      const items: Generated[] = [];
      for (let offset = 170; offset <= 199; offset++) {
        const preview = `${"x".repeat(offset)} ${lead}${value}${" ".repeat(200)}`.slice(0, 200);
        const head = preview.slice(offset + 1 + lead.length).trimEnd();
        const parts = head.split(/[\s,;&#"'=:/@?]+/).filter(Boolean);
        if (head.length < 3 || parts.some((part) => part.length < 3)) continue;
        // The head's first three characters are a span too, so a mask that keeps a short prefix still misses.
        items.push({ input: { msg: "truncated", ctx: { body: { _truncated: true, _preview: preview } } },
          hidden: head.length > 3 ? [head, head.slice(0, 3)] : [head], safe: [{ path: "ctx.body._truncated" }] });
      }
      return items;
    },
  };
}

export const FAMILIES: readonly Family[] = [keyForm, separatorEscape, bmpSeparator, nestedJson, escapeLayer, longSeparator, sharedPrefix, noAtSign,
  previewBoundary("email", "", "alice@example.com"), previewBoundary("bearer", "Bearer ", "ab12".repeat(10)), previewBoundary("password", "password=", "pw-private-value")];

/** mulberry32: a small deterministic generator, so a seed always yields the same sample. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` distinct indices of `size`, ascending, chosen by a partial Fisher-Yates shuffle from `seed`. */
export function sampleIndices(size: number, count: number, seed: number): number[] {
  const random = seeded(seed);
  const swapped = new Map<number, number>();
  const chosen: number[] = [];
  for (let step = 0; step < Math.min(count, size); step++) {
    const pick = step + Math.floor(random() * (size - step));
    chosen.push(swapped.get(pick) ?? pick);
    swapped.set(pick, swapped.get(step) ?? step);
  }
  return chosen.sort((left, right) => left - right);
}
