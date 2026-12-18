/**
 * The per-operation redaction context. A caller creates one for one report, log event or snapshot, adds the secrets
 * and field rules it knows, and cleans text through it: one pass identifies what to hide (credential-named values,
 * provider tokens, private keys, known values) and records the values it learned, so a later echo in the same
 * operation is hidden too; rendering then replaces only those parts. The context keeps everything it holds out of
 * its diagnostics (errors, `toString`, `inspect`, JSON), shares nothing with another context, and is discarded after
 * the operation.
 */

import { decodedView } from "./rules/escapes.js";
import { fieldRules, keyFindings, keyKind, type FieldRules, type Finding } from "./rules/keys.js";
import { privateKeyFindings } from "./rules/private-keys.js";
import { tokenFindings } from "./rules/tokens.js";
import { Registry } from "./registry.js";
import { render, type Span } from "./render.js";
import { Work, WorkLimitError } from "./work.js";

export const DEFAULT_MARKER = "[REDACTED]";
/** Work allowed per operation: a fixed allowance plus this much per input character; past it the text fails closed. */
const WORK_PER_CHAR = 256;
const WORK_ALLOWANCE = 1_000_000;
/** Most entries read from one option list, so a hostile iterable cannot run forever. */
const MAX_OPTION_ENTRIES = 100_000;

export interface RedactionContextOptions {
  /** Secret values the caller already knows: hidden wherever they appear, in any spelling the registry records. */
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
  /** Adds a secret value the caller learned during the operation. */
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
  maxWork: number | undefined;
  lastWork: number;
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

function checkMarker(marker: unknown): string {
  if (typeof marker !== "string" || marker === "" || marker.length > 64 || /[\r\n]/.test(marker)) {
    throw new TypeError("redaction marker must be a non-empty string of at most 64 characters on one line");
  }
  // A marker the rules would read as a credential name (`SECRET`) or a token would change what a second pass hides.
  const fields = fieldRules([], []);
  const work = new Work(Number.MAX_SAFE_INTEGER);
  if (keyKind(marker, fields) !== "none" || identify(marker, fields, work).length > 0) {
    throw new TypeError("redaction marker must not read as a credential");
  }
  return marker;
}

function identify(text: string, fields: FieldRules, work: Work): Finding[] {
  return [...keyFindings(decodedView(text, work), fields, work), ...tokenFindings(text, work), ...privateKeyFindings(text, work)];
}

class Context implements RedactionContext {
  clean(text: string): string {
    const state = stateOf(this);
    if (typeof text !== "string") throw new TypeError("redaction input must be a string");
    const work = new Work(state.maxWork ?? WORK_ALLOWANCE + WORK_PER_CHAR * text.length);
    let spans: Span[];
    try {
      const found = identify(text, state.fields, work);
      for (const { span, capture } of found) if (capture) state.registry.add(text.slice(span[0], span[1]), work);
      spans = [...found.map(({ span }) => span), ...state.registry.spans(text, work)];
    } catch (error) {
      if (!(error instanceof WorkLimitError)) throw error;
      // Fail closed: text the engine cannot finish reading is hidden whole.
      spans = [[0, text.length]];
    }
    state.lastWork = work.count;
    return render(text, spans, state.marker);
  }

  addSecret(value: string): void {
    const state = stateOf(this);
    if (typeof value !== "string") throw new TypeError("redaction secret must be a string");
    state.registry.add(value, new Work(Number.MAX_SAFE_INTEGER));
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
  const secrets = readStrings(options.knownSecrets, "knownSecrets");
  const fields = fieldRules(readStrings(options.secretFields, "secretFields"), readStrings(options.publicFields, "publicFields"));
  const marker = options.marker === undefined ? DEFAULT_MARKER : checkMarker(options.marker);
  const { maxWork } = options;
  if (maxWork !== undefined && !(Number.isSafeInteger(maxWork) && maxWork > 0)) throw new TypeError("redaction maxWork must be a positive integer");
  const registry = new Registry();
  const work = new Work(Number.MAX_SAFE_INTEGER);
  for (const secret of secrets) registry.add(secret, work);
  const context = new Context();
  states.set(context, { registry, fields, marker, maxWork, lastWork: 0, discarded: false });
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
