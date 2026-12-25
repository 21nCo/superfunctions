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
  redactEvent,
  setOwn,
} from "./pipeline/redact.js";
import { isValidLogEvent } from "./validation.js";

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

// Any letter case; the credential must hold a capital, digit or `=`, so "basic plan" prose is kept.
const BASIC_AUTH_CREDENTIAL =
  /(?<![A-Za-z0-9_-])[Bb][Aa][Ss][Ii][Cc][ \t]+(?=[A-Za-z0-9+/_-]*[A-Z0-9=])(?=[A-Za-z0-9+/_=-]{8,}(?![A-Za-z0-9+/_=-]))(?:[A-Za-z0-9+/_-]{4})*(?:[A-Za-z0-9+/_-]{4}|[A-Za-z0-9+/_-]{3}=|[A-Za-z0-9+/_-]{2}==)/g;
const API_KEY_SCHEME = /(?<![A-Za-z0-9_-])Api-?Key[ \t]+[A-Za-z0-9\-._~+/=]{6,}/gi;
const JWT_TOKEN = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/g;
const RAW_KEY_MATERIAL = /(?<![A-Za-z0-9_-])(?:ak|rk|sk)_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
// AuthFn secrets are `<prefix>_` plus 24 random bytes in base64url (32 characters), and the prefix is
// configurable. Mixed case is required, so prefixed ids (hex, UUID) and snake_case names are kept.
const PREFIXED_SECRET =
  /(?<![A-Za-z0-9_-])[A-Za-z][A-Za-z0-9_-]*_(?=[A-Za-z0-9_-]{0,31}[A-Z])(?=[A-Za-z0-9_-]{0,31}[a-z])[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g;
const RAW_AUTH_HEADER_LINE =
  /(?<![A-Za-z0-9_-])(?:(?:WWW|Proxy)-Authenticate|X-(?:[A-Za-z0-9-]+-)?Auth(?:-[A-Za-z0-9-]+)?|X-(?:[A-Za-z0-9-]+-)?(?:Key|Token|Secret))[ \t]*:[ \t]*[^ \t\r\n][^\r\n]*/gi;

/** Extra string patterns layered on top of LogFn's default credential rules */
export const KEY_DECISION_REDACTION_PATTERNS: readonly RegExp[] = [
  ...DEFAULT_PATTERNS,
  BASIC_AUTH_CREDENTIAL,
  API_KEY_SCHEME,
  JWT_TOKEN,
  RAW_KEY_MATERIAL,
  PREFIXED_SECRET,
  RAW_AUTH_HEADER_LINE,
];

const AUTH_HEADER_KEY_PATTERN =
  /^(?:(?:proxy[-_]?)?authorization|(?:set[-_]?)?cookie|www[-_]?authenticate|proxy[-_]?authenticate|(?:raw|auth)[-_]?headers?|x[-_]auth(?:$|[-_])|x[-_](?:.*[-_])?(?:auth|token|secret|key|cred|credential|credentials|session|session[-_]?id|sig|signature))$/i;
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
const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const hasOtherKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).some((key) => !allowed.has(key));
const normalizeHeaderKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const isAuthHeaderKey = (key: string, extraKeys: readonly string[]): boolean =>
  AUTH_HEADER_KEY_PATTERN.test(key) || isSensitiveKey(key, extraKeys);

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

function scrubHeaderValue(value: unknown, replacement: string, extraKeys: readonly string[], insideHeaderMap: boolean): unknown {
  if (Array.isArray(value)) {
    if (insideHeaderMap && value.length >= 2 && value.length % 2 === 0 && value.every((entry) => typeof entry === "string")) {
      const pairs: string[] = [];
      for (let i = 0; i < value.length; i += 2) {
        const name = value[i] as string;
        pairs.push(name, isAuthHeaderKey(name, extraKeys) ? replacement : (value[i + 1] as string));
      }
      return pairs;
    }
    return value.map((entry) =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string"
        ? [entry[0], isAuthHeaderKey(entry[0], extraKeys) ? replacement : scrubHeaderValue(entry[1], replacement, extraKeys, false)]
        : scrubHeaderValue(entry, replacement, extraKeys, false)
    );
  }
  if (!isRecord(value)) return value;
  // `{ name: "Authorization", value: "..." }` header records
  const namesAuthHeader = [value.name, value.key].some((name) => typeof name === "string" && isAuthHeaderKey(name, extraKeys));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    setOwn(
      out,
      key,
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
 * values or unexpected field names, since either may hold a credential.
 */
export function validateKeyDecisionEvent(value: unknown): KeyDecisionValidationResult {
  if (!isRecord(value)) {
    return { valid: false, issues: [{ code: "INVALID_EVENT", path: "", message: "Event must be a plain object" }] };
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
          if (!Object.prototype.hasOwnProperty.call(value.identity.scopes, i) || !isNonEmptyString(value.identity.scopes[i])) {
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

function pickOwn(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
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
  if (isRecord(projected.correlation)) projected.correlation = pickOwn(projected.correlation, CORRELATION_KEYS);
  if (isRecord(projected.identity)) projected.identity = pickOwn(projected.identity, SAFE_IDENTITY_KEYS);

  const envelope = redactEvent(
    { ts: "1970-01-01T00:00:00.000Z", level: "info", msg: KEY_DECISION_EVENT_TYPE, name: KEY_DECISION_EVENT_TYPE, version: DEFAULT_VERSION, ctx: { event: projected } },
    { keys, patterns, replacement }
  );
  const redacted = (envelope.ctx as { event: Record<string, unknown> }).event;
  if (isRecord(redacted.metadata)) redacted.metadata = scrubHeaderValue(redacted.metadata, replacement, keys, false);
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
    ctx: { keyDecision: redacted },
  };
  if (redacted.correlation.traceId !== undefined) logEvent.traceId = redacted.correlation.traceId;
  if (redacted.correlation.spanId !== undefined) logEvent.spanId = redacted.correlation.spanId;
  if (redacted.identity.userId !== undefined) logEvent.userId = redacted.identity.userId;
  if (redacted.identity.tenantId !== undefined) logEvent.tenantId = redacted.identity.tenantId;

  const keys = [...KEY_DECISION_REDACTION_KEYS, ...(options.redaction?.keys ?? [])];
  const patterns = [...KEY_DECISION_REDACTION_PATTERNS, ...(options.redaction?.patterns ?? [])];
  return redactEvent(logEvent, { keys, patterns, replacement: options.redaction?.replacement ?? REDACTED });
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
