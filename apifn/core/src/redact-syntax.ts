/**
 * URL and credential-header syntax shared by the redaction passes: how the WHATWG parser reads a reference before
 * tokenizing it, the auth vocabulary of credential headers, and bounded traversal of JSON slots.
 */
import { ownSlots, sameWidth, slotValue, type Slot } from "./header-map.js";
import { NAME_KEYS, REDACTED, VALUE_KEYS, formDecode, isBaseBodyKey, isOpaqueValue, capturePolicy, credentialNameOf, isCount, isCredentialMember, isCredentialPair, isParamName, percentDecode, trimEnds } from "./redact-keys.js";

import type { Context, mask } from "./redact.js";

export const WITHHELD = "[REDACTED: withheld because it could not be sanitized]";
export const TOO_DEEP = "[REDACTED: nesting too deep]";
export const REPEATED = "[REDACTED: repeated reference]";
export const TOO_LARGE = "[REDACTED: too many values]";
/** Report markers: a value inside one is never registered, so scrubbing a sanitized text again changes nothing. */
export const MARKERS = [REDACTED, WITHHELD, TOO_DEEP, REPEATED, TOO_LARGE];

/** Headers whose value starts with an auth scheme (RFC 9110 credentials). */
export const AUTH_HEADERS = new Set(["authorization", "proxy-authorization"]);
/** An Authorization header's name; read in constant time, as a key a long member name's leaves all share is never one. */
const isAuthHeader = (key: string | undefined): boolean => key !== undefined && key.length <= 256 && AUTH_HEADERS.has(key.trim().toLowerCase());
/** Auth schemes (the IANA registry and common vendor ones) an Authorization header's first token is read as, not a credential. */
export const KNOWN_AUTH_SCHEMES = new Set(["basic", "bearer", "digest", "dpop", "gnap", "hoba", "mutual", "negotiate", "ntlm", "oauth", "privatetoken", "scram-sha-1", "scram-sha-256", "vapid", "concealed", "aws4-hmac-sha256", "ssws", "apikey", "token", "mac", "hawk"]);
/** Digest auth-params that describe the request rather than carry the credential (RFC 7616): never registered by name alone. */
export const DESCRIPTIVE_PARAMS = new Set(["realm", "uri", "algorithm", "qop", "nc", "charset", "userhash"]);
/** A descriptive Digest param's quoted value (realm="api.example.test"; an unclosed quote runs to the end), group 1. */
const DESCRIPTIVE_QUOTED = new RegExp(`(?:^|[\\s,])(?:${[...DESCRIPTIVE_PARAMS].join("|")})\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"?`, "gi");
/** The text before a descriptive Digest param's opening quote (realm= ), at its end. */
const DESCRIPTIVE_BEFORE = new RegExp(`(?:^|[\\s,])(?:${[...DESCRIPTIVE_PARAMS].join("|")})\\s*=\\s*$`, "i");

const utf8Bytes = new TextDecoder("utf-8");

/** The password of a Basic credential, decoded as UTF-8 (RFC 7617) and as atob's Latin-1 byte string when they differ. */
export function basicPasswords(token: string): string[] {
  const attempt = <T>(work: () => T, fallback: T): T => {
    try {
      return work();
    } catch {
      return fallback;
    }
  };
  const latin1 = attempt(() => atob(token), "");
  const utf8 = attempt(() => utf8Bytes.decode(Uint8Array.from(latin1, (char) => char.charCodeAt(0))), latin1);
  return [...new Set([utf8, latin1])].filter((decoded) => decoded.includes(":")).map((decoded) => decoded.slice(decoded.indexOf(":") + 1));
}

/** Splits a query, fragment or form body on & only, as URLSearchParams does: [decoded key (none without =), decoded value, value as written]. */
export function splitParams(raw: string): Array<[string | undefined, string, string]> {
  return raw.split("&").flatMap((part): Array<[string | undefined, string, string]> => {
    if (part === "") return [];
    const eq = part.indexOf("=");
    return eq < 0 ? [[undefined, formDecode(part), part]] : [[formDecode(part.slice(0, eq)), formDecode(part.slice(eq + 1)), part.slice(eq + 1)]];
  });
}

/**
 * A reference as the WHATWG parser reads it before tokenizing: every tab and newline removed and leading and trailing
 * C0 controls and spaces stripped (index scans, linear whatever the input). Every rooted and URL test reads this form.
 */
export function urlText(ref: string): string {
  const text = /[\t\n\r]/.test(ref) ? ref.replace(/[\t\n\r]/g, "") : ref;
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 32) start += 1;
  while (end > start && text.charCodeAt(end - 1) <= 32) end -= 1;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}
/** The first two characters the URL parser reads of text: tabs and newlines removed, and (leading) C0 controls and spaces before the first. */
export function urlLead(text: string, leading: boolean): string {
  let out = "";
  for (let k = 0; k < text.length && out.length < 2; k += 1) if (!("\t\n\r".includes(text[k]) || (leading && out === "" && text[k] <= " "))) out += text[k];
  return out;
}

/** The scheme of a reference (lowercased, with its colon), if it names one. */
export const schemeOf = (ref: string): string | undefined => /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(urlText(ref))?.[0].toLowerCase();

/** A scheme and its colon alone, as a path split at / leaves of a URL value (;access_token=https: then // and the rest of the URL). */
export const BARE_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:$/;
/** A scheme then only slashes, as decoded (https:, demo:%2F, https:%5C): no URL alone, but an authority with the segments after it. */
const LEAD = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*$/;

/** The schemes whose paths the WHATWG parser also splits on a backslash. */
export const SPECIAL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);

/**
 * Whether a reference is relative to a base of scheme baseScheme, from its own syntax as the WHATWG parser reads it
 * (after urlText): no scheme and no authority (two slashes, or for a special base any mix of / and \\), or the base's
 * own special scheme without one (https:/token=V under https). Never decided by the host it resolves to.
 */
export function isRelativeRef(ref: string, baseScheme: string | undefined): boolean {
  const text = urlText(ref);
  const scheme = schemeOf(text);
  const special = baseScheme !== undefined && SPECIAL_SCHEMES.has(baseScheme);
  const authority = special ? /^[\\/]{2}/ : /^\/\//;
  if (scheme === undefined) return !authority.test(text);
  return special && scheme === baseScheme && !authority.test(text.slice(scheme.length));
}

/** The index of the quote closing the JSON string that starts at i (each character read once), or -1. */
function jsonStringEnd(text: string, i: number): number {
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === '"') return j;
  }
  return -1;
}

/** Where the JSON scalar (string, number or literal) starting at i ends. */
function jsonScalarEnd(text: string, i: number): number {
  if (text[i] === '"') return jsonStringEnd(text, i) + 1;
  let j = i;
  while (j < text.length && /[\w.+-]/.test(text[j])) j += 1;
  return j;
}

/**
 * In valid JSON text, what JSON.parse drops (an earlier duplicate key in one object), as objects to walk: each dropped
 * member alone; and in an object with a dropped pair member (pair gives "name" or "value"), each value occurrence with
 * each name occurrence that names a credential ({"name":"access_token","value":V,"name":"x","value":"y"}). Also every
 * number under a credential-named key as [key, as written]. Each is wrapped in its enclosing keys (and arrays), so a
 * credential owner ({"password":{"a":V,"a":"x"}}) still covers it; one under a pair member's key (whose sibling name
 * is not known yet) or in the value slot of a two-element [credential name, value] array is walked so and sets incomplete. One pass, each string read once and each key classified once;
 * what it returns, wrapping keys included, is bounded by twice the text's length: past it (duplicates nested in dropped
 * values, deep wrapping) it stops with what it found and sets incomplete.
 */
export function droppedMembers(
  text: string,
  credential: (key: string) => boolean,
  pair: (key: string) => "name" | "value" | undefined,
  pairName: (name: string) => boolean = credential,
): { dropped: Array<Record<string, unknown>>; numbers: Array<[string, string]>; incomplete: boolean } {
  type Member = [string, number, number];
  // cost: the enclosing keys' length plus depth (what wrapping a member here adds); paired: under a pair member's key.
  // An array frame counts its elements (index) and keeps a string first element (first): [name, value] pair slots.
  // slot: the array whose value slot (index 1, after a credential name) holds this frame; slotDropped: a member was
  // dropped there, which makes the scan incomplete once the array proves a [name, value] pair (exactly two elements).
  // deferred: what was dropped under this object's pair value member (walked with its credential names once they are all
  // read) or in this array's value slot (with its name once the array proves a two-element pair); held: the stack index of
  // the nearest such holder's child, tracked per frame so a dropped member never rescans the stack.
  type Frame = { members?: Member[]; seen?: Set<string>; dropped: Member[]; key?: string; start: number; cost: number; paired: boolean; index?: number; first?: string; slot?: Frame; slotDropped?: boolean; deferred?: Array<[string, () => unknown, number]>; held?: number };
  const frames: Frame[] = [];
  const dropped: Array<Record<string, unknown>> = [];
  const numbers: Array<[string, string]> = [];
  let budget = 2 * text.length;
  let pending: string | undefined;
  const parse = ([, start, end]: Member): unknown => JSON.parse(text.slice(start, end));
  const member = (frame: Frame | undefined, key: string, start: number, end: number): void => {
    if (!frame?.members) return;
    if (frame.seen!.has(key)) frame.dropped.push([key, start, end]);
    frame.seen!.add(key);
    frame.members.push([key, start, end]);
  };
  // The dropped object rebuilt inside its enclosing containers down to frames[from] (the popped frame sits in frames[top]
  // under its key); a [name, value] array keeps its name before the value slot, as the walker reads the kept one.
  const enclosed = (frame: Frame, value: Record<string, unknown>, from = 0): Record<string, unknown> => {
    let inner: unknown = value;
    let child = frame;
    for (let k = frames.length - 1; k >= from; k -= 1) {
      inner = frames[k].members ? { [child.key!]: inner } : frames[k].index === 1 && frames[k].first !== undefined ? [frames[k].first, inner] : [inner];
      child = frames[k];
    }
    return inner as Record<string, unknown>;
  };
  // Members and wrapping have budgets of their own: past the wrapping budget a member is still walked, unwrapped
  // (its owner context lost, so incomplete), and only past the member budget does the scan stop.
  let wrapping = 2 * text.length;
  const emit = (frame: Frame, size: number, walk: () => Record<string, unknown>): boolean => {
    budget -= size;
    if (budget < 0) return false;
    // Under an object's pair value member ({"name":"access_token","value":{"k":V,"k":"x"}}) or an array's value slot: held
    // until that holder closes. The wrapping is charged before it is built; past its budget the member is held unwrapped.
    const owner = (frame.held ?? 0) - 1;
    if (owner >= 0) {
      const wrapped = (wrapping -= frame.cost) >= 0;
      incomplete ||= !wrapped;
      const inner = wrapped ? enclosed(frame, walk(), owner + 1) : walk();
      return (frames[owner].deferred ??= []).push([(owner + 1 < frames.length ? frames[owner + 1] : frame).key!, () => inner, size]) > 0;
    }
    wrapping -= frame.cost;
    if (wrapping >= 0) dropped.push(enclosed(frame, walk()));
    else {
      incomplete = true;
      dropped.push(walk());
    }
    return true;
  };
  let incomplete = false;
  const partial = () => ({ dropped, numbers, incomplete: true });
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "{" || c === "[") {
      const parent = frames[frames.length - 1];
      // Under a pair member's key, or in the value slot of an array whose first element names a credential (a
      // [name, value] pair whose name the wrapping cannot keep).
      // A name past the classifier's bound (a long configured name) is not ruled out: treated as a credential.
      const slot = parent !== undefined && !parent.members && parent.index === 1 && parent.first !== undefined && (parent.first.length > 256 || credential(parent.first) || pairName(parent.first)) ? parent : parent?.slot;
      const role = pending === undefined ? undefined : pair(pending);
      const paired = (parent?.paired ?? false) || role !== undefined;
      const holds = (role === "value" && parent?.members !== undefined) || (parent?.index === 1 && parent.first !== undefined);
      frames.push({ members: c === "{" ? [] : undefined, seen: c === "{" ? new Set() : undefined, dropped: [], key: pending, start: i, cost: (parent?.cost ?? 0) + (pending?.length ?? 0) + 1, paired, index: c === "[" ? 0 : undefined, slot, held: holds ? frames.length : parent?.held });
      pending = undefined;
    } else if (c === "}" || c === "]") {
      const frame = frames.pop()!;
      if (frame.key !== undefined) member(frames[frames.length - 1], frame.key, frame.start, i + 1);
      if (frame.slotDropped && frame.index === 1) incomplete = true;
      // Every distinct credential name a string name member holds (any may pass the gate).
      const pairDropped = frame.dropped.some(([key]) => pair(key));
      const names = frame.members && (frame.deferred || pairDropped) ? new Map(frame.members.filter(([key, start]) => pair(key) === "name" && text[start] === '"').map((item) => [parse(item), item[0]] as const).filter(([name]) => pairName(name as string))) : new Map();
      // An array's slot value is a [name, value] pair only in a two-element array, as the walker reads the kept one.
      const tuple = (value: unknown): Record<string, unknown> => (frame.index === 1 ? [frame.first, value] : [value]) as unknown as Record<string, unknown>;
      for (const [key, value, size] of frame.deferred ?? []) for (const [name, nameKey] of names.size > 0 && frame.members ? names : [[undefined, undefined]]) if (!emit(frame, size, () => (!frame.members ? tuple(value()) : nameKey === undefined ? { [key]: value() } : { [nameKey]: name, [key]: value() }))) return partial();
      if (frame.dropped.length === 0) continue;
      // Under a pair member's key the sibling name is not known yet: walked as wrapped, and incomplete (fail closed).
      incomplete ||= frame.paired;
      // Every candidate slot that encloses it (an inner three-element array does not hide an outer pair's slot).
      for (let outer = frame.slot; outer !== undefined && !outer.slotDropped; outer = outer.slot) outer.slotDropped = true;
      // A reader keeps the last member of a key; each earlier one is walked on its own (once).
      const last = new Map(frame.members!.map(([key], index) => [key, index]));
      const keys = new Set(frame.dropped.map(([key]) => key));
      for (const [index, item] of frame.members!.entries()) if (keys.has(item[0]) && last.get(item[0]) !== index && !emit(frame, item[2] - item[1], () => ({ [item[0]]: parse(item) }))) return partial();
      if (!pairDropped) continue;
      for (const item of frame.members!) if (pair(item[0]) === "value") for (const [name, key] of names) if (!emit(frame, item[2] - item[1], () => ({ [key]: name, [item[0]]: parse(item) }))) return partial();
    } else if (c === ",") {
      const top = frames[frames.length - 1];
      if (top?.index !== undefined) top.index += 1;
    } else if (c === '"') {
      const end = jsonStringEnd(text, i);
      let at = end + 1;
      while (/\s/.test(text[at] ?? "")) at += 1;
      if (text[at] !== ":") {
        const top = frames[frames.length - 1];
        if (top?.index === 0) top.first = JSON.parse(text.slice(i, end + 1)) as string;
        i = end;
        continue;
      }
      const key = JSON.parse(text.slice(i, end + 1)) as string;
      at += 1;
      while (/\s/.test(text[at] ?? "")) at += 1;
      if (text[at] === "{" || text[at] === "[") {
        pending = key;
        i = at - 1;
        continue;
      }
      const stop = jsonScalarEnd(text, at);
      member(frames[frames.length - 1], key, at, stop);
      if (text[at] !== '"' && /[\d-]/.test(text[at]) && credential(key)) numbers.push([key, text.slice(at, stop)]);
      i = stop - 1;
    }
  }
  return { dropped, numbers, incomplete };
}

/** Runs work, or returns fallback when it throws. */
export function safe<T, F>(work: () => T, fallback: F): T | F {
  try {
    return work();
  } catch {
    return fallback;
  }
}

/**
 * How a decoded parameter value is read: as a URL reference when it is rooted as one (a scheme with slashes, a
 * leading slash, ? or #, or a dot-relative ./ or ../ as free text reads one) or the WHATWG parser reads it as an absolute URL (a special scheme then userinfo without slashes, a leading space or tab,
 * which the parser strips); such an absolute URL with an = is read as a parameter list too ("both", the union of
 * the two readings). Otherwise it is a parameter list when it has an = (email=u@x&access_token=V is a list, whatever
 * @ ? # it holds), a relative reference when it has @ ? or # (userinfo before a host), else not nested.
 */
export function nestedKind(value: string): "url" | "params" | "both" | undefined {
  // An absolute URL (with a scheme the parser accepts) is a URL first; with an = its list reading is added.
  const text = urlText(value);
  // A special scheme alone (https:) never parses: not read, so a run of them costs no parser errors.
  if (schemeOf(text) && !(BARE_SCHEME.test(text) && SPECIAL_SCHEMES.has(text.toLowerCase())) && safe(() => new URL(value), undefined)) return value.includes("=") ? "both" : "url";
  // Leading C0 controls, spaces, tabs and newlines, which the parser removes, never hide a rooted reference (a space before // and userinfo).
  if (!LEAD.test(text) && /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]|^(?:\.\.?)?[\\/]|^[?#]/.test(text)) return "url";
  if (value.includes("=")) return "params";
  return /[@?#]/.test(value) ? "url" : undefined;
}

/**
 * An absolute or scheme-relative URL (an = in its userinfo too), read as the parser reads it (tabs and newlines
 * removed, C0 and spaces stripped): a scheme followed by a slash or two slashes is one even when it does not parse
 * (userinfo with '=' before a host like [bad), so it fails closed instead of being split at =.
 */
export function isRootedUrl(value: string): boolean {
  // A URL written with a path or authority after its scheme (https://h, file:/x), or a scheme-relative one (//h).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:[\\/]|^[\\/]{2}/.test(urlText(value))) return true;
  const kind = nestedKind(value);
  return (kind === "url" || kind === "both") && safe(() => new URL(value), undefined) !== undefined;
}

/**
 * A URL's query and fragment as serialized, an explicit empty ? or # included (url.search and url.hash are "" both
 * for none and for an empty one; the serialization ends with the delimiter only for an empty one).
 */
export function suffixOf(url: URL): string {
  const href = url.href;
  const hash = url.hash || (href.endsWith("#") ? "#" : "");
  const search = url.search || (href.slice(0, href.length - hash.length).endsWith("?") ? "?" : "");
  return search + hash;
}

/** Each listed media type, read by one forward RFC 9110 scan: type/subtype, then each "; name=" with a token (an unquoted value: a token, or token/token as a media type) or a quoted-string (quoted-pair escapes honoured, no control character but a tab, so a CR or the line break headerValue puts between fields ends it unterminated; spaces and tabs around its = tolerated), elements ending at a comma outside quotes (headerValue ends each field with ",\n"; a CR or LF anywhere else is malformed). All form is a form body, none is not, a mix is ambiguous (undefined), and so is a malformed list holding a quote (stray or unterminated) or mentioning the form type. A quoted value one of whose comma-separated pieces starts with a media type a coalesce could have hidden (any type in a form's value, the form type in another's; a URL or other slash text is not one) is ambiguous when that piece follows a comma and the value ends in "; name=" (where a coalesced field's own quote opened), otherwise "both": redactBodyIn merges, on the input, the form pass's ledger with the text pass's spans (an element's start tag intact; a union; the text pass's own edits taken in input coordinates, each masked whole (never its replacement text), and the values it masked or the registry knows matched as written), then scrubs every value the text pass masked wherever the result still holds it; the text pass's captures are recorded as the form pass's are, and one it cannot register withholds the body. Work is linear in the header's length. */
export function isFormBody(body: string, contentType: string | undefined): boolean | "both" | undefined {
  if (contentType === undefined) return /^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)*$/.test(body); const [s, n, form, types, quoted] = [contentType, contentType.length, "application/x-www-form-urlencoded", [] as string[], [] as string[]]; let [i, bad] = [0, false]; const run = (ok: (c: number) => boolean): string => { const from = i; while (i < n && ok(s.charCodeAt(i))) i += 1; return s.slice(from, i); }; const ows = (): string => run((c) => c === 32 || c === 9); const token = (c: number): boolean => c > 32 && c < 127 && !'"(),/:;<=>?@[\\]{}'.includes(String.fromCharCode(c)); const ctl = (k: number): boolean => ((c) => (c < 32 && c !== 9) || c === 127)(s.charCodeAt(k)); const quote = (text = ""): string | undefined => { for (i += 1; i < n && s[i] !== '"' && !ctl(i); i += 1) text += s[i] === "\\" && i + 1 < n && !ctl(i + 1) ? s[(i += 1)] : s[i]; return s[i] === '"' ? ((i += 1), text) : undefined; };
  for (ows(); i < n && !bad; ows()) { if (s[i] === ",") { i += s[i + 1] === "\n" ? 2 : 1; continue; } const type = run(token); const sub = s[i] === "/" ? ((i += 1), run(token)) : ""; types.push(`${type}/${sub}`.toLowerCase()); bad = !type || !sub; for (ows(); !bad && s[i] === ";"; ows()) { i += 1; ows(); if (i >= n || s[i] === ";" || s[i] === ",") continue; const value = run(token) && (ows(), s[i] === "=") ? ((i += 1), ows(), s[i] === '"' ? quote() : ((t: string) => (t && s[i] === "/" ? ((i += 1), ((u: string) => (u ? `${t}/${u}` : undefined))(run(token))) : t || undefined))(run(token))) : undefined; if (value === undefined) bad = true; else if (s[i - 1] === '"') quoted.push(value); } bad ||= i < n && s[i] !== ","; }
  const all = types.length > 0 && types.every((type) => type === form); const hides = (value: string, from: number): boolean => value.split(",").some((piece, k) => k >= from && ((type?: string) => type !== undefined && (all || type === form))(/^\s*([\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+)(?=\s|;|$)/.exec(piece)?.[1].toLowerCase()));
  return bad ? (s.includes('"') || s.toLowerCase().includes(form) ? undefined : false) : !all && types.includes(form) ? undefined : quoted.some((value) => hides(value, 1) && value.includes(";") && /^\s*[\w!#$%&'*+.^`|~-]+=$/.test(value.slice(value.lastIndexOf(";") + 1))) ? undefined : quoted.some((value) => hides(value, 0)) ? "both" : all;
}

// ---------------------------------------------------------------------------
// Capture: the pieces of a masked span the registry records
// ---------------------------------------------------------------------------

/** A credential character: letters, digits and - . _ ~ + / = (token68) and % (percent-encoding). */
const isRunCode = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46 || c === 95 || c === 126 || c === 43 || c === 47 || c === 61 || c === 37;
const isSchemeCode = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 45 || c === 46;
const isSlash = (char: string | undefined): boolean => char === "/" || char === "\\";
/** What ends a URL authority written in text: a path, query or fragment delimiter, whitespace, a quote or a list delimiter. */
const AUTHORITY_END = /[/\\?#\s"'<>,;(){}|^`]/;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };

/** Backslash escapes decoded once, as text (\uXXXX, \n, \", \\, \/; any other \X is X); undefined for a malformed \u. */
function unescapeOnce(text: string): string | undefined {
  if (!text.includes("\\")) return text;
  let malformed = false;
  const out = text.replace(/\\(u[0-9A-Fa-f]{4}|[\s\S])/g, (_match, escape: string) => {
    if (escape.length === 5) return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    if (escape === "u") malformed = true;
    return ESCAPES[escape] ?? escape;
  });
  return malformed ? undefined : out;
}

/**
 * The positions of text no run includes (one scan each): (a) a known auth scheme as the first token of an
 * Authorization or Proxy-Authorization value; (c) a scheme before :/ or :\; (d) a URL authority's host and port (after
 * its userinfo's @, or after // or a special scheme's slash when it has none); (e) a descriptive Digest param's quoted
 * value unless it looks generated.
 */
function excludedIn(text: string, key: string | undefined): Uint8Array {
  const excluded = new Uint8Array(text.length);
  const mark = (from: number, to: number): void => void excluded.fill(1, from, to);
  if (isAuthHeader(key)) {
    const scheme = /^\s*([A-Za-z][A-Za-z0-9-]{0,31})\s+\S/.exec(text);
    if (scheme && KNOWN_AUTH_SCHEMES.has(scheme[1].toLowerCase())) mark(scheme.index + scheme[0].indexOf(scheme[1]), scheme.index + scheme[0].indexOf(scheme[1]) + scheme[1].length);
  }
  // The quoted value with its quotes (the opening quote, or the content's last character before a closing one); a
  // generated-looking one is still a value (as any opaque auth-param is).
  for (const match of text.matchAll(DESCRIPTIVE_QUOTED)) if (!isOpaqueValue(match[1])) mark(match.index + match[0].length - match[1].length - 1, match.index + match[0].length);
  let i = 0;
  while (i < text.length - 1) {
    let authority = -1;
    if (text[i] === ":" && isSlash(text[i + 1])) {
      let start = i;
      while (start > 0 && i - start < 32 && isSchemeCode(text.charCodeAt(start - 1))) start -= 1;
      const scheme = text.slice(start, i);
      if (/^[A-Za-z]/.test(scheme)) {
        mark(start, i);
        let after = i + 1;
        while (isSlash(text[after])) after += 1;
        if (after - i > 2 || SPECIAL_SCHEMES.has(`${scheme.toLowerCase()}:`)) authority = after;
      }
    } else if (isSlash(text[i]) && isSlash(text[i + 1]) && (i === 0 || !isRunCode(text.charCodeAt(i - 1)))) {
      authority = i + 2;
      while (isSlash(text[authority])) authority += 1;
    }
    if (authority < 0) {
      i += 1;
      continue;
    }
    let end = authority;
    while (end < text.length && !AUTHORITY_END.test(text[end])) end += 1;
    let host = end;
    while (host > authority && text[host - 1] !== "@") host -= 1;
    mark(host > authority ? host : authority, end);
    i = Math.max(end, i + 1);
  }
  return excluded;
}

/**
 * Which derived pieces are kept. A value after name= in URL parameter or path syntax (the name follows ? & # ; or /)
 * is judged under that name (the weak-name gate: ?state=pending); an auth-param's (after whitespace, a comma, a quote
 * or the start: Bearer key=V) is not.
 */
export type KeepPiece = (piece: string, name?: string) => boolean;

/**
 * The runs of one form: every maximal run of credential characters outside the excluded positions. A run with
 * name=value syntax gives its value; each name (a piece directly followed by =, or by =" or =' that opens a quote)
 * is left out, its text before the name's last / kept.
 */
function runsOf(text: string, key: string | undefined, keep: KeepPiece, out: Set<string>): void {
  const excluded = excludedIn(text, key);
  let named: string | undefined;
  const add = (piece: string): void => {
    for (const item of new Set([piece, trimEnds(piece, "/")])) if (item !== "" && keep(item, named)) out.add(item);
  };
  let i = 0;
  while (i < text.length) {
    if (excluded[i] || !isRunCode(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < text.length && !excluded[end] && isRunCode(text.charCodeAt(end))) end += 1;
    const run = text.slice(i, end);
    let from = 0;
    for (let k = 1; k < run.length; k += 1) {
      const quoted = k === run.length - 1 && (text[end] === '"' || text[end] === "'") && text[i - 1] !== text[end];
      if (run[k] !== "=" || run[k - 1] === "=" || (k + 1 < run.length ? run[k + 1] === "=" : !quoted)) continue;
      const name = run.slice(from, k);
      const slash = name.lastIndexOf("/");
      named = undefined;
      add(name.slice(0, Math.max(0, slash)));
      named = slash >= 0 || from > 0 || "?&#;".includes(text[i - 1] ?? " ") ? name.slice(slash + 1) : undefined;
      from = k + 1;
    }
    add(run.slice(from));
    named = undefined;
    i = end;
  }
}

/**
 * Every piece the registry records for a span a reporting position masked, one closed derivation for every position:
 * the span, its decode closure (as written, percent-decoded once, backslash escapes decoded once, and both orders;
 * a malformed escape leaves its form out, nothing is parsed or thrown) and in each form its whitespace tokens (Bearer
 * abc,def extra gives abc,def; not an excluded auth scheme) and credential-character runs (runsOf), plus a Basic
 * credential's decoded password. Linear in the span's length.
 */
export function derivePieces(span: string, key?: string, keep: KeepPiece = () => true): Set<string> {
  const pieces = new Set<string>();
  const percent = percentDecode(span);
  const escaped = unescapeOnce(span);
  const forms = new Set([span, percent, escaped, unescapeOnce(percent), escaped === undefined ? undefined : percentDecode(escaped)].filter((form): form is string => form !== undefined));
  for (const form of forms) {
    if (keep(form)) pieces.add(form);
    const scheme = isAuthHeader(key) ? /^\s*(\S+)\s+\S/.exec(form)?.[1] : undefined;
    for (const token of form.split(/\s+/)) if (token !== "" && !(token === scheme && KNOWN_AUTH_SCHEMES.has(token.toLowerCase())) && keep(token)) pieces.add(token);
    runsOf(form, key, keep, pieces);
    // A quoted member's content, as written and with its escapes decoded, is a piece whole (proof="a!^&*b" holds
    // punctuation no run gives), except a descriptive Digest value that is not opaque (exclusion e).
    for (const [index, written] of quotedMembers(form)) {
      const decoded = written.replace(/\\([\s\S])/g, "$1");
      const descriptive = descriptiveAt(form, index) && !isOpaqueValue(decoded);
      for (const content of new Set([written, decoded])) if (content.trim().length >= 4 && !descriptive && keep(content)) pieces.add(content);
    }
    for (const basic of form.matchAll(/(?:^|[\s,"'])basic\s+([A-Za-z0-9+/=_-]{4,65536})/gi)) basicPasswords(basic[1]).forEach((password) => pieces.add(password));
  }
  return pieces;
}

/**
 * Each quoted member of a form as [opening quote, content as written]: a backslash inside quotes escapes the next
 * character (an auth-param quoted-string). One scan keeps a single active delimiter (the other kind is content:
 * note='has"quote' proof="v"), and each quote kind also pairs on its own (an unpaired apostrophe in prose cannot hide
 * a double-quoted value); the members of every scan are returned. Linear.
 */
function quotedMembers(form: string): Array<[number, string]> {
  const members: Array<[number, string]> = [];
  let active = "";
  let start = -1;
  for (let j = 0; j < form.length; j += 1) {
    if (form[j] === "\\" && active) j += 1;
    else if (!active && (form[j] === '"' || form[j] === "'")) [active, start] = [form[j], j];
    else if (form[j] === active) {
      members.push([start, form.slice(start + 1, j)]);
      active = "";
    }
  }
  for (const quote of ['"', "'"]) {
    let open = -1;
    for (let j = 0; j < form.length; j += 1) {
      if (form[j] === "\\" && open >= 0) j += 1;
      else if (form[j] === quote && open < 0) open = j;
      else if (form[j] === quote) {
        members.push([open, form.slice(open + 1, j)]);
        open = -1;
      }
    }
  }
  return members;
}

/** Whether the quote at index is a descriptive parameter's value (realm = "x"), across any whitespace around the =. */
function descriptiveAt(form: string, index: number): boolean {
  let k = index;
  while (k > 0 && /\s/.test(form[k - 1])) k -= 1;
  if (form[k - 1] !== "=") return false;
  k -= 1;
  while (k > 0 && /\s/.test(form[k - 1])) k -= 1;
  return DESCRIPTIVE_BEFORE.test(`${form.slice(Math.max(0, k - 24), k)}=`);
}

/**
 * The three-character pieces of a masked value, registered as whole words: the value, its whitespace tokens (an auth
 * scheme only in its scheme position: Bearer mac gives mac) and its quoted members' contents (not a descriptive one).
 */
export function shortPieces(value: string, key?: string): string[] {
  const tokens = value.split(/\s+/).filter((token) => token !== "");
  const scheme = isAuthHeader(key) && tokens.length > 1 && KNOWN_AUTH_SCHEMES.has(tokens[0].toLowerCase()) ? 1 : 0;
  const quoted = quotedMembers(value).filter(([index, content]) => isOpaqueValue(content) || !descriptiveAt(value, index));
  const contents = quoted.flatMap(([, content]) => [content, content.replace(/\\([\s\S])/g, "$1")]);
  return [value, ...tokens.slice(scheme), ...contents].filter((piece) => piece.length === 3);
}

/** Where the URL scheme and its colon text ends in starts (x;next=https:), read back from the end once (linear); -1 if none. */
export function schemeStart(text: string): number {
  if (!text.endsWith(":")) return -1;
  let k = text.length - 1;
  while (k > 0 && /[A-Za-z0-9+.-]/.test(text[k - 1])) k -= 1;
  while (k < text.length - 1 && !/[A-Za-z]/.test(text[k])) k += 1;
  return k < text.length - 1 ? k : -1;
}

/**
 * The numbers of a JSON text written in a spelling other than their decoded one (123456e1, 1.50, -0), as [written,
 * decoded], read outside strings in one linear scan; the registry records a written spelling of a value it knows.
 */
export function respelledNumbers(json: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let i = 0;
  while (i < json.length) {
    const c = json[i];
    if (c === '"') {
      i += 1;
      while (i < json.length && json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
      i += 1;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      number.lastIndex = i;
      const written = number.exec(json)?.[0];
      if (written === undefined) i += 1;
      else {
        const decoded = String(Number(written));
        if (decoded !== written) out.push([written, decoded]);
        i += written.length;
      }
    } else i += 1;
  }
  return out;
}

/** redact.ts's stand-in base (DUMMY_BASE), against which a scheme-relative reading is parsed. */
export const STAND_IN_HOST = "redaction.invalid";
export const STAND_IN_BASE = `https://${STAND_IN_HOST}/`;
/**
 * Every place a path is cut or read as a nested URL, in order, as [segment, key start, =, read with userinfo]: a credential-keyed segment (/x/token=V), or a keyed
 * head or matrix value that starts a URL spanning segments (/a;access_token=https: then // and a URL's userinfo, host and path).
 */
export function keyedCuts(segments: string[], names: ReadonlySet<string>): Array<[number, number, number, boolean]> {
  const out: Array<[number, number, number, boolean]> = [];
  let userinfo = false;
  const credential = (key: string): boolean => key !== "" && (isBaseBodyKey(key) || isParamName(key, names));
  // A value that is only a scheme (as the parser reads it: htt%09ps:), or one ending its segment that starts a scheme-relative
  // URL as the parser reads it with the segments after it (next=//h, next=/%2Fh, next=%5C/h), starts a URL spanning segments under any key.
  // A value then "/" and the next two segments as the parser starts them, the segments' part read once each (linear per value).
  const after = new Map<number, string>();
  const following = (i: number): string => after.get(i) ?? after.set(i, urlLead(percentDecode(segments.slice(i + 1, i + 3).join("/")), false)).get(i)!;
  const spans = (value: string, i: number, ends: boolean): boolean =>
    i + 1 < segments.length && (LEAD.test(urlText(percentDecode(value))) || (ends && /^[\\/]{2}/.test(`${urlLead(percentDecode(value), true)}/${following(i)}`.slice(0, 2))));
  // A value that is only a scheme (then any empty segments) or empty (then //), which the parser reads (a
  // scheme-relative one against a stand-in) as having userinfo, starts a URL spanning segments under any key: cut.
  const spansUserinfo = (value: string, i: number): boolean => {
    const scheme = urlText(percentDecode(value));
    if (scheme !== "" && !LEAD.test(scheme)) return false;
    let next = i + 1;
    while (next < segments.length && segments[next] === "") next += 1;
    // Read as written (a %2F in the password) and decoded (a %40 for its @): either with userinfo cuts, and so does
    // an authority with a decoded @ that does not parse as written (u%2FV%40o), failing closed.
    if (next >= segments.length || !percentDecode(segments[next]).includes("@")) return false;
    const joined = [value, ...segments.slice(i + 1, next + 1)].join("/");
    const urls = [joined, percentDecode(joined)].map((text) => safe(() => new URL(text, scheme === "" ? STAND_IN_BASE : undefined), undefined));
    return urls[0] === undefined || urls.some((url) => url !== undefined && (url.username !== "" || url.password !== ""));
  };
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const head = segment.split(";")[0];
    const eq = head.indexOf("=");
    if (eq >= 0 && head.slice(eq + 1) !== REDACTED && ((eq > 0 && credential(percentDecode(head.slice(0, eq)))) || (userinfo = spansUserinfo(head.slice(eq + 1), i)) || spans(head.slice(eq + 1), i, head === segment))) out.push([i, 0, eq, userinfo]);
    userinfo = false;
    // Every matrix value, not only the last, gets the userinfo, scheme and scheme-relative readings (;next=%2F;mode=1/u:V@h); the
    // userinfo one parses only an empty or scheme value, once per distinct one, and past 16 of them cuts (fail closed).
    const readings = new Map<string, boolean>();
    const parsed = (value: string): boolean => readings.get(value) ?? readings.set(value, readings.size >= 16 || spansUserinfo(value, i)).get(value)!;
    for (let start = segment.indexOf(";") + 1; start > 0; start = segment.indexOf(";", start) + 1) {
      const close = segment.indexOf(";", start);
      const last = start + segment.slice(start, close < 0 ? undefined : close).indexOf("=");
      const value = segment.slice(last + 1, close < 0 ? undefined : close);
      if (last < start) continue;
      const scheme = urlText(percentDecode(value));
      userinfo = (scheme === "" || LEAD.test(scheme)) && parsed(value);
      if (userinfo || spans(value, i, true)) out.push([i, start, last, userinfo]);
    }
  }
  return out;
}

/** A JSON number's spellings: as written, unsigned, and the integer it denotes (15.0 and 1.5e1 are 15), signed and not. */
export function numberForms(written: string): string[] {
  const [, sign, int, frac = "", exp = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(written)!;
  const [digits, shift] = [`${int}${frac}`, Number(exp) - frac.length];
  const integer = shift >= 0 ? (shift <= 400 ? `${digits}${"0".repeat(shift)}` : "") : /^0*$/.test(digits.slice(shift)) ? digits.slice(0, shift) : "";
  const canonical = integer.replace(/^0+(?=\d)/, "");
  return [written, written.slice(sign.length), ...(canonical ? [canonical, `${sign}${canonical}`] : [])];
}

/**
 * A header map's base, parsed once and reduced to its scheme with a constant stand-in host (STAND_IN_BASE when hostless
 * or unparseable; none without a base): what a reference resolves to depends only on the scheme (https:/token=V is a
 * path under an https base, a host on its own), and the work per field stays independent of the base's length.
 */
export function baseOf(base: string | undefined): string | undefined {
  if (base === undefined) return undefined;
  const url = safe(() => new URL(base), undefined);
  if (url?.host) return `${url.protocol}//${STAND_IN_HOST}/`;
  // A hostless, masked or unparseable base keeps its special scheme (http://[REDACTED]/x reads http:/token=V as http).
  const scheme = url?.protocol ?? schemeOf(base);
  return scheme !== undefined && SPECIAL_SCHEMES.has(scheme) ? `${scheme}//${STAND_IN_HOST}/` : STAND_IN_BASE;
}

/** What JSON.parse drops from body text; every name is classified with the walker's rule, whatever its length (the walker has no bound either). */
export const dropScan = (body: string, names: ReadonlySet<string>) =>
  droppedMembers(body, (key) => isParamName(key, names, true), (key) => (NAME_KEYS.has(key.toLowerCase()) ? "name" : VALUE_KEYS.has(key.toLowerCase()) ? "value" : undefined), (name) => isParamName(name, names));

/** Runs a read, or calls lost and gives undefined when it throws. */
export function readOr<T>(work: () => T, lost: () => void): T | undefined {
  try {
    return work();
  } catch {
    return void lost();
  }
}

/** @internal A redirect hop is a record; a string, a list, a number or nothing is not, whatever it holds. */
export const isRecord = (entry: unknown): entry is Record<string, unknown> => entry !== null && typeof entry === "object" && !Array.isArray(entry);

/** @internal Shared with report-redaction.ts. The URL a response came from: the request URL resolved through each redirect hop's Location. */
export function finalUrl(requestUrl: unknown, redirects: readonly unknown[]): string | undefined {
  let url = typeof requestUrl === "string" ? requestUrl : undefined;
  for (const record of redirects as Array<Record<string, unknown> | undefined>) {
    // A hop without its own URL leaves the base unknown until an absolute Location or a later hop's URL; each hop parses only its own input.
    const hop = typeof record?.url === "string" ? record.url : undefined;
    const next = typeof record?.location === "string" ? safe(() => new URL(record.location as string, hop).href, undefined) : undefined;
    url = next ?? hop;
  }
  return url;
}

/** @internal Shared with report-redaction.ts. Every field of that name, joined as one list (RFC 9110 5.3) with a line break (which no field value holds) ending each, so no repeated Content-Type is left unread and no quote spans two fields. */
export function headerValue(headers: Array<[string, string]>, name: string): string | undefined {
  const values = headers.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
  return values.length > 0 ? values.join(",\n") : undefined;
}

export function setMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** A container's own slots, snapshotted once at admission (ownSlots): every later read comes from it, never the prototype chain. */
export type Shape = Slot[] & { drift?: true; unreadable?: true; readEntries?: Array<[string | number, unknown]> };

/** Reserve the width on every visit. Output reuses the first snapshot (or rejection); a capture reads the container again under each owner. */
export function slotBudget(limit: number, lost: () => void, capturing = false): ((value: object) => Shape | undefined) & { recheck(drifted: (shape: Shape) => void): void } {
  const shapes = new Map<object, { slots: Shape; width: number } | undefined>();
  const admitted: Array<[object, { slots: Shape; width: number }]> = [];
  let used = 0;
  return Object.assign((value: object): Shape | undefined => {
    const saved = shapes.get(value);
    if (shapes.has(value) && (!saved || !capturing)) {
      if (!saved || used + saved.width > limit) return undefined;
      used += saved.width;
      return saved.slots;
    }
    const array = safe(() => Array.isArray(value), undefined);
    shapes.set(value, undefined);
    if (array === undefined) return undefined;
    const keys = safe(() => array ? (value as unknown[]).length : Reflect.ownKeys(value), undefined);
    const width = typeof keys === "number" ? keys : Array.isArray(keys) && !array ? keys.length : NaN;
    if (!(Number.isSafeInteger(width) && width >= 0 && used + width <= limit)) return undefined;
    used += width;
    let losses = 0;
    const slots: Shape = ownSlots(value, keys!, () => { losses += 1; lost(); });
    // An accessor marks capture incomplete even when it returns normally. Other snapshot losses mean an unreadable slot.
    for (const [, slot] of slots) if (slot && !("value" in slot)) losses -= 1;
    if (losses > 0) slots.unreadable = true;
    if (!sameWidth(value, slots, width)) slots.drift = true;
    shapes.set(value, { slots, width });
    admitted.push([value, { slots, width }]);
    return slots;
  }, { recheck(drifted: (shape: Shape) => void): void {
    for (const [value, { slots, width }] of admitted) if (!slots.drift && !sameWidth(value, slots, width)) drifted(slots);
  } });
}

/** Read each admitted getter once. Keep reading the remaining slots when one throws, including after an array hole. */
export function entriesOf(value: object, shape: Shape, failed: (error: unknown) => void): Array<[string | number, unknown]> {
  return shape.readEntries ??= shape.map(([key, slot]) => {
    try {
      return [key, slotValue(value, slot)];
    } catch (error) {
      shape.unreadable = true;
      failed(error);
      return [key, undefined];
    }
  });
}

/** A member's output name: a key the registry leaves as written keeps it; a masked key its masked text or, when a written key or an earlier name holds that, "<masked> (n)" scrubbed again, n from one rising count per walk (each tried once). */
export function memberName(key: string, scrub: (text: string) => string, keys: ReadonlySet<string>, used: { names: Set<string>; n: number }): string {
  let name = scrub(key);
  for (const masked = name; masked !== key && (keys.has(name) || used.names.has(name)); ) name = scrub(`${masked} (${(used.n += 1)})`);
  return name === key ? key : (used.names.add(name), name);
}

const MAX_JSON_DEPTH = 200;
/** Most objects and arrays walkJson copies; each object is visited once, so shared references and cycles stay linear. */
const MAX_JSON_NODES = 100_000;
/** Most slots one walkJson reads: a container's shape is read once and reserved before its admitted slots are read; one past the budget is withheld (capture incomplete). */
export const MAX_JSON_MEMBERS = 1_000_000;
/** A count's spellings the registry would match: as written, trimmed (" 123 "), and the integer it denotes. */
const countSpellings = (value: unknown): string[] => ((text) => [String(value), text, ...(/^\d+$/.test(text) ? numberForms(text) : [])])(String(value).trim());

/** Redact a snapshotted JSON graph with the caller’s text and credential rules. */
export function walkJsonSlots(
  root: unknown, ctx: Context, budget: ReturnType<typeof slotBudget>,
  maskValue: typeof mask, redactText: (text: string, ctx: Context) => string,
  recovery: { unreadable?: Set<object>; onLimit?: () => void },
): unknown {
  const leaf = (value: unknown, key?: string): unknown => {
    ctx.capture?.leaf?.(value);
    if (key !== undefined) ctx.capture?.found(key, [value], "nested");
    if (typeof value === "string") return redactText(value, ctx);
    if ((typeof value === "number" || typeof value === "bigint") && ctx.registry.has(value)) return maskValue(ctx, undefined, [value]);
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    return typeof value === "bigint" ? String(value) : value;
  };
  if (root === null || typeof root !== "object") return leaf(root);
  const used = { names: new Set<string>(), n: 1 };
  const limit = (): void => { recovery.onLimit?.(); ctx.capture?.unparsed(); };
  const admit = (value: object, shape = budget(value)): Shape | undefined => {
    if (shape === undefined) limit();
    else if (shape.drift) {
      if (!ctx.capture && shape.unreadable) recovery.unreadable?.add(value);
      // An unreadable shape was already withheld. Echo recovery uses only its admitted slots.
      if (!recovery.onLimit || !shape.unreadable) ctx.capture?.unparsed();
    }
    return shape;
  };
  const rootShape = admit(root);
  if (rootShape === undefined || (rootShape.drift && !ctx.capture)) return TOO_LARGE;
  let output: unknown = Array.isArray(root) ? [] : {};
  const replace = new Map<Shape, (marker: string) => void>([[rootShape, (marker) => { output = marker; }]]);
  let failure: { error: unknown } | undefined;
  /** The readings a getter threw in: what they read is used again under every later owner, so no getter runs after one that threw. */
  const failed = new Map<object, Shape>();
  const seen = new Set<object>([root]);
  // The owners each object was walked under (capture only), apart from seen, which de-duplicates the output: a weak owner
  // (an unconfigured code) never stops a later, stronger one (client_secret) from walking it. Bounded in total by the node cap.
  const ownedBy = new Map<object, Set<string>>();
  let ownedCount = 0;
  // Owners are told apart by the capture gate's policy (classified once per owner string), so each object is walked at most a few times.
  const policies = new Map<string, string>();
  const policy = (owner: string): string => policies.get(owner) ?? policies.set(owner, capturePolicy(owner, ctx.names)).get(owner)!;
  const owns = (value: object, owner: string): boolean => ownedBy.get(value)?.has(policy(owner)) ?? false;
  const own = (value: object, owner: string): void => void (ownedBy.set(value, (ownedBy.get(value) ?? new Set<string>()).add(policy(owner))), (ownedCount += 1));
  const pending: Array<{ source: object; target: unknown; depth: number; shape: Shape; key?: string }> = [{ source: root, target: output, depth: 1, shape: rootShape }];
  // Queues a capture-only read under owner when the node cap and slot budget admit it. Two keys masked alike are both kept (memberName).
  const walkAs = (value: object, owner: string, depth: number): void => {
    if (owns(value, owner)) return;
    const shape = ownedCount < MAX_JSON_NODES ? admit(value) : void limit();
    if (shape === undefined) return;
    own(value, owner);
    pending.push({ source: value, target: Array.isArray(value) ? [] : {}, depth, shape, key: owner });
  };
  while (pending.length > 0) {
    const [{ source, target, depth, shape, key: inherited }] = [pending.pop()!, (used.names = new Set<string>())];
    const isArray = Array.isArray(source);
    const aliases: string[] = [];
    const entries = entriesOf(source, failed.get(source) ?? shape, (error) => { failure ??= { error }; failed.set(source, shape); ctx.capture?.unparsed(); });
    const keys = new Set(isArray ? [] : shape.map(([key]) => key as string));
    if (!ctx.capture && shape.unreadable) {
      recovery.unreadable?.add(source);
      replace.get(shape)?.(WITHHELD);
    }
    const slots: unknown[] = isArray ? entries.map(([, value]) => value) : [];
    const named = isArray ? undefined : credentialNameOf(entries as Array<[string, unknown]>, ctx.names, aliases);
    const container = isArray ? isCredentialPair(slots, ctx.names) : named !== undefined;
    for (const [key, value] of entries) {
      let next: unknown;
      let emittedShape: Shape | undefined;
      const credential = isArray ? container && key === 1 : isCredentialMember(key as string, container, ctx.names);
      // The name a value is reported under: its member's own credential name, a name/value object's or pair's name, or an enclosing masked member's.
      const owner = credential ? (isArray ? (slots[0] as string) : isParamName(key as string, ctx.names, true) ? (key as string) : named) : inherited;
      const object = value !== null && typeof value === "object";
      // A masked container's owner covers every leaf whatever weaker name a descendant carries ({"access_token":{"code":V}}): reported under both.
      const outer = ctx.capture && credential && inherited !== undefined && policy(inherited) !== policy(owner!) ? inherited : undefined;
      if (outer !== undefined && !object) ctx.capture!.found(outer, [value], "nested");
      if (outer !== undefined && object && !owns(value, outer)) walkAs(value, outer, depth + 1);
      if (credential && (!object || !ctx.capture)) {
        // A configured name (X-Credential-Count) is a credential before the count rule, as collectable reads it.
        next = isCount(String(key), value) && policy(String(key)) !== "configured" && !countSpellings(value).some((form) => ctx.registry.has(form)) ? value : maskValue(ctx, owner, [value], "member");
        if (next !== value) ctx.memberCapture?.found(owner, [value], "member");
        // A pair is captured under each of its aliases ({"name":"state","param":"code"} in a code exchange), whatever their order.
        if (owner === named && !isArray && next !== value) for (const alias of aliases) if (alias !== owner) (ctx.capture ?? ctx.memberCapture)?.found(alias, [value], "member");
      } else if (object) {
        if (seen.has(value)) {
          next = REPEATED;
          // A shared object first reached outside a credential is walked again (once, under the same node cap) for capture under one.
          if (ctx.capture && owner !== undefined && !owns(value, owner)) walkAs(value, owner, depth + 1);
        } else {
          const deep = !credential && depth >= MAX_JSON_DEPTH;
          const read = (!credential && !deep) || ctx.capture;
          const shape = seen.size >= MAX_JSON_NODES ? void limit() : read ? admit(value) : [];
          next = shape === undefined || shape.drift ? TOO_LARGE : credential ? maskValue(ctx, undefined, []) : deep ? TOO_DEEP : Array.isArray(value) ? [] : {};
          if (read && shape !== undefined && (!shape.drift || ctx.capture)) {
            seen.add(value);
            if (!ctx.capture && next && typeof next === "object") emittedShape = shape;
            if (ctx.capture && owner !== undefined) own(value, owner);
            pending.push({ source: value, target: credential || deep || shape.drift ? (Array.isArray(value) ? [] : {}) : next, depth: depth + 1, shape, key: owner });
          }
        }
      } else {
        next = leaf(value, owner);
      }
      // Each alias of a pair owns an object or array value as the first does ({"name":"state","param":"code","value":{...}}).
      for (const alias of object && ctx.capture && owner === named && !isArray ? aliases : []) if (alias !== owner && !owns(value as object, alias)) walkAs(value as object, alias, depth + 1);
      if (isArray) {
        (target as unknown[])[key as number] = next;
        if (emittedShape) replace.set(emittedShape, (marker) => { (target as unknown[])[key as number] = marker; });
      } else if (next !== undefined) {
        const name = memberName(key as string, (text) => ctx.registry.scrub(text), keys, used);
        setMember(target as Record<string, unknown>, name, next);
        if (emittedShape) replace.set(emittedShape, (marker) => setMember(target as Record<string, unknown>, name, marker));
      }
    }
  }
  if (!recovery.onLimit) {
    budget.recheck((shape) => ctx.capture ? ctx.capture.unparsed() : replace.get(shape)?.(shape.unreadable ? WITHHELD : TOO_LARGE));
    if (failure && ctx.capture) throw failure.error;
  }
  if (rootShape.drift) return TOO_LARGE;
  return output;
}
