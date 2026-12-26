/**
 * The per-operation redaction context. A caller creates one for one report, log event or snapshot, adds the secrets
 * and field rules it knows, and cleans text through it: each clean identifies what to hide (credential-named values,
 * provider tokens, private keys, known values) and records the values it learned, so a later echo in the same
 * operation is hidden too; rendering then replaces only those parts. The context keeps everything it holds out of
 * its diagnostics (errors, `toString`, `inspect`, JSON), shares nothing with another context, and is discarded after
 * the operation.
 */

import { decodedValue, decodedView, toInput } from "./rules/escapes.js";
import { fieldRules, keyFindings, keyKind, valueStart, type FieldRules, type Finding } from "./rules/keys.js";
import { privateKeyFindings } from "./rules/private-keys.js";
import { tokenFindings } from "./rules/tokens.js";
import { MAX_VALUE_LENGTH, Registry, spellingsOf, unescapedForms } from "./registry.js";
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

/**
 * What one text holds: `hidden`, every part to hide in place; `learned`, the values remembered for later echoes on top
 * of those `hidden` captures, read with boundaries so each credential glued into one unquoted run is remembered on its
 * own (`token=…&password=…`). Learned values are hidden in place too, through the registry, so they only add to what
 * is hidden.
 */
function identify(text: string, fields: FieldRules, work: Work, marker: string, learn = false): { hidden: Finding[]; learned: Finding[] } {
  const view = decodedView(text, work);
  const found = [...keyFindings(view, fields, work, "hide", marker), ...tokenFindings(text, work), ...privateKeyFindings(text, work)];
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
  };
  // First by span (a constant-size key), then each distinct span by its text, which is read once and charged.
  const bySpan = new Map<string, Finding>();
  for (const finding of findings) {
    if (!finding.capture) continue;
    work.step();
    const key = `${finding.span[0]}:${finding.span[1]}:${finding.decoded === undefined ? "w" : "d"}`;
    const first = bySpan.get(key);
    if (first === undefined) bySpan.set(key, { ...finding });
    else merge(first, finding);
  }
  const byText = new Map<string, Finding>();
  for (const finding of bySpan.values()) {
    const written = text.slice(finding.span[0], finding.span[1]);
    work.step(written.length + (finding.decoded?.length ?? 0));
    const key = finding.decoded === undefined ? `w${written}` : `d${written}\u0000${finding.decoded}`;
    const first = byText.get(key);
    if (first === undefined) byText.set(key, finding);
    else merge(first, finding);
  }
  return [...byText.values()];
}

class Context implements RedactionContext {
  clean(text: string): string {
    const state = stateOf(this);
    if (typeof text !== "string") throw new TypeError("redaction input must be a string");
    const work = new Work(state.maxWork ?? WORK_ALLOWANCE + WORK_PER_CHAR * text.length);
    let spans: Span[];
    try {
      if (state.incomplete) throw new Error("incomplete context");
      const { hidden: found, learned } = identify(text, state.fields, work, state.marker, true);
      for (const { span, decoded, runs, long } of distinctCaptures(text, [...found, ...learned], work)) {
        const written = text.slice(span[0], span[1]);
        state.registry.add(written, work, false, long);
        for (const form of unescapedForms(written)) state.registry.add(form, work, false, long);
        if (decoded !== undefined && decoded !== written) {
          state.registry.add(decoded, work, false, long);
          // A capture mixing escape forms (`\x41\u002F`): the view decodes one, JSON the other.
          for (const form of unescapedForms(decoded)) state.registry.add(form, work, false, long);
        }
        // An unquoted capture may hold text glued after the credential (`code=abc123&state=x`): its start is
        // remembered too, so a later echo of the credential alone is hidden. Remembering more only hides more.
        if (runs) {
          for (const value of decoded === undefined ? [written] : [written, decoded]) {
            const start = valueStart(value);
            work.step(start.length);
            if (start.length < value.length) state.registry.add(start, work);
          }
        }
      }
      spans = [...found.map(({ span }) => span), ...state.registry.spans(text, work)];
      // Rendering sorts the spans before merging them: that sort is charged here, so the work count covers it and a
      // text with too many spans fails closed like any other.
      work.step(sortCost(spans.length));
    } catch {
      // Fail closed: text the engine cannot finish reading (the work limit, a full registry, anything else) is hidden
      // whole, and so is every later text, since a value this one held may never have been learned.
      state.incomplete = true;
      spans = [[0, text.length]];
    }
    state.lastWork = work.count;
    return render(text, spans, state.marker);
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
