import { Buffer } from "node:buffer";
import { types } from "node:util";

function decodeEscapes(value: string): string {
  return value.replace(/(?:%[\da-f]{2})+/gi, (bytes) => Buffer.from(bytes.replaceAll("%", ""), "hex").toString());
}

function decodeJsonEscapes(value: string): string {
  return value.replace(/\\(?:u[\da-fA-F]{4}|["\\/bfnrt])/g, token => JSON.parse('"' + token + '"') as string);
}

export type SecretCheck = ((value: string, streaming?: boolean) => boolean) & {
  readonly pendingOutput?: (value: string) => number;
  readonly replaceOutput?: (value: string) => string;
};

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const maxEscapedSymbolLength = 12; // A Unicode scalar can take four UTF-8 bytes.

/** A byte-aligned secret can start partway through a base64 symbol. */
function embeddedBase64(bytes: Buffer, alignment: number) {
  const encoded = Buffer.concat([Buffer.alloc(alignment), bytes]).toString("base64");
  const start = alignment * 8;
  const end = start + bytes.length * 8;
  const leading = Math.floor(start / 6);
  const symbols = [];
  for (let i = leading; i * 6 < end; i++) {
    const high = Math.max(0, start - i * 6);
    const low = Math.max(0, (i + 1) * 6 - end);
    const mask = (63 >> high) & (63 << low);
    const expected = base64Alphabet.indexOf(encoded[i]) & mask;
    let candidates = "";
    for (let bits = 0; bits < 64; bits++) {
      if ((bits & mask) === expected) candidates += bits === 62 ? "+-" : bits === 63 ? "/_" : base64Alphabet[bits];
    }
    symbols.push(candidates);
  }
  return { symbols, leading };
}

function outputPrefixes(patterns: readonly { symbols: readonly string[]; leading: number }[]) {
  const literal = new Map<string, bigint>();
  const escaped = new Map<string, bigint>();
  const partial = new Map<string, bigint>();
  const spellings = new Map<string, string>();
  let state = 1n;
  let starts = 0n;
  let ends = 0n;
  const add = (map: Map<string, bigint>, spelling: string) => map.set(spelling, (map.get(spelling) ?? 0n) | state);

  for (const { symbols, leading } of patterns) {
    for (const [index, candidates] of [...Array<string>(leading).fill(base64Alphabet + "-_"), ...symbols].entries()) {
      if (index <= leading) starts |= state;
      for (const char of candidates) {
        add(literal, char);
        if (char === " ") add(literal, "+");
        let encoded = spellings.get(char);
        if (!encoded) {
          encoded = "%" + Buffer.from(char).toString("hex").match(/../g)!.join("%");
          spellings.set(char, encoded);
        }
        add(escaped, encoded);
        // Alignment symbols count only when followed by actual credential text.
        if (index >= leading) {
          for (let length = 1; length < encoded.length; length++) add(partial, encoded.slice(0, length));
        }
        const unicode = char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join("");
        const short = char === "/" ? "\\/" : JSON.stringify(char).slice(1, -1);
        for (const spelling of short.startsWith("\\") ? [unicode, short] : [unicode]) {
          add(escaped, spelling);
          if (index >= leading) {
            for (let length = 1; length < spelling.length; length++) add(partial, spelling.slice(0, length));
          }
        }
      }
      state <<= 1n;
      if (index >= leading) ends |= state;
    }
    state <<= 1n; // Separate adjacent patterns.
  }

  return (text: string) => {
    // Scan backward once. A bit says the text from this offset to the end
    // follows the pattern starting at that symbol. Only the next 12 offsets
    // can matter, including when a percent escape itself spans the boundary.
    const recent = Array<bigint>(maxEscapedSymbolLength + 1).fill(0n);
    const next = (offset: number) => recent[offset % recent.length] >> 1n;
    recent[text.length % recent.length] = ends;
    let hold = 0;
    for (let start = text.length - 1; start >= 0; start--) {
      const char = String.fromCodePoint(text.codePointAt(start)!);
      let matches = (literal.get(char) ?? 0n) & next(start + char.length);
      if (char === "%") {
        const remaining = text.length - start;
        if (remaining < maxEscapedSymbolLength) matches |= partial.get(text.slice(start).toLowerCase()) ?? 0n;
        for (let width = 3; width <= Math.min(remaining, maxEscapedSymbolLength); width += 3) {
          const token = escaped.get(text.slice(start, start + width).toLowerCase());
          if (token !== undefined) matches |= token & next(start + width);
        }
      } else if (char === "\\") {
        const normalize = (token: string) => token.replace(/(\\u)[\da-fA-F]{0,4}/g, part => part.toLowerCase());
        const remaining = text.length - start;
        if (remaining < maxEscapedSymbolLength) matches |= partial.get(normalize(text.slice(start))) ?? 0n;
        for (const width of [2, 6, 12]) {
          if (width > remaining) break;
          const token = escaped.get(normalize(text.slice(start, start + width)));
          if (token !== undefined) matches |= token & next(start + width);
        }
      }
      recent[start % recent.length] = matches;
      if (matches & starts) hold = text.length - start;
    }
    return hold;
  };
}

const jsonTokens = /\\(?:u[\da-fA-F]{4}|["\\/bfnrt])|[\s\S]/g;
const percentTokens = /%[0-7][\da-f]|[\s\S]/gi;
const decodePercentAscii = (token: string) => String.fromCharCode(parseInt(token.slice(1), 16));

/** Remove one layer of escapes and keep where each decoded character starts. */
function decodeLayer(text: string, tokens: RegExp, decode: (token: string) => string) {
  const offsets: number[] = [];
  const decoded = text.replace(tokens, (token: string, start: number) => {
    offsets.push(start);
    return token.length === 1 ? token : decode(token);
  });
  return { decoded, offsets };
}

/** Move a cut inside an escape of any covered layer back to its start, so the rest decodes like the whole text. */
function escapeStart(text: string, cut: number, { scanFromStart = false } = {}): number {
  if (cut === text.length || !/(?:%5c|\\)/i.test(text)) return cut;
  const nestedStarts = (layer: string) => {
    const outer = decodeLayer(layer, jsonTokens, decodeJsonEscapes);
    return decodeLayer(outer.decoded, jsonTokens, decodeJsonEscapes).offsets.map(offset => outer.offsets[offset]);
  };
  const percent = decodeLayer(text, percentTokens, decodePercentAscii);
  // A percent sign can belong to an escape or to the value itself, so the cut has to fit both readings.
  const readings = [nestedStarts(text), nestedStarts(percent.decoded).map(offset => percent.offsets[offset])];
  // The longest supported spelling of one character is two JSON escape layers and one percent layer.
  const earliest = Math.max(0, cut - 6 * 6 * 3);
  const positions = readings.map(starts => starts.length - 1);
  for (let before = -1; before !== cut;) {
    before = cut;
    for (const [reading, starts] of readings.entries()) {
      while (positions[reading] > 0 && starts[positions[reading]] > cut) positions[reading]--;
      cut = starts[positions[reading]];
      if (cut < earliest) {
        if (scanFromStart) return 0;
        throw new Error("RunFn output has no safe escape boundary.");
      }
    }
  }
  return cut;
}

/** Remove one layer of escapes and measure the pending text in the original spelling. */
function pendingLayer(
  text: string, incomplete: number, tokens: RegExp, decode: (token: string) => string, pending: (text: string) => number,
): number {
  const { decoded, offsets } = decodeLayer(text.slice(0, text.length - incomplete), tokens, decode);
  const hold = pending(decoded);
  return hold ? text.length - offsets[decoded.length - hold] : incomplete;
}

/** The prefixes know one layer of JSON escapes, so removing one here covers a JSON text inside a JSON text. */
function pendingNestedJson(text: string, prefixes: (text: string) => number): number {
  if (!text.includes("\\")) return 0;
  // An escape may be cut off at the end, also after the first half of a surrogate pair.
  const tail = /(?<!\\)(?:\\\\)*((?:\\u[dD][89abAB][\da-fA-F]{2})?(?:\\(?:u[\da-fA-F]{0,3})?)?)$/.exec(text)?.[1] ?? "";
  return pendingLayer(text, tail.length, jsonTokens, decodeJsonEscapes, prefixes);
}

function pendingEncodedJson(text: string, prefixes: (text: string) => number): number {
  const incomplete = text.match(/%[\da-f]?$/i)?.[0].length ?? 0;
  if (!incomplete && !/(?:%5c|\\)/i.test(text)) return 0;
  return pendingLayer(text, incomplete, percentTokens, decodePercentAscii,
    decoded => Math.max(prefixes(decoded), pendingNestedJson(decoded, prefixes)));
}

export function secretMatcher(secrets: readonly string[], logLines = false): SecretCheck {
  if (logLines) {
    secrets = secrets.flatMap(secret => {
      const lines = secret.split(/\r?\n/);
      return lines.length === 1 ? lines : [secret, ...lines.filter(line =>
        line.length >= 16 && !/^-----(?:BEGIN|END) [A-Z0-9 -]+-----$/.test(line))];
    });
  }
  if (secrets.length === 0) return () => false;
  const literals = new Set<string>();
  const forms = new Set<string>();
  const jsonEscapes = new Map<string, string[]>();
  let outputWindow = 0;
  let invalidUtf8 = false;
  for (const secret of secrets) {
    const bytes = Buffer.from(secret);
    const base64 = bytes.toString("base64");
    const base64url = bytes.toString("base64url");
    // Leave room for percent-escaped base64, including alignment bytes at either end.
    const json = JSON.stringify(secret).slice(1, -1);
    const ascii = json.replace(/[^\x00-\x7f]/g, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
    const printable = ascii.replaceAll("\x7f", "\\u007f");
    const unicodeQuotes = printable.replace(/\\(?:\\|")/g, token => token === '\\"' ? "\\u0022" : token);
    for (const spelling of new Set([ascii, printable, unicodeQuotes])) {
      if (!spelling.includes("\\u")) continue;
      const tokens = spelling.match(/\\(?:u[\da-f]{4}|.)|./gs)!;
      // Keep literal text case-sensitive and allow either hex case within Unicode escapes.
      jsonEscapes.set(spelling, tokens.flatMap(token => token.length === 6
        ? ["\\", "u", ...Array.from(token.slice(2), digit => /[a-f]/.test(digit) ? digit + digit.toUpperCase() : digit)]
        : Array.from(token)));
      outputWindow = Math.max(outputWindow, spelling.length * 3);
    }
    // Two JSON layers can spell one character with 6 * 6 characters, and percent escapes triple that.
    outputWindow = Math.max(outputWindow, base64.length * 3 + 12, secret.length * 108);
    literals.add(secret);
    // UTF-8 URL encoders replace lone surrogates, just as Buffer does.
    literals.add(bytes.toString("utf8"));
    invalidUtf8 ||= bytes.toString("utf8").includes("\uFFFD");
    forms.add(json);
    forms.add(base64);
    forms.add(base64.replace(/=+$/, ""));
    forms.add(base64url);
    forms.add(base64url.padEnd(base64.length, "="));
  }
  for (const literal of literals) forms.add(literal);
  let prefixes: ((text: string) => number) | undefined;
  let replaceable: RegExp | undefined;
  const check: SecretCheck = (value, streaming = false) => {
    const decoded = decodeEscapes(value);
    const formDecoded = decodeEscapes(value.replaceAll("+", " "));
    const json = new Set([value, decoded, formDecoded]);
    for (const form of forms) {
      if (value.includes(form) || decoded.includes(form) || formDecoded.includes(form)) return true;
    }
    for (const candidate of json) {
      const jsonDecoded = decodeJsonEscapes(candidate);
      // A JSON text inside a JSON text escapes the value twice. Deeper nesting is not covered.
      const nestedDecoded = decodeJsonEscapes(jsonDecoded);
      for (const literal of literals) if (jsonDecoded.includes(literal) || nestedDecoded.includes(literal)) return true;
    }
    if (jsonEscapes.size) {
      for (const candidate of json) {
        const normalized = candidate.replace(/\\(?:\\|u[\da-fA-F]{4})/g, escape => escape.toLowerCase());
        for (const form of jsonEscapes.keys()) if (normalized.includes(form)) return true;
      }
    }
    for (const candidate of new Set([decoded, formDecoded])) {
      // Encoding a whole field can change the base64 spelling at both ends of a key.
      for (const token of candidate.matchAll(/[a-z\d+/_-]{2,}={0,2}/gi)) {
        // The retained output can start in the middle of a base64 field.
        const alignments = streaming ? 4 : 1;
        for (let offset = 0; offset < alignments; offset++) {
          const plaintext = Buffer.from(token[0].slice(offset), "base64").toString("utf8");
          for (const literal of literals) {
            if (plaintext.includes(literal)) return true;
          }
        }
      }
    }
    return false;
  };
  return Object.assign(check, {
    replaceOutput(value: string) {
      replaceable ??= new RegExp([...new Set([...forms, ...[...literals].map(secret =>
        encodeURIComponent(Buffer.from(secret).toString()))])]
        .sort((left, right) => right.length - left.length)
        .map(form => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
      return value.replace(replaceable, "[redacted]");
    },
    pendingOutput(value: string) {
      const start = escapeStart(value, Math.max(0, value.length - outputWindow), { scanFromStart: !invalidUtf8 });
      // Invalid UTF-8 can decode to U+FFFD in more than one way.
      if (invalidUtf8) return value.length - start;
      const tail = value.slice(start);
      if (!prefixes) {
        const patterns = [...forms].map(form => ({ symbols: Array.from(form), leading: 0 }));
        for (const symbols of jsonEscapes.values()) patterns.push({ symbols, leading: 0 });
        for (const literal of literals) {
          const bytes = Buffer.from(literal);
          for (let alignment = 0; alignment < 3; alignment++) {
            patterns.push(embeddedBase64(bytes, alignment));
          }
        }
        prefixes = outputPrefixes(patterns);
      }
      const hold = Math.max(prefixes(tail), pendingNestedJson(tail, prefixes), pendingEncodedJson(tail, prefixes));
      return value.length - escapeStart(value, value.length - hold);
    },
  });
}

export function readAdapterSecrets(secrets: unknown): string[] | undefined {
  if (!Array.isArray(secrets) || types.isProxy(secrets)) return undefined;
  const values: string[] = [];
  for (let index = 0; index < secrets.length; index++) {
    const value = ownValue(secrets, index);
    if (typeof value !== "string" || !value) return undefined;
    values.push(value);
  }
  return values;
}

/** Read one data property without reading arbitrary getters on an adapter's response. */
export function ownValue(value: unknown, key: PropertyKey): unknown {
  if (typeof value !== "object" || value === null || types.isProxy(value)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || types.isProxy(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Copy checked string fields so an accessor or later mutation cannot change what is sent. */
export function checkedStringMap(
  input: unknown,
  containsSecret: (value: string) => boolean,
): Record<string, string> | undefined {
  if (!isPlainRecord(input)) return undefined;
  const entries: [string, string][] = [];
  for (const key of Reflect.ownKeys(input)) {
    const value = ownValue(input, key);
    if (typeof key !== "string" || typeof value !== "string" || containsSecret(key) || containsSecret(value)) {
      return undefined;
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}
