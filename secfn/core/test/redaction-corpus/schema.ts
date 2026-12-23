/**
 * Case manifest format for the shared redaction corpus.
 *
 * One entry per case. Every product suite that hides secrets today is imported
 * here in one input format, so a single engine can later be checked side by
 * side against what each product hides (its floor).
 */

/** `shipped`: behavior of a released version. `intended`: an approved fix not yet shipped. `deferred`: accepted as pre-existing or deferred. */
export type CaseStatus = "shipped" | "intended" | "deferred";

export type Product = "oauth" | "searchfn" | "secfn" | "nos" | "logfn" | "catchfn" | "reviewfn" | "probefn" | "nucleum" | "apifn";

/** Engine entry point or product adapter a case runs through. */
export type CaseEntry =
  | "oauth.redactOAuthValue"
  | "searchfn.redactSensitive"
  | "searchfn.redactSensitiveString"
  | "secfn.scanner"
  | "nos.detectSecrets"
  | "logfn.redactEvent"
  | "catchfn.redactObject"
  | "catchfn.redactString"
  | "catchfn.redactUrl"
  | "catchfn.redactHeaders"
  | "reviewfn.redactHarnessOutput"
  | "reviewfn.redactHarnessEvents"
  | "reviewfn.redactDisplayText"
  | "reviewfn.cliTranscript"
  | "probefn.redactSensitiveData"
  | "probefn.createCheckpoint"
  | "probefn.diffSemanticLayouts"
  | "nucleum.captureEvent"
  | "apifn.redactText"
  | "apifn.redactUrl"
  | "apifn.redactBody"
  | "apifn.redactHeaders"
  | "apifn.collect"
  | "apifn.runCollection";

/** Product policy a case belongs to: masking it is the product's own choice, not a default every product must make. */
export type OptIn = "payment" | "identity";

export interface CaseOrigin {
  /** Coverage key; every source listed in README.md must have at least one case. */
  source: string;
  /** Repository the case came from, e.g. `21nCo/superfunctions`. */
  repository: string;
  /** Branch, ref or commit the case was read at. */
  ref: string;
  file?: string;
  test?: string;
  /** Card ID for cases imported from an issue or a defect family. */
  card?: string;
  /** The defect record was not available locally; the case is rebuilt from its family description. */
  reconstructed?: true;
}

export interface CaseContext {
  /** Secret values the caller already knows. */
  knownSecrets?: string[];
  /** Field rules: key names the caller marks as secret. */
  secretFields?: string[];
  /** Named public fields that must never be masked. */
  publicFields?: string[];
  /** Options passed through to the product entry point (bounds, markers). */
  options?: Record<string, unknown>;
}

/**
 * An expected hidden span: the exact text of the original input that must not
 * appear in the output. `path` names the field holding it for structured input;
 * a path without text means the whole field value, and `\` escapes a literal dot or
 * backslash in a key. `scoped` checks the span only
 * in the output at that path, for text that a typed field elsewhere keeps by design
 * (a credential spelled like an enum value). `exact` checks the exact text in the
 * output, independent of input offsets and fragment checks. `maskedAs` names a scoped
 * path without text whose output field must hold exactly that masked value, for values that
 * could change or survive in part without being masked; the input need not hold the path.
 */
export type HiddenSpec = string | { text?: string; path?: string; occurrence?: number; scoped?: true; exact?: true; maskedAs?: string };

/** Text or typed field that must survive exactly. */
export type SafeSpec = string | { text?: string; path?: string };

export interface CaseBounds {
  /** Wall-clock ceiling for one run, in milliseconds. */
  maxMs?: number;
  /** Input size the case is built at, in UTF-16 code units. */
  inputLength?: number;
  /** Serialized output size ceiling for one run, in UTF-8 bytes. */
  maxOutputBytes?: number;
}

export interface RedactionCase {
  id: string;
  origin: CaseOrigin;
  status: CaseStatus;
  /** Disposition for `deferred` cases: where the gap is tracked. */
  disposition?: string;
  product: Product;
  entry: CaseEntry;
  /** `detection-only`: scanner-only negative cases (fixtures, templates, paths), not output policy. */
  group?: "detection-only";
  /** Generator family the case belongs to; variants of one family stay distinct cases. */
  family?: string;
  /** A product-context opt-in (payment, identity), not a default every product must hide. */
  optIn?: OptIn;
  context?: CaseContext;
  /** The input value, or a builder for values that cannot be written as literals. */
  input: unknown;
  hidden: HiddenSpec[];
  safe?: SafeSpec[];
  bounds?: CaseBounds;
  /**
   * Product-specific facts the output must show besides its text (ProbeFn's redaction count and paths, a
   * comparator's finding IDs). The driver reports them as `details`; a shipped case must match them exactly.
   */
  expect?: Record<string, unknown>;
}

export const STATUSES: readonly CaseStatus[] = ["shipped", "intended", "deferred"];
export const PRODUCTS: readonly Product[] = ["oauth", "searchfn", "secfn", "nos", "logfn", "catchfn", "reviewfn", "probefn", "nucleum", "apifn"];
export const OPT_INS: readonly OptIn[] = ["payment", "identity"];
export const ENTRIES: Record<CaseEntry, Product> = {
  "oauth.redactOAuthValue": "oauth",
  "searchfn.redactSensitive": "searchfn",
  "searchfn.redactSensitiveString": "searchfn",
  "secfn.scanner": "secfn",
  "nos.detectSecrets": "nos",
  "logfn.redactEvent": "logfn",
  "catchfn.redactObject": "catchfn",
  "catchfn.redactString": "catchfn",
  "catchfn.redactUrl": "catchfn",
  "catchfn.redactHeaders": "catchfn",
  "reviewfn.redactHarnessOutput": "reviewfn",
  "reviewfn.redactHarnessEvents": "reviewfn",
  "reviewfn.redactDisplayText": "reviewfn",
  "reviewfn.cliTranscript": "reviewfn",
  "probefn.redactSensitiveData": "probefn",
  "probefn.createCheckpoint": "probefn",
  "probefn.diffSemanticLayouts": "probefn",
  "nucleum.captureEvent": "nucleum",
  "apifn.redactText": "apifn",
  "apifn.redactUrl": "apifn",
  "apifn.redactBody": "apifn",
  "apifn.redactHeaders": "apifn",
  "apifn.collect": "apifn",
  "apifn.runCollection": "apifn",
};

/** Builder marker for inputs that need runtime construction (Maps, Errors, getters, large strings). */
export interface InputBuilder {
  build: () => unknown;
}

export function isBuilder(value: unknown): value is InputBuilder {
  return typeof value === "object" && value !== null && typeof (value as InputBuilder).build === "function"
    && Object.keys(value).length === 1;
}

export function buildInput(testCase: RedactionCase): unknown {
  return isBuilder(testCase.input) ? testCase.input.build() : testCase.input;
}

/** Returns the reasons a case is invalid; an empty list means it is valid. */
export function validateCase(value: unknown): string[] {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) return ["case must be an object"];
  const testCase = value as Partial<RedactionCase>;
  if (typeof testCase.id !== "string" || !/^[a-z0-9][a-z0-9.:/_-]*$/.test(testCase.id)) errors.push("id must be a lowercase slug");
  const origin = testCase.origin as Partial<CaseOrigin> | undefined;
  if (!origin || typeof origin !== "object") {
    errors.push("origin is required");
  } else {
    for (const field of ["source", "repository", "ref"] as const) {
      if (typeof origin[field] !== "string" || origin[field] === "") errors.push(`origin.${field} is required`);
    }
    if (!origin.file && !origin.card) errors.push("origin needs a file or a card");
  }
  if (!STATUSES.includes(testCase.status as CaseStatus)) errors.push("status must be shipped, intended or deferred");
  if (testCase.status === "deferred" && !testCase.disposition) errors.push("deferred cases need a disposition");
  if (!PRODUCTS.includes(testCase.product as Product)) errors.push("product is unknown");
  const entryProduct = ENTRIES[testCase.entry as CaseEntry];
  if (!entryProduct) errors.push("entry is unknown");
  else if (entryProduct !== testCase.product) errors.push(`entry ${testCase.entry} does not belong to ${testCase.product}`);
  if (testCase.optIn !== undefined && !OPT_INS.includes(testCase.optIn)) errors.push("optIn must be payment or identity");
  if (!("input" in testCase)) errors.push("input is required");
  if (!Array.isArray(testCase.hidden)) {
    errors.push("hidden spans are required");
  } else if (testCase.hidden.length === 0 && !(testCase.safe?.length) && testCase.group !== "detection-only") {
    errors.push("a case with no hidden spans must name the safe text it keeps");
  } else {
    for (const spec of testCase.hidden) {
      if (typeof spec === "string" ? spec === "" : !spec?.text && !spec?.path) errors.push("hidden span needs text or a path");
      if (typeof spec === "object" && spec?.scoped && !spec.path) errors.push("a scoped hidden span needs a path");
      if (typeof spec === "object" && spec?.exact && !spec.text) errors.push("an exact hidden span needs text");
      if (typeof spec === "object" && spec?.exact && spec.occurrence !== undefined) errors.push("an exact hidden span cannot use occurrence");
      if (typeof spec === "object" && spec?.exact && spec.path && !spec.scoped) errors.push("an exact hidden span with a path must be scoped");
      if (typeof spec === "object" && spec?.maskedAs !== undefined && (!spec.scoped || spec.exact)) errors.push("maskedAs needs a scoped hidden span that is not exact");
      if (typeof spec === "object" && spec?.maskedAs !== undefined && (spec.text !== undefined || spec.occurrence !== undefined)) errors.push("maskedAs checks a whole field, so it takes no text or occurrence");
    }
  }
  if (testCase.safe !== undefined && !Array.isArray(testCase.safe)) errors.push("safe must be a list");
  if (testCase.bounds?.maxOutputBytes !== undefined && (!Number.isInteger(testCase.bounds.maxOutputBytes) || testCase.bounds.maxOutputBytes <= 0)) {
    errors.push("bounds.maxOutputBytes must be a positive integer");
  }
  return errors;
}

/** Validates a whole manifest: every case, unique IDs, and distinct inputs within a product entry. */
export function validateManifest(cases: readonly RedactionCase[]): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const inputs = new Map<string, string>();
  for (const testCase of cases) {
    for (const error of validateCase(testCase)) errors.push(`${testCase?.id ?? "<no id>"}: ${error}`);
    if (ids.has(testCase.id)) errors.push(`${testCase.id}: duplicate id`);
    ids.add(testCase.id);
    if (isBuilder(testCase.input)) continue;
    const key = `${testCase.entry}\0${JSON.stringify(testCase.context ?? {})}\0${JSON.stringify(testCase.input)}`;
    const previous = inputs.get(key);
    if (previous) errors.push(`${testCase.id}: same input as ${previous}`);
    inputs.set(key, testCase.id);
  }
  return errors;
}

/** Joins parts at runtime so no committed literal looks like a credential. */
export const fake = (...parts: string[]): string => parts.join("");
