/**
 * The per-operation redaction context. A caller creates one for one report, log event or snapshot, adds the secrets
 * and field rules it knows, and cleans text through it: each clean identifies what to hide (credential-named values,
 * provider tokens, private keys, known values) and records the values it learned, so a later echo in the same
 * operation is hidden too; rendering then replaces only those parts. The context keeps everything it holds out of
 * its diagnostics (errors, `toString`, `inspect`, JSON), shares nothing with another context, and is discarded after
 * the operation.
 */

import { basicFindings, basicPasswords, credentialHeaderFindings, decodedParts, isBearerToken } from "./http/authorization.js";
import { cookieFindings } from "./http/cookies.js";
import { decodedCaptures, encodedViews, fromView, userinfoFindings } from "./http/encoded.js";
import { formFindings, formType, formValues, jsonMultipartFindings, multipartFindings, renderMultipartJson } from "./http/forms.js";
import { headerLineFindings, readHeaderMap, RedactionSourceError } from "./http/headers.js";
import { decodedValue, decodedView, toInput, type View } from "./rules/escapes.js";
import { fieldRules, keyFindings, keyKind, LITERALS, valueStart, wordJudge, type FieldRules, type Finding } from "./rules/keys.js";
import { privateKeyFindings } from "./rules/private-keys.js";
import { tokenFindings } from "./rules/tokens.js";
import { MAX_VALUE_LENGTH, registrable, registrableIn, Registry, spellingsOf, unescapedForms } from "./registry.js";
import { render, type Span } from "./render.js";
import { Work } from "./work.js";

export const DEFAULT_MARKER = "[REDACTED]";
/** Work allowed per operation: a fixed allowance plus this much per input character; past it the text fails closed. */
const WORK_PER_CHAR = 256;
const WORK_ALLOWANCE = 1_000_000;
/** Most entries read from one option list, so a hostile iterable cannot run forever. */
const MAX_OPTION_ENTRIES = 100_000;

export interface RedactionContextOptions {
  /**
   * Secret values the caller already knows (1 to 65,536 characters each): hidden wherever they appear, even inside a
   * word, in any spelling the registry records.
   */
  knownSecrets?: Iterable<string>;
  /** Exact field names whose values are credentials. */
  secretFields?: Iterable<string>;
  /** Exact field names that are never credentials by name; their values are still checked. */
  publicFields?: Iterable<string>;
  /** Text written in place of each hidden line (default `[REDACTED]`). */
  marker?: string;
  /**
   * Most scanner steps one `clean` may take (default 1,000,000 plus 256 per input character, far above the linear
   * work the rules need). Text the engine cannot finish within it is hidden whole.
   */
  maxWork?: number;
}

export interface RedactionContext {
  /** Hides every secret the context finds or knows in text. */
  clean(text: string): string;
  /**
   * Redacts secrets in a header map (a plain record, `Headers`, a Map or a list of pairs).
   * Repeated fields are joined as an HTTP client joins them. A map that cannot be read completely throws
   * `RedactionSourceError`, and every later text is then hidden whole, since its credentials are unknown.
   */
  cleanHeaders(headers: unknown): Record<string, string>;
  /**
   * Hides every secret in an `application/x-www-form-urlencoded` body, field by field. Pass the body's Content-Type when
   * it is known: another type is cleaned as text, and one that may or may not mean a form hides the body whole.
   */
  cleanForm(body: string, contentType?: string): string;
  /** Adds a secret value the caller learned during the operation (1 to 65,536 characters; an empty one is ignored). */
  addSecret(value: string): void;
  /** The work the last `clean` did, in scanner steps (for checking it stays linear in the input). */
  readonly lastWork: number;
  /** Forgets every value; the context cannot be used afterwards. */
  discard(): void;
}

interface State {
  registry: Registry;
  fields: FieldRules;
  marker: string;
  /** Whether the caller chose the marker (checked against the secrets it adds). */
  customMarker: boolean;
  maxWork: number | undefined;
  lastWork: number;
  /** A clean could not finish identifying: a value it would have learned may be missing, so every later clean fails closed. */
  incomplete: boolean;
  jsonMultipartLearned?: boolean;
  discarded: boolean;
}

// Captured values live here, keyed by the context, never on it: nothing reachable from the context object holds them.
const states = new WeakMap<object, State>();

function stateOf(context: object): State {
  const state = states.get(context);
  if (!state || state.discarded) throw new Error("redaction context was discarded");
  return state;
}

/** Reads an option list without letting a hostile iterable's errors (which may hold its values) through. */
function readStrings(values: Iterable<string> | undefined, option: string): string[] {
  if (values === undefined || values === null) return [];
  const out: string[] = [];
  try {
    for (const value of values) {
      if (out.length >= MAX_OPTION_ENTRIES) throw new RangeError();
      if (typeof value !== "string") throw new TypeError();
      out.push(value);
    }
  } catch {
    throw new TypeError(`redaction option ${option} must be a list of at most ${MAX_OPTION_ENTRIES} strings`);
  }
  return out;
}

/** Reads one option property; a throwing getter or proxy trap (whose error may hold a value) becomes a fixed error. */
function readOption(options: RedactionContextOptions, name: keyof RedactionContextOptions): unknown {
  try {
    return options[name];
  } catch {
    throw new TypeError(`redaction option ${name} could not be read`);
  }
}

/**
 * Records a caller's secret: an exact value of 1 to 65,536 characters (an empty one is ignored). A custom marker
 * holding the secret in any spelling would write it back into every hidden part, so that is refused; the default
 * marker is fixed text and never one.
 */
function addKnown(registry: Registry, value: string, marker: string | undefined): void {
  if (value.length > MAX_VALUE_LENGTH) throw new RangeError(`redaction secrets must be at most ${MAX_VALUE_LENGTH} characters`);
  if (value !== "" && marker !== undefined && spellingsOf(value).some((form) => marker.includes(form))) {
    throw new TypeError("redaction marker must not contain a known secret");
  }
  try {
    registry.add(value, new Work(Number.MAX_SAFE_INTEGER), true);
  } catch {
    throw new RangeError("redaction secrets exceed what one context can hold");
  }
}

function checkMarker(marker: unknown): string {
  if (typeof marker !== "string" || marker === "" || marker.length > 64 || /[\r\n]/.test(marker)) {
    throw new TypeError("redaction marker must be a non-empty string of at most 64 characters on one line");
  }
  // A marker the rules would read as a credential name (`SECRET`) or a token would change what a second pass hides.
  const fields = fieldRules([], []);
  const work = new Work(Number.MAX_SAFE_INTEGER);
  if (keyKind(marker, fields) !== "none" || identify(marker, fields, work, marker).hidden.length > 0) {
    throw new TypeError("redaction marker must not read as a credential");
  }
  return marker;
}

// Check for HTTP syntax before running the HTTP rules.
const ENCODED_BASIC_SPACE = /(?:\b|%(?:25){0,2}[0-9a-f]{2})basic[ \t\0]*%(?:25){0,2}(?:09|0a|0d|20)/i;
const HTTP_HINT = new RegExp(`${ENCODED_BASIC_SPACE.source}|${/basic[ \t\r\n\0]|["'`][A-Za-z0-9+/\\]{12}|[A-Za-z0-9]-[A-Za-z0-9]+:|form-data/.source}`, "i");

/** Basic credentials (escaped ones too), credential header lines and multipart form parts written in text. */
function httpFindings(view: View, fields: FieldRules, marker: string, work: Work): Finding[] {
  const text = view.source;
  work.step(text.length);
  if (!HTTP_HINT.test(text) && !(view.origin && HTTP_HINT.test(view.text))) return [];
  const basic = basicFindings(view, work);
  work.step(view.text.length);
  if (ENCODED_BASIC_SPACE.test(view.text)) {
    // A token can be complete at an intermediate layer. Map each decoded finding to the original text.
    const { views } = encodedViews(view.text, 0, view.text.length, false, work);
    for (const decoded of views.slice(1)) {
      for (const finding of fromView(view, basicFindings(decoded, work))) basic.push(finding);
    }
  }
  return registrable([...basic, ...headerLineFindings(text, fields, marker, work), ...multipartFindings(text, fields, work)]);
}

/**
 * What one text holds: `hidden`, every part to hide in place; `learned`, the values remembered for later echoes on top
 * of those `hidden` captures, read with boundaries so each credential glued into one unquoted run is remembered on its
 * own (`token=…&password=…`). Learned values are hidden in place too, through the registry, so they only add to what
 * is hidden.
 */
function identify(text: string, fields: FieldRules, work: Work, marker: string, learn = false): { hidden: Finding[]; learned: Finding[] } {
  const view = decodedView(text, work);
  const found = [...keyFindings(view, fields, work, "hide", marker), ...tokenFindings(text, work), ...privateKeyFindings(text, work),
    ...httpFindings(view, fields, marker, work)];
  const learned = learn ? keyFindings(view, fields, work, "learn").filter(({ capture }) => capture) : [];
  // A token written with escapes (`xoxb-…\u002d…`) is found whole on the decoded view and mapped back to the input.
  if (view.origin) {
    for (const { span } of tokenFindings(view.text, work)) {
      found.push({ span: toInput(view, span[0], span[1]), capture: true, decoded: decodedValue(view, span[0], span[1]) });
    }
  }
  return { hidden: found, learned };
}

/** Comparisons a sort of `n` items takes, at most (n log2 n, rounded up). */
const sortCost = (n: number): number => (n < 2 ? n : n * Math.ceil(Math.log2(n)));

/**
 * Each capture to remember, once per text: a value both key scans find, two rules find at the same span, or the same
 * value written many times is registered once (each registration costs work), keeping `runs` when any finding has it.
 * Reading each capture's text is charged.
 */
function distinctCaptures(text: string, findings: readonly Finding[], work: Work): Finding[] {
  const merge = (first: Finding, finding: Finding) => {
    if (finding.runs) first.runs = true;
    if (!finding.long) first.long = false;
    if (finding.basic) first.basic = true;
    if (isBearerToken(finding)) Object.assign(first, { bearer: true });
    if (!finding.guess) first.guess = false;
  };
  // First by span (a constant-size key), then each distinct span by its text, which is read once and charged.
  const bySpan = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (!finding.capture) continue;
    work.step();
    // The encoding layers removed from one span mostly differ in length; a `+` read as a space keeps it.
    const key = `${finding.span[0]}:${finding.span[1]}:${finding.decoded === undefined ? "w" : `d${finding.decoded.length}`}`;
    const seen = bySpan.get(key);
    if (seen === undefined) bySpan.set(key, [{ ...finding }]);
    else {
      const first = seen.find(({ decoded }) => decoded === finding.decoded);
      if (first === undefined) seen.push({ ...finding });
      else merge(first, finding);
    }
  }
  const byText = new Map<string, Finding>();
  for (const finding of [...bySpan.values()].flat()) {
    const written = text.slice(finding.span[0], finding.span[1]);
    work.step(written.length + (finding.decoded?.length ?? 0));
    const key = finding.decoded === undefined ? `w${written}` : `d${written}\u0000${finding.decoded}`;
    const first = byText.get(key);
    if (first === undefined) byText.set(key, finding);
    else merge(first, finding);
  }
  return [...byText.values()];
}

/** What a header or form value holds: the text rules' findings, the values read for later echoes, and URL passwords. */
function identifyValue(text: string, { fields, marker }: State, work: Work): Finding[] {
  const { hidden, learned } = identify(text, fields, work, marker, true);
  return [...registrableIn(text, [...hidden, ...learned], work), ...registrable(userinfoFindings(text, work))];
}

/** The Basic credentials and URL passwords in the views of a value that is hidden whatever it holds. */
const nestedPasswords = (views: readonly View[], work: Work): Finding[] =>
  views.flatMap((view) => fromView(view, registrable([...basicFindings(decodedView(view.text, work), work), ...userinfoFindings(view.text, work)])));

// A number or a date after the colon of an encoded pair (`arrayconnection:5`).
const NUMERIC = /^[\d\s.,:+\-TZ]+$/;

/**
 * One text of an operation and what was found in it. `learned` is only remembered: it is hidden in place through the
 * registry. `views`: the text's decoded spellings, read for known values too. `values`: the whole value of each header or
 * form field in the text, in each spelling.
 */
interface Reading {
  text: string;
  found: readonly Finding[];
  learned?: readonly Finding[];
  views?: readonly View[];
  values?: Iterable<readonly View[]>;
}

/** Remembers what a text's findings captured, in each form a later echo may take. */
function remember(registry: Registry, { text, found, learned = [] }: Reading, work: Work): void {
  for (const finding of distinctCaptures(text, [...found, ...learned], work)) {
    const { span, decoded, runs, long, basic, guess } = finding;
    const written = text.slice(span[0], span[1]);
    const forms = [written, ...unescapedForms(written)];
    // A capture mixing escape forms (`\x41\u002F`): the view decodes one, JSON the other.
    if (decoded !== undefined && decoded !== written) forms.push(decoded, ...unescapedForms(decoded));
    for (const form of forms) registry.add(form, work, false, long);
    // Register Bearer tokens for whole-value matching.
    if (isBearerToken(finding)) for (const form of forms) registry.addWhole(form);
    // The last form is the one with the most escapes removed.
    for (const password of basicPasswords(forms[forms.length - 1], work, basic)) {
      if (!guess || !NUMERIC.test(password)) registry.add(password, work, false, false, basic ? 1 : undefined);
    }
    // An unquoted capture may hold text glued after the credential (`code=abc123&state=x`): its start is
    // remembered too, so a later echo of the credential alone is hidden. Remembering more only hides more.
    if (runs) {
      for (const value of decoded === undefined ? [written] : [written, decoded]) {
        const start = valueStart(value);
        work.step(start.length);
        if (start.length < value.length) registry.add(start, work);
      }
    }
  }
}

/** The spans to hide in a text, once everything the operation learned is in the registry. */
function hiddenSpans(registry: Registry, { text, found, views = [], values = [] }: Reading, work: Work): Span[] {
  const spans = [...found.map(({ span }) => span), ...registry.spans(text, work)];
  for (const view of views) for (const [start, end] of registry.spans(view.text, work)) spans.push(toInput(view, start, end));
  if (registry.hasWhole) {
    for (const spellings of values) {
      for (const view of spellings) {
        work.step(view.text.length + 1);
        const value = view.text.trim();
        const start = view.text.indexOf(value);
        if (registry.isWhole(value)) spans.push(toInput(view, start, start + value.length));
      }
    }
  }
  // Rendering sorts the spans before merging them: that sort is charged here, so the work count covers it and a
  // text with too many spans fails closed like any other.
  work.step(sortCost(spans.length));
  return spans;
}

/**
 * Runs one operation within its work limit. When it cannot finish (the work limit, a full registry, anything else), a
 * value it held may never have been learned: the context fails closed from then on, and the result is undefined.
 */
function attempt<T>(state: State, length: number, run: (work: Work) => T): T | undefined {
  const work = new Work(state.maxWork ?? WORK_ALLOWANCE + WORK_PER_CHAR * length);
  try {
    if (state.incomplete) return undefined;
    return run(work);
  } catch {
    state.incomplete = true;
    return undefined;
  } finally {
    state.lastWork = work.count;
  }
}

class Context implements RedactionContext {
  clean(text: string): string {
    const state = stateOf(this);
    if (typeof text !== "string") throw new TypeError("redaction input must be a string");
    const cleaned = attempt(state, text.length, (work) => {
      const { hidden: found, learned } = identify(text, state.fields, work, state.marker, true);
      const multipart = registrable(jsonMultipartFindings(text, state.fields, work));
      for (const finding of multipart) found.push(finding);
      // Fail closed when the registry cannot store a header credential.
      registrableIn(text, [...found, ...learned].filter(({ header }) => header), work);
      const reading = { text, found, learned };
      remember(state.registry, reading, work);
      const spans = hiddenSpans(state.registry, reading, work);
      if (multipart.length > 0) {
        state.jsonMultipartLearned ||= multipart.some(({ capture }) => capture);
      } else if (state.jsonMultipartLearned && spans.length > 0) {
        work.step(text.length);
        try {
          JSON.parse(text);
        } catch {
          return render(text, spans, state.marker);
        }
      } else {
        return render(text, spans, state.marker);
      }
      return renderMultipartJson(text, spans, state.marker, work);
    });
    // Fail closed: text the engine cannot finish reading is hidden whole, and so is every later text.
    return cleaned ?? render(text, [[0, text.length]], state.marker);
  }

  cleanHeaders(headers: unknown): Record<string, string> {
    const state = stateOf(this);
    const { registry, fields, marker } = state;
    let entries: Array<[string, string]>;
    try {
      entries = readHeaderMap(headers);
    } catch (error) {
      state.incomplete = true;
      throw error;
    }
    const length = entries.reduce((sum, [name, value]) => sum + name.length + value.length, 0);
    const cleaned = attempt(state, length, (work) => {
      // Every field is learned before any is written, so an echo in an earlier field is hidden too.
      const inText = (text: string): Finding[] => identifyValue(text, state, work);
      const readings = entries.map(([name, text]): Reading => {
        const lower = name.trim().toLowerCase();
        const { views } = encodedViews(text, 0, text.length, false, work);
        // Account for the field's protocol semantics and caller-defined rules.
        const flag = lower === "access-control-allow-credentials" && LITERALS.has(text.trim().toLowerCase()) && !fields.secret.has(lower);
        const kind = flag ? "none" : keyKind(name.trim(), fields);
        let found: Finding[];
        if (kind !== "none" && (lower === "cookie" || lower === "set-cookie")) {
          found = registrable(decodedCaptures(text, cookieFindings(text, lower === "set-cookie", fields, marker, work, inText), work));
          // Check the cookie for nested passwords.
          for (const finding of nestedPasswords(views, work)) found.push(finding);
        } else if (kind === "strong") {
          found = registrable(decodedCaptures(text, credentialHeaderFindings(name, text, marker, work), work));
          for (const finding of nestedPasswords(views, work)) found.push(finding);
          // The credentials inside it, with each encoding layer removed.
          for (const view of views.slice(1)) {
            for (const finding of fromView(view, [...inText(view.text), ...registrable(decodedParts(name, view.text, marker, work))])) found.push(finding);
          }
        } else {
          found = views.flatMap((view) => fromView(view, identifyValue(view.text, state, work)));
          if (kind === "word" && text.trim().length >= 4) {
            work.step(name.length);
            const judged = wordJudge(name.trim());
            for (const view of views) for (const finding of fromView(view, registrable(credentialHeaderFindings(name, view.text, marker, work, judged)))) found.push(finding);
          }
        }
        const reading = { text, found, views: views.slice(1), values: [views] };
        remember(registry, reading, work);
        return reading;
      });
      const known = (text: string): string => render(text, hiddenSpans(registry, { text, found: [] }, work), marker);
      const result = new Map<string, { parts: string[]; separator: string }>();
      readings.forEach((reading, index) => {
        const name = known(entries[index][0]);
        const value = render(reading.text, hiddenSpans(registry, reading, work), marker);
        const field = result.get(name);
        if (field) field.parts.push(value);
        else result.set(name, { parts: [value], separator: name.trim().toLowerCase() === "set-cookie" ? "\n" : ", " });
      });
      // Fields under one name may join into a value the context knows, though neither holds it alone.
      return [...result].map(([name, { parts, separator }]) => [name, parts.length === 1 ? parts[0] : known(parts.join(separator))]);
    });
    if (!cleaned) throw new RedactionSourceError();
    // Use own data properties for header names that overlap object members.
    const output: Record<string, string> = {};
    for (const [name, value] of cleaned) Object.defineProperty(output, name, { value, enumerable: true, configurable: true, writable: true });
    return output;
  }

  cleanForm(body: string, contentType?: string): string {
    const state = stateOf(this);
    if (typeof body !== "string" || (contentType !== undefined && typeof contentType !== "string")) throw new TypeError("redaction input must be a string");
    const type = formType(contentType);
    if (type === "text") return this.clean(body);
    const { registry, fields, marker } = state;
    const spans = attempt(state, body.length, (work) => {
      // Which reading its credentials follow is unknown, so they stay unknown too.
      if (type === "ambiguous") throw new RedactionSourceError();
      const inText = (text: string): Finding[] => identifyValue(text, state, work);
      const found = formFindings(body, fields, marker, work, inText);
      // JSON, markup or a multipart body sent as a form is read as the text it is as well.
      if (/^\s*(?:[{[<"]|--)/.test(body)) for (const finding of inText(body)) found.push(finding);
      const { views } = encodedViews(body, 0, body.length, true, work);
      const reading = { text: body, found, views: views.slice(1), values: formValues(body, work) };
      remember(registry, reading, work);
      return hiddenSpans(registry, reading, work);
    });
    return render(body, spans ?? [[0, body.length]], marker);
  }

  addSecret(value: string): void {
    const state = stateOf(this);
    if (typeof value !== "string") throw new TypeError("redaction secret must be a string");
    addKnown(state.registry, value, state.customMarker ? state.marker : undefined);
  }

  get lastWork(): number {
    return stateOf(this).lastWork;
  }

  discard(): void {
    const state = states.get(this);
    if (!state) return;
    state.registry.clear();
    state.discarded = true;
  }

  toString(): string {
    return "[object RedactionContext]";
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "RedactionContext {}";
  }
}

/** Creates the context for one operation. */
export function createRedactionContext(options: RedactionContextOptions = {}): RedactionContext {
  if (typeof options !== "object" || options === null) throw new TypeError("redaction options must be an object");
  const secrets = readStrings(readOption(options, "knownSecrets") as Iterable<string> | undefined, "knownSecrets");
  const fields = fieldRules(
    readStrings(readOption(options, "secretFields") as Iterable<string> | undefined, "secretFields"),
    readStrings(readOption(options, "publicFields") as Iterable<string> | undefined, "publicFields"),
  );
  const markerOption = readOption(options, "marker");
  const marker = markerOption === undefined ? DEFAULT_MARKER : checkMarker(markerOption);
  const maxWork = readOption(options, "maxWork");
  if (maxWork !== undefined && !(Number.isSafeInteger(maxWork) && (maxWork as number) > 0)) throw new TypeError("redaction maxWork must be a positive integer");
  const registry = new Registry();
  for (const secret of secrets) addKnown(registry, secret, markerOption === undefined ? undefined : marker);
  // Known secrets are built into the matcher here, so a clean never pays for them.
  registry.settle();
  const context = new Context();
  states.set(context, { registry, fields, marker, customMarker: markerOption !== undefined, maxWork: maxWork as number | undefined, lastWork: 0, incomplete: false, discarded: false });
  return Object.freeze(context);
}

/** Cleans one text in a context of its own, discarded before returning. */
export function redactText(text: string, options: RedactionContextOptions = {}): string {
  const context = createRedactionContext(options);
  try {
    return context.clean(text);
  } finally {
    context.discard();
  }
}
