/**
 * Versioned key-decision event contract with validation and redaction.
 *
 * Defines one typed event shape shared across AuthFn (verify, request_limit,
 * quota), SecFn (permission, ip) and LogFn/WatchFn consumers, reusing LogFn's
 * core sanitization and redaction pipeline.
 */

import type { LogEvent, LogLevel } from "./types.js";
import { DEFAULT_VERSION, MAX_TAGS } from "./types.js";
import {
  DEFAULT_PATTERNS,
  REDACTED,
  dateText,
  isDateValue,
  isRecord,
  isSensitiveKey,
  lineEnd,
  redactEvent,
  scanValue,
  setOwn,
} from "./pipeline/redact.js";
import { isValidLogEvent, sanitizeValue } from "./validation.js";

export const KEY_DECISION_EVENT_TYPE = "logfn.key_decision" as const;
export const KEY_DECISION_EVENT_VERSION = "1" as const;
export const SUPPORTED_KEY_DECISION_EVENT_VERSIONS = [KEY_DECISION_EVENT_VERSION] as const;

export type KeyDecisionEventType = typeof KEY_DECISION_EVENT_TYPE;
export type KeyDecisionEventVersion = (typeof SUPPORTED_KEY_DECISION_EVENT_VERSIONS)[number];

export const KEY_DECISION_STAGES = ["verify", "request_limit", "quota", "permission", "ip"] as const;
export type KeyDecisionStage = (typeof KEY_DECISION_STAGES)[number];

export const KEY_DECISION_OUTCOMES = ["allow", "deny"] as const;
export type KeyDecisionOutcome = (typeof KEY_DECISION_OUTCOMES)[number];

export const KEY_DECISION_KEY_ROLES = ["api_key", "root_key"] as const;
export type KeyDecisionKeyRole = (typeof KEY_DECISION_KEY_ROLES)[number];

export const KEY_DECISION_CATEGORIES = {
  allowed: "allowed",
  invalidKey: "invalid_key",
  disabledKey: "disabled_key",
  expiredKey: "expired_key",
  revokedKey: "revoked_key",
  scopeMismatch: "scope_mismatch",
  unauthorizedCaller: "unauthorized_caller",
  rateLimited: "rate_limited",
  quotaExceeded: "quota_exceeded",
  quotaUnavailable: "quota_unavailable",
  permissionDenied: "permission_denied",
  ipDenied: "ip_denied",
} as const;
export type KeyDecisionKnownCategory =
  (typeof KEY_DECISION_CATEGORIES)[keyof typeof KEY_DECISION_CATEGORIES];

export interface KeyDecisionCorrelation {
  requestId: string;
  eventId?: string;
  traceId?: string;
  spanId?: string;
}

export interface KeyDecisionSafeIdentity {
  tenantId?: string;
  installationId?: string;
  organizationId?: string;
  workspaceId?: string;
  projectId?: string;
  environmentId?: string;
  namespace?: string;
  keyId?: string;
  apiId?: string;
  userId?: string;
  actorId?: string;
  subjectId?: string;
  keyRole?: KeyDecisionKeyRole;
  scopes?: string[];
}

export interface KeyDecisionEvent {
  version: KeyDecisionEventVersion;
  eventType: KeyDecisionEventType;
  stage: KeyDecisionStage;
  decision: KeyDecisionOutcome;
  category: string;
  timestamp: string;
  correlation: KeyDecisionCorrelation;
  identity: KeyDecisionSafeIdentity;
  metadata?: Record<string, unknown>;
}

export interface KeyDecisionEventInput {
  version?: KeyDecisionEventVersion;
  eventType?: KeyDecisionEventType;
  stage: KeyDecisionStage;
  decision: KeyDecisionOutcome;
  category: string;
  timestamp?: string | Date;
  correlation: KeyDecisionCorrelation;
  identity?: KeyDecisionSafeIdentity;
  metadata?: Record<string, unknown>;
}

export type KeyDecisionValidationErrorCode =
  | "INVALID_EVENT"
  | "UNSUPPORTED_VERSION"
  | "INVALID_EVENT_TYPE"
  | "INVALID_STAGE"
  | "INVALID_DECISION"
  | "INVALID_CATEGORY"
  | "INVALID_TIMESTAMP"
  | "INVALID_CORRELATION"
  | "INVALID_IDENTITY"
  | "INVALID_METADATA"
  | "UNEXPECTED_FIELD";

export interface KeyDecisionValidationIssue {
  code: KeyDecisionValidationErrorCode;
  path: string;
  message: string;
}

export type KeyDecisionValidationResult =
  | { valid: true; event: KeyDecisionEvent; issues: [] }
  | { valid: false; issues: KeyDecisionValidationIssue[] };

export interface KeyDecisionRedactionOptions {
  keys?: string[];
  patterns?: RegExp[];
  replacement?: string;
}

export interface ToKeyDecisionLogEventOptions {
  name?: string;
  level?: LogLevel;
  tags?: string[];
  redaction?: KeyDecisionRedactionOptions;
}

export class KeyDecisionEventError extends Error {
  readonly code: KeyDecisionValidationErrorCode;
  readonly issues: readonly KeyDecisionValidationIssue[];

  constructor(issues: readonly KeyDecisionValidationIssue[]) {
    const primary = issues[0] ?? { code: "INVALID_EVENT" as const, path: "", message: "Invalid key-decision event" };
    super(`Invalid key-decision event (${primary.code}): ${primary.path ? `${primary.path}: ` : ""}${primary.message}`);
    this.name = "KeyDecisionEventError";
    this.code = primary.code;
    this.issues = issues;
  }
}

/** Extra sensitive keys layered on top of LogFn's built-in redaction keys */
export const KEY_DECISION_REDACTION_KEYS: readonly string[] = [
  "rawKey", "keyHash", "keyDigest", "keyMaterial", "signingKey", "rootKey",
  "machineKey", "candidateKey", "presentedKey", "xKey", "xRootKey", "xMachineKey",
  "xAuth", "authHeader", "authHeaders", "rawHeader", "rawHeaders",
  "rawAuthHeader", "rawAuthHeaders", "wwwAuthenticate", "proxyAuthenticate", "xApiKeyHash",
];

// Where a credential or header name may start: not inside a word, except after an escaped newline or tab (JSON text).
const START = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))`;
const startingAt = (pattern: RegExp): RegExp => new RegExp(START + pattern.source, pattern.flags);
// Scheme names match in any letter case. A Basic credential must hold a capital after its first character, a digit
// or `=`, and a short word after `api-key` a capital, digit or symbol, so prose such as "Basic Authentication
// required" or "api-key missing" is kept.
const BASIC_AUTH_CREDENTIAL = startingAt(
  /[Bb][Aa][Ss][Ii][Cc][ \t]+(?=[A-Za-z0-9+/_-]*[a-z0-9=])(?=[A-Za-z0-9+/_-]+[A-Z0-9=])[A-Za-z0-9+/_-]{4,}={0,2}/g
);
const BASIC_AUTH_CANDIDATE = startingAt(/basic[ \t]+([A-Za-z0-9+/_-]{4,})={0,2}/gi);
const API_KEY_SCHEME = startingAt(
  /[Aa][Pp][Ii](?:[Kk][Ee][Yy][ \t]+|-[Kk][Ee][Yy][ \t]+(?=[A-Za-z0-9\-._~+/=]+[A-Z0-9\-_~+/=]|[a-z.]{16}))[A-Za-z0-9\-._~+/=]{6,}/g
);
const ESCAPED_BEARER = /(?<=\\[nrt])bearer[ \t]+[A-Za-z0-9\-._~+/]+=*/gi;
// Dot-separated base64url led by a JSON object, compact or pretty-printed: JWTs, encrypted ones with an empty key
// segment included, and AuthFn's two-part assertions.
const JWT_TOKEN = startingAt(/(?:ey[JA]|ew[ok0])[A-Za-z0-9_-]{4,}(?:\.(?=\.))?(?:\.[A-Za-z0-9_-]{4,})+(?![A-Za-z0-9_-])/g);
const RAW_KEY_MATERIAL = startingAt(/(?:ak|rk|sk)_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g);
// AuthFn secrets are `<prefix>_` plus 24 random bytes in base64url (32 characters), and the prefix is
// configurable. Mixed case is required, so prefixed ids (hex, UUID) and snake_case names are kept.
const PREFIXED_SECRET = startingAt(
  /[A-Za-z0-9_-]*_(?=[A-Za-z0-9_-]{0,31}[A-Z])(?=[A-Za-z0-9_-]{0,31}[a-z])[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g
);
// Custom auth header names, shared by header text and structured headers. The bounds keep matching linear.
const X_AUTH_HEADER = String.raw`x[-_](?:[a-z0-9_-]{0,64}[-_])?(?:auth(?:[-_][a-z0-9_-]{0,64})?|(?:token|secret|key|cred|credentials?|session(?:[-_]?id)?|sig|signature|assertion|verifier|csrf|xsrf))`;
const AUTH_HEADER = `(?:proxy-)?authorization|(?:set-)?cookie|(?:www|proxy)-authenticate|${X_AUTH_HEADER}`;
const AUTH_HEADER_NAME = new RegExp(`^(?:${AUTH_HEADER})$`, "i");
// An auth header's name and separator in text. Group 1 is the closing quote of a quoted name (JSON text), group 2 the
// comma of a serialized `["<name>","<value>"]` pair; a `{"name":"<name>","value":...}` record is read as `"<name>":`.
const HEADER_START = String.raw`${START}["']?(?:${AUTH_HEADER})`;
const AUTH_HEADER_TEXT = new RegExp(
  String.raw`${HEADER_START}(?:(\\{0,7}["'])(?:\s*,\s*\\{0,7}["']values?\\{0,7}["'])?(?:\s*[:=]\s*|\s*(,)\s*(?=\\{0,7}["'[]))|[ \t]*[:=][ \t]*)`,
  "gi"
);
const RAW_AUTH_HEADER_LINE = new RegExp(String.raw`${HEADER_START}(?:\\{0,7}["'])?[ \t]*[:=][^\r\n]+`, "gi");

/** Extra string patterns layered on top of LogFn's default credential rules */
export const KEY_DECISION_REDACTION_PATTERNS: readonly RegExp[] = [
  ...DEFAULT_PATTERNS,
  BASIC_AUTH_CREDENTIAL,
  API_KEY_SCHEME,
  ESCAPED_BEARER,
  JWT_TOKEN,
  RAW_KEY_MATERIAL,
  PREFIXED_SECRET,
  RAW_AUTH_HEADER_LINE,
];

const HEADER_CONTAINER_KEYS = new Set([
  "header", "headers", "requestheaders", "responseheaders", "httpheaders", "incomingheaders", "outgoingheaders",
]);

const VERSION_SET = new Set<string>(SUPPORTED_KEY_DECISION_EVENT_VERSIONS);
const STAGE_SET = new Set<string>(KEY_DECISION_STAGES);
const OUTCOME_SET = new Set<string>(KEY_DECISION_OUTCOMES);
const ROLE_SET = new Set<string>(KEY_DECISION_KEY_ROLES);
const ROOT_KEYS = [
  "version", "eventType", "stage", "decision", "category", "timestamp", "correlation", "identity", "metadata",
] as const;
const ROOT_KEY_SET = new Set<string>(ROOT_KEYS);
const CORRELATION_KEYS = ["requestId", "eventId", "traceId", "spanId"] as const;
const CORRELATION_KEY_SET = new Set<string>(CORRELATION_KEYS);
const SAFE_IDENTITY_STRING_KEYS = [
  "tenantId", "installationId", "organizationId", "workspaceId", "projectId",
  "environmentId", "namespace", "keyId", "apiId", "userId", "actorId", "subjectId",
] as const;
const SAFE_IDENTITY_KEYS = [...SAFE_IDENTITY_STRING_KEYS, "keyRole", "scopes"] as const;
const SAFE_IDENTITY_KEY_SET = new Set<string>(SAFE_IDENTITY_KEYS);
const CATEGORY_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const SCOPE_NAME = /^[A-Za-z0-9_.*-]+(?::[A-Za-z0-9_.*/-]+)+$/;
const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const hasOtherKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).some((key) => !allowed.has(key));
const normalizeHeaderKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const isAuthHeaderKey = (key: string, extraKeys: readonly string[]): boolean =>
  AUTH_HEADER_NAME.test(key) || isSensitiveKey(key, extraKeys);
/** Whether a value under a header key is an auth header's name, not a whole `name: value` line */
const isAuthHeaderName = (value: unknown, extraKeys: readonly string[]): boolean =>
  typeof value === "string" && !/[\s:]/.test(value) && isAuthHeaderKey(value, extraKeys);

function isValidRfc3339Timestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = RFC3339_PATTERN.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  if (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return false;
  if (match[7] !== "Z" && (Number(match[9]) > 23 || Number(match[10]) > 59)) return false;
  return !Number.isNaN(Date.parse(value));
}

/** Replaces auth headers in text, name included: to the end of the line, or of the JSON value after a quoted name */
function scrubHeaderText(text: string, replacement: string): string {
  const header = new RegExp(AUTH_HEADER_TEXT);
  let output = "";
  let from = 0;
  for (let match = header.exec(text); match !== null; match = header.exec(text)) {
    const start = header.lastIndex;
    const value = scanValue(text, start, replacement);
    const scanned = value?.end ?? start;
    const end = match[1] !== undefined && /["'[{\\]/.test(text.charAt(start)) ? scanned : Math.max(scanned, lineEnd(text, start));
    // After a comma, a quoted text followed by `:` is the next key of an object, not this header's value.
    if (end === start || (match[2] !== undefined && /^\s*:/.test(text.slice(value?.tail, end + 8)))) continue;
    output += text.slice(from, match.index) + replacement;
    from = header.lastIndex = end;
  }
  // Short Basic credentials can look like words, so candidates are also decoded.
  return (output + text.slice(from)).replace(BASIC_AUTH_CANDIDATE, (found, token: string) =>
    isBasicCredential(token) ? replacement : found
  );
}

function isBasicCredential(token: string): boolean {
  if (token.length % 4 === 1) return false;
  return atob(token.replace(/-/g, "+").replace(/_/g, "/")).includes(":");
}

/** Replaces auth header values in a JSON-safe value: maps, pairs, flat lists, `{ name, value }` records and text */
function scrubHeaderValue(value: unknown, replacement: string, extraKeys: readonly string[], insideHeaderMap: boolean): unknown {
  if (typeof value === "string") return scrubHeaderText(value, replacement);
  if (Array.isArray(value)) {
    // Under a header key every odd entry is a value; elsewhere only `[<auth header or extra key>, value]` is a pair.
    const first: unknown = value[0];
    const pair =
      value.length === 2 &&
      typeof first === "string" &&
      (AUTH_HEADER_NAME.test(first) || extraKeys.some((key) => normalizeHeaderKey(key) === normalizeHeaderKey(first)));
    return value.map((entry, i) =>
      i % 2 === 1 && (pair || (insideHeaderMap && isAuthHeaderName(value[i - 1], extraKeys)))
        ? replacement
        : scrubHeaderValue(entry, replacement, extraKeys, insideHeaderMap && Array.isArray(entry))
    );
  }
  if (!isRecord(value)) return value;
  // `{ name: "Authorization", value: "..." }` header records
  const namesAuthHeader = isAuthHeaderName(value.name, extraKeys) || isAuthHeaderName(value.key, extraKeys);
  const out: Record<string, unknown> = {};
  let renamed = 1;
  for (const [key, entry] of Object.entries(value)) {
    // Keys are text too; keys that become equal are numbered, as in LogFn's own redaction.
    const text = scrubHeaderText(key, replacement);
    let name = text;
    while (Object.prototype.hasOwnProperty.call(out, name)) name = `${text}#${++renamed}`;
    setOwn(
      out,
      name,
      isAuthHeaderKey(key, extraKeys) || (namesAuthHeader && (key === "value" || key === "values"))
        ? replacement
        : scrubHeaderValue(entry, replacement, extraKeys, HEADER_CONTAINER_KEYS.has(normalizeHeaderKey(key)))
    );
  }
  return out;
}

/**
 * Validates an unknown value against the versioned KeyDecisionEvent contract;
 * unknown versions fail with UNSUPPORTED_VERSION. Issues never repeat input
 * values or unexpected field names, since either may hold a credential. The
 * returned event is the checked copy, so an accessor cannot change it later.
 */
export function validateKeyDecisionEvent(event: unknown): KeyDecisionValidationResult {
  if (!isRecord(event)) {
    return { valid: false, issues: [{ code: "INVALID_EVENT", path: "", message: "Event must be a plain object" }] };
  }
  // Own enumerable fields only: these are what a serialized event keeps.
  const value: Record<string, unknown> = { ...event };
  if (isRecord(value.correlation)) value.correlation = { ...value.correlation };
  if (isRecord(value.identity)) {
    const identity: Record<string, unknown> = { ...value.identity };
    if (Array.isArray(identity.scopes)) {
      // By index, so no iterator of the array decides what is checked.
      const scopes: ArrayLike<unknown> = identity.scopes;
      identity.scopes = Array.from({ length: scopes.length }, (_, i) => scopes[i]);
    }
    value.identity = identity;
  }
  const issues: KeyDecisionValidationIssue[] = [];
  const push = (code: KeyDecisionValidationErrorCode, path: string, message: string) => void issues.push({ code, path, message });

  if (hasOtherKeys(value, ROOT_KEY_SET)) push("UNEXPECTED_FIELD", "", `Only these fields are allowed: ${ROOT_KEYS.join(", ")}`);
  if (typeof value.version !== "string" || !VERSION_SET.has(value.version)) {
    push("UNSUPPORTED_VERSION", "version", `version must be one of: ${SUPPORTED_KEY_DECISION_EVENT_VERSIONS.join(", ")}`);
  }
  if (value.eventType !== KEY_DECISION_EVENT_TYPE) {
    push("INVALID_EVENT_TYPE", "eventType", `eventType must be "${KEY_DECISION_EVENT_TYPE}"`);
  }
  if (typeof value.stage !== "string" || !STAGE_SET.has(value.stage)) {
    push("INVALID_STAGE", "stage", `stage must be one of: ${KEY_DECISION_STAGES.join(", ")}`);
  }
  if (typeof value.decision !== "string" || !OUTCOME_SET.has(value.decision)) {
    push("INVALID_DECISION", "decision", `decision must be one of: ${KEY_DECISION_OUTCOMES.join(", ")}`);
  }
  if (typeof value.category !== "string" || !CATEGORY_PATTERN.test(value.category)) {
    push("INVALID_CATEGORY", "category", "category must be a lowercase structured identifier (1-64 chars)");
  } else if (value.decision === "deny" && value.category === KEY_DECISION_CATEGORIES.allowed) {
    push("INVALID_CATEGORY", "category", 'deny decisions cannot use category "allowed"');
  }
  if (!isValidRfc3339Timestamp(value.timestamp)) {
    push("INVALID_TIMESTAMP", "timestamp", "timestamp must be a valid RFC 3339 timestamp");
  }

  if (!isRecord(value.correlation)) {
    push("INVALID_CORRELATION", "correlation", "correlation must be a plain object");
  } else {
    if (hasOtherKeys(value.correlation, CORRELATION_KEY_SET)) {
      push("INVALID_CORRELATION", "correlation", `Only these fields are allowed: ${CORRELATION_KEYS.join(", ")}`);
    }
    if (!isNonEmptyString(value.correlation.requestId)) {
      push("INVALID_CORRELATION", "correlation.requestId", "correlation.requestId must be a non-empty string");
    }
    for (const field of ["eventId", "traceId", "spanId"] as const) {
      if (value.correlation[field] !== undefined && !isNonEmptyString(value.correlation[field])) {
        push("INVALID_CORRELATION", `correlation.${field}`, `correlation.${field} must be a non-empty string when provided`);
      }
    }
  }

  if (!isRecord(value.identity)) {
    push("INVALID_IDENTITY", "identity", "identity must be a plain object");
  } else {
    if (hasOtherKeys(value.identity, SAFE_IDENTITY_KEY_SET)) {
      push("INVALID_IDENTITY", "identity", `Only these fields are allowed: ${SAFE_IDENTITY_KEYS.join(", ")}`);
    }
    for (const field of SAFE_IDENTITY_STRING_KEYS) {
      if (value.identity[field] !== undefined && !isNonEmptyString(value.identity[field])) {
        push("INVALID_IDENTITY", `identity.${field}`, `identity.${field} must be a non-empty string when provided`);
      }
    }
    if (value.identity.keyRole !== undefined && (typeof value.identity.keyRole !== "string" || !ROLE_SET.has(value.identity.keyRole))) {
      push("INVALID_IDENTITY", "identity.keyRole", `identity.keyRole must be one of: ${KEY_DECISION_KEY_ROLES.join(", ")}`);
    }
    if (value.identity.scopes !== undefined) {
      if (!Array.isArray(value.identity.scopes)) {
        push("INVALID_IDENTITY", "identity.scopes", "identity.scopes must be an array of strings");
      } else {
        for (let i = 0; i < value.identity.scopes.length; i++) {
          if (!isNonEmptyString(value.identity.scopes[i])) {
            push("INVALID_IDENTITY", `identity.scopes[${i}]`, "identity.scopes entries must be non-empty strings");
            break;
          }
        }
      }
    }
  }

  if (value.metadata !== undefined && !isRecord(value.metadata)) {
    push("INVALID_METADATA", "metadata", "metadata must be a plain object when provided");
  }

  return issues.length > 0
    ? { valid: false, issues }
    : { valid: true, event: value as unknown as KeyDecisionEvent, issues: [] };
}

export const isValidKeyDecisionEvent = (value: unknown): value is KeyDecisionEvent => validateKeyDecisionEvent(value).valid;

export function assertValidKeyDecisionEvent(value: unknown): KeyDecisionEvent {
  const result = validateKeyDecisionEvent(value);
  if (!result.valid) throw new KeyDecisionEventError(result.issues);
  return result.event;
}

function pickOwn(
  source: Record<string, unknown>,
  keys: readonly string[],
  map: (value: unknown) => unknown = (value) => value
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = Object.prototype.propertyIsEnumerable.call(source, key) ? source[key] : undefined;
    if (value !== undefined) out[key] = map(value);
  }
  return out;
}

/**
 * Redacts credential material and raw auth headers using LogFn's existing
 * redaction pipeline plus key-decision rules, stripping non-schema fields from
 * root, correlation and identity. Never mutates input and validates the output.
 */
export function redactKeyDecisionEvent(
  event: KeyDecisionEvent,
  options: KeyDecisionRedactionOptions = {}
): KeyDecisionEvent {
  const keys = [...KEY_DECISION_REDACTION_KEYS, ...(options.keys ?? [])];
  const patterns = [...KEY_DECISION_REDACTION_PATTERNS, ...(options.patterns ?? [])];
  const replacement = options.replacement ?? REDACTED;

  if (!isRecord(event)) return assertValidKeyDecisionEvent(event);
  // Schema fields only, metadata last: the walk is bounded, so oversized metadata must not use up the other fields' budget.
  const projected = pickOwn(event, ROOT_KEYS);
  const scrubText = (value: unknown) => (typeof value === "string" ? scrubHeaderText(value, replacement) : value);
  if (isRecord(projected.correlation)) {
    projected.correlation = pickOwn(projected.correlation, CORRELATION_KEYS, scrubText);
  }
  // A scope such as `secrets:read` is a name, not a `key: value` pair, so its segments are redacted one by one.
  const splitScopes = new Set<number>();
  if (isRecord(projected.identity)) {
    const identity = pickOwn(projected.identity, SAFE_IDENTITY_KEYS, scrubText);
    if (Array.isArray(identity.scopes)) {
      identity.scopes = identity.scopes.map((scope: unknown, index) => {
        if (typeof scope !== "string" || !SCOPE_NAME.test(scope)) return scrubText(scope);
        splitScopes.add(index);
        return scope.split(":");
      });
    }
    projected.identity = identity;
  }
  // Auth headers first, on a bounded JSON-safe copy: the text rules below may replace a header's name or part of its value.
  if (isRecord(projected.metadata)) {
    projected.metadata = scrubHeaderValue(sanitizeValue(projected.metadata), replacement, keys, false);
  }

  const envelope = redactEvent(
    { ts: "1970-01-01T00:00:00.000Z", level: "info", msg: KEY_DECISION_EVENT_TYPE, name: KEY_DECISION_EVENT_TYPE, version: DEFAULT_VERSION, ctx: { event: projected } },
    { keys, patterns, replacement }
  );
  const redacted = (envelope.ctx as { event: Record<string, unknown> }).event;
  if (isRecord(redacted.identity) && Array.isArray(redacted.identity.scopes)) {
    redacted.identity.scopes = redacted.identity.scopes.map((scope: unknown, index) =>
      splitScopes.has(index) && Array.isArray(scope) ? scope.join(":") : scope
    );
  }
  return assertValidKeyDecisionEvent(redacted);
}

/** Builds, validates and redacts a KeyDecisionEvent. Throws KeyDecisionEventError on contract violations. */
export function createKeyDecisionEvent(
  input: KeyDecisionEventInput,
  options: KeyDecisionRedactionOptions = {}
): KeyDecisionEvent {
  if (!isRecord(input)) {
    throw new KeyDecisionEventError([{ code: "INVALID_EVENT", path: "", message: "Input must be a plain object" }]);
  }
  const timestamp =
    input.timestamp === undefined
      ? dateText(new Date())
      : isDateValue(input.timestamp)
        ? dateText(input.timestamp)
        : input.timestamp;

  const candidate: Record<string, unknown> = {
    version: input.version === undefined ? KEY_DECISION_EVENT_VERSION : input.version,
    eventType: input.eventType === undefined ? KEY_DECISION_EVENT_TYPE : input.eventType,
    stage: input.stage,
    decision: input.decision,
    category: input.category,
    timestamp,
    correlation: input.correlation,
    identity: input.identity ?? {},
  };
  if (input.metadata !== undefined) candidate.metadata = input.metadata;
  return redactKeyDecisionEvent(assertValidKeyDecisionEvent(candidate), options);
}

/** Wraps a KeyDecisionEvent in a redacted LogFn LogEvent for existing LogFn pipelines and sinks. */
export function toKeyDecisionLogEvent(
  event: KeyDecisionEvent,
  options: ToKeyDecisionLogEventOptions = {}
): LogEvent {
  const redacted = redactKeyDecisionEvent(assertValidKeyDecisionEvent(event), options.redaction);
  const rawTags = [
    "key_decision",
    `stage:${redacted.stage}`,
    `decision:${redacted.decision}`,
    ...(Array.isArray(options.tags) ? options.tags.filter((tag) => typeof tag === "string" && tag.length > 0) : []),
  ];
  const tags = Array.from(new Set(rawTags)).slice(0, MAX_TAGS);
  const logEvent: LogEvent = {
    ts: redacted.timestamp,
    level: options.level ?? (redacted.decision === "deny" ? "warn" : "info"),
    msg: KEY_DECISION_EVENT_TYPE,
    name: options.name ?? KEY_DECISION_EVENT_TYPE,
    version: DEFAULT_VERSION,
    requestId: redacted.correlation.requestId,
    tags,
  };
  if (redacted.correlation.traceId !== undefined) logEvent.traceId = redacted.correlation.traceId;
  if (redacted.correlation.spanId !== undefined) logEvent.spanId = redacted.correlation.spanId;
  if (redacted.identity.userId !== undefined) logEvent.userId = redacted.identity.userId;
  if (redacted.identity.tenantId !== undefined) logEvent.tenantId = redacted.identity.tenantId;

  const keys = [...KEY_DECISION_REDACTION_KEYS, ...(options.redaction?.keys ?? [])];
  const patterns = [...KEY_DECISION_REDACTION_PATTERNS, ...(options.redaction?.patterns ?? [])];
  const envelope = redactEvent(logEvent, { keys, patterns, replacement: options.redaction?.replacement ?? REDACTED });
  // Attached last: the payload is already redacted, and the envelope's rules would read its scopes as pairs.
  envelope.ctx = { keyDecision: redacted };
  if (!isValidLogEvent(envelope)) {
    throw new KeyDecisionEventError([{ code: "INVALID_EVENT", path: "", message: "name and level must form a valid LogEvent" }]);
  }
  return envelope;
}

/** Extracts and validates a KeyDecisionEvent carried inside a LogFn LogEvent. */
export function fromKeyDecisionLogEvent(logEvent: unknown): KeyDecisionValidationResult {
  if (!isValidLogEvent(logEvent)) {
    return { valid: false, issues: [{ code: "INVALID_EVENT", path: "", message: "Input is not a valid LogEvent" }] };
  }
  const payload = logEvent.ctx?.keyDecision;
  if (payload === undefined) {
    return { valid: false, issues: [{ code: "INVALID_EVENT", path: "ctx.keyDecision", message: "LogEvent does not contain ctx.keyDecision" }] };
  }
  return validateKeyDecisionEvent(payload);
}
