/**
 * Versioned key-decision event: one closed shape for the decisions AuthFn
 * (verify, request limit, quota) and SecFn (permission, IP) make about a key.
 *
 * The event holds no free text. Every string must match a strict pattern, so a
 * header, URL or serialized record is refused instead of searched for secrets.
 */

import type { LogEvent, LogLevel } from "./types.js";
import { DEFAULT_VERSION, LOG_LEVEL_VALUES } from "./types.js";
import { dateText, isDateValue, isRecord, redactEvent } from "./pipeline/redact.js";
import { OWN_BUDGET, isValidLogEvent } from "./validation.js";

export const KEY_DECISION_EVENT_TYPE = "logfn.key_decision";
export const KEY_DECISION_EVENT_VERSION = "1";

export const KEY_DECISION_STAGES = ["verify", "request_limit", "quota", "permission", "ip"] as const;
export type KeyDecisionStage = (typeof KEY_DECISION_STAGES)[number];

export const KEY_DECISION_OUTCOMES = ["allow", "deny"] as const;
export type KeyDecisionOutcome = (typeof KEY_DECISION_OUTCOMES)[number];

export const KEY_DECISION_KEY_ROLES = ["api_key", "root_key"] as const;
export type KeyDecisionKeyRole = (typeof KEY_DECISION_KEY_ROLES)[number];

/** Known categories. Producers may send other codes of the same form. */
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

const CORRELATION_IDS = ["requestId", "eventId", "traceId", "spanId"] as const;
const IDENTITY_IDS = [
  "tenantId", "installationId", "organizationId", "workspaceId", "projectId", "environmentId",
  "namespace", "keyId", "apiId", "userId", "actorId", "subjectId",
] as const;

export type KeyDecisionCorrelation = { requestId: string } & {
  [Id in Exclude<(typeof CORRELATION_IDS)[number], "requestId">]?: string;
};

export type KeyDecisionSafeIdentity = { [Id in (typeof IDENTITY_IDS)[number]]?: string } & {
  keyRole?: KeyDecisionKeyRole;
  scopes?: string[];
};

export interface KeyDecisionEvent {
  version: typeof KEY_DECISION_EVENT_VERSION;
  eventType: typeof KEY_DECISION_EVENT_TYPE;
  stage: KeyDecisionStage;
  decision: KeyDecisionOutcome;
  /** Lowercase code of at most 64 characters, such as `rate_limited` */
  category: string;
  /** UTC time, such as `2026-01-01T00:00:00.000Z` */
  timestamp: string;
  correlation: KeyDecisionCorrelation;
  identity: KeyDecisionSafeIdentity;
}

/** `version` and `eventType` are filled in, `timestamp` defaults to now and `identity` to `{}`. */
export type KeyDecisionEventInput = Pick<KeyDecisionEvent, "stage" | "decision" | "category" | "correlation"> &
  Partial<Pick<KeyDecisionEvent, "version" | "eventType" | "identity">> & { timestamp?: string | Date };

export type KeyDecisionIssueCode = "INVALID_EVENT" | "UNSUPPORTED_VERSION" | "UNEXPECTED_FIELD" | "INVALID_FIELD";

export interface KeyDecisionIssue {
  code: KeyDecisionIssueCode;
  /** Contract field, such as `identity.keyId`; empty for the event itself */
  path: string;
  message: string;
}

export type KeyDecisionValidationResult =
  | { valid: true; event: KeyDecisionEvent; issues: [] }
  | { valid: false; issues: KeyDecisionIssue[] };

export class KeyDecisionEventError extends Error {
  readonly issues: readonly KeyDecisionIssue[];

  constructor(issues: readonly KeyDecisionIssue[]) {
    super(`Invalid key-decision event: ${issues.map(({ path, message }) => (path ? `${path} ${message}` : message)).join("; ")}`);
    this.name = "KeyDecisionEventError";
    this.issues = issues;
  }
}

const CATEGORY = /^[a-z][a-z0-9_.-]{0,63}$/;
// 255 is AuthFn's id limit. No `:`, `/`, `=`, `@`, `%`, quote or whitespace, so no header, pair, URL or email fits.
const ID = /^[A-Za-z0-9_.-]{1,255}$/;
const SCOPE_NAME = "[A-Za-z0-9][A-Za-z0-9_.-]{0,63}";
// `*`, `name`, `owner:action` or `owner:*`. LogFn's general redaction, which sinkHttp always runs, turns
// `secrets:read` into `secrets:[redacted]`; that form is accepted, so the event stays readable after a sink.
const SCOPE = new RegExp(String.raw`^(?:\*|${SCOPE_NAME}(?::(?:\*|${SCOPE_NAME}|\[redacted\]))?)$`);
// `name:value` header text without a space: standard auth headers, `X-*` and names such as `Api-Key`
const HEADER_SCOPE =
  /^(?:(?:proxy-)?authorization|(?:set-)?cookie|apikey|x-[^:]*|[^:]*-(?:authenticate|auth|key|token|secret|session|signature|assertion|credentials?)):/i;
const MAX_SCOPES = 100;
const UTC_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?Z$/;

/** Shapes of known credentials that would otherwise pass as an id, code or scope */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  // Default key prefixes
  /(?<![A-Za-z0-9])(?:ak|rk|sk)_[A-Za-z0-9_-]{8}/,
  // AuthFn secrets with any prefix: `<prefix>_` and 24 random bytes in base64url. Ids are hex or UUIDs, never mixed case.
  /_(?=[A-Za-z0-9_-]{0,31}[A-Z])(?=[A-Za-z0-9_-]{0,31}[a-z])[A-Za-z0-9_-]{32}$/,
  // Compact JWTs after a prefix; holdsEncodedJson finds the other forms
  /[-_]eyJ[A-Za-z0-9_-]{12,}\./,
  // Google OAuth client secrets and Slack tokens, whose fixed parts read as words and numbers
  /(?<![A-Za-z0-9])(?:GOCSPX|xox[a-z])-[A-Za-z0-9_-]{10}/,
  // Long hex
  /[0-9a-fA-F]{40}/,
];

/** A run of 32 or more base64url characters with a capital, a lowercase letter and a digit */
const LONG_MIXED_RUN = /(?<![A-Za-z0-9_-])(?=[a-z0-9_-]*[A-Z])(?=[A-Z0-9_-]*[a-z])(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{32,}/g;
/** A word in one case or with a leading capital, a number, or a hex group such as those of a UUID */
const READABLE_PART = /^(?:[A-Z]?[a-z]+|[A-Z]+|[0-9a-f]+|[0-9A-F]+)$/;
/** Longest common mixed-case id: 28 characters (Firebase); KSUIDs, which Clerk uses, have 27. */
const MAX_OPAQUE_ID = 28;

/** Whether a long mixed run holds more than an id's worth of characters outside its readable parts and separators */
const holdsOpaqueSecret = (value: string): boolean =>
  (value.match(LONG_MIXED_RUN) ?? []).some(
    (run) => run.split(/[_-]/).filter((part) => !READABLE_PART.test(part)).join("").length > MAX_OPAQUE_ID
  );

/** Whether a part of the value is a base64url JSON object, such as a JWT header, also with leading whitespace */
const holdsEncodedJson = (value: string): boolean =>
  value.split(/[.:]/).some((part) => {
    const whole = part.slice(0, part.length - (part.length % 4));
    return /^[\w-]+$/.test(whole) && /^\s*\{\s*"/.test(atob(whole.replace(/-/g, "+").replace(/_/g, "/")));
  });

/**
 * A plain object: not a Map, class instance or object with inherited fields, whose content would be dropped unseen.
 * `isPrototypeOf` tells the Object.prototype of any realm from a custom prototype that itself has none.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || (Object.getPrototypeOf(prototype) === null && Object.prototype.hasOwnProperty.call(prototype, "isPrototypeOf"));
}

const oneOf = (allowed: readonly string[]) => (value: unknown) =>
  typeof value === "string" && allowed.includes(value) ? undefined : `must be one of: ${allowed.join(", ")}`;

const matching = (pattern: RegExp, description: string) => (value: unknown) => {
  if (typeof value !== "string" || !pattern.test(value)) return `must be ${description}`;
  const refused = CREDENTIAL_SHAPES.some((shape) => shape.test(value)) || holdsOpaqueSecret(value) || holdsEncodedJson(value);
  return refused ? "has the shape of a credential" : undefined;
};

const checkId = matching(ID, "1 to 255 letters, digits, `_`, `.` or `-`");
const checkCategory = matching(CATEGORY, "a lowercase code of 1 to 64 letters, digits, `_`, `.` or `-`");
const checkScope = matching(SCOPE, "`*`, a name, `owner:action` or `owner:*`");

function checkTimestamp(value: unknown): string | undefined {
  const seconds = typeof value === "string" ? UTC_TIMESTAMP.exec(value)?.[1] : undefined;
  const date = new Date(`${seconds}Z`);
  // An impossible date such as February 31 is invalid or rolls over to another day.
  const real = seconds !== undefined && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(seconds);
  return real ? undefined : "must be a UTC time such as 2026-01-01T00:00:00.000Z";
}

const EVENT_FIELDS = ["version", "eventType", "stage", "decision", "category", "timestamp", "correlation", "identity"] as const;

/** Checks a value; with `fill`, first adds the fields a producer may leave out. */
function inspect(value: unknown, fill: boolean): KeyDecisionValidationResult {
  const issues: KeyDecisionIssue[] = [];
  const refuse = (path: string, message: string, code: KeyDecisionIssueCode = "INVALID_FIELD") => void issues.push({ code, path, message });

  // Copies the own enumerable fields once, so an accessor cannot change a value after its check.
  const read = (source: unknown, path: string, fields: readonly string[]): Record<string, unknown> | undefined => {
    if (!isPlainRecord(source)) return void refuse(path, "must be a plain object", path ? "INVALID_FIELD" : "INVALID_EVENT");
    if (Object.keys(source).some((key) => !fields.includes(key))) {
      refuse(path, `accepts only these fields: ${fields.join(", ")}`, "UNEXPECTED_FIELD");
    }
    const copy: Record<string, unknown> = {};
    for (const field of fields) {
      const own = Object.prototype.propertyIsEnumerable.call(source, field) ? source[field] : undefined;
      if (own !== undefined) copy[field] = own;
    }
    return copy;
  };
  const check = (path: string, field: unknown, rule: (value: unknown) => string | undefined) => {
    const message = rule(field);
    if (message !== undefined) refuse(path, message);
  };

  const given = read(value, "", EVENT_FIELDS);
  if (given === undefined) return { valid: false, issues };
  const event: Record<string, unknown> = fill
    ? { version: KEY_DECISION_EVENT_VERSION, eventType: KEY_DECISION_EVENT_TYPE, timestamp: new Date(), identity: {}, ...given }
    : given;
  if (fill && isDateValue(event.timestamp)) event.timestamp = dateText(event.timestamp);
  if (event.version !== KEY_DECISION_EVENT_VERSION) refuse("version", `must be "${KEY_DECISION_EVENT_VERSION}"`, "UNSUPPORTED_VERSION");
  check("eventType", event.eventType, oneOf([KEY_DECISION_EVENT_TYPE]));
  check("stage", event.stage, oneOf(KEY_DECISION_STAGES));
  check("decision", event.decision, oneOf(KEY_DECISION_OUTCOMES));
  check("category", event.category, checkCategory);
  if (event.decision === "deny" && event.category === KEY_DECISION_CATEGORIES.allowed) refuse("category", "must not be `allowed` for a denial");
  check("timestamp", event.timestamp, checkTimestamp);

  const correlation = read(event.correlation, "correlation", CORRELATION_IDS);
  for (const id of CORRELATION_IDS) {
    if (correlation && (id === "requestId" || id in correlation)) check(`correlation.${id}`, correlation[id], checkId);
  }

  const identity = read(event.identity, "identity", [...IDENTITY_IDS, "keyRole", "scopes"]);
  if (identity) {
    for (const id of IDENTITY_IDS) if (id in identity) check(`identity.${id}`, identity[id], checkId);
    if ("keyRole" in identity) check("identity.keyRole", identity.keyRole, oneOf(KEY_DECISION_KEY_ROLES));
    if ("scopes" in identity) {
      const scopes = identity.scopes;
      const length: unknown = Array.isArray(scopes) ? scopes.length : undefined;
      if (!Array.isArray(scopes) || typeof length !== "number" || !(length >= 0 && length <= MAX_SCOPES)) {
        refuse("identity.scopes", `must be an array of at most ${MAX_SCOPES} scopes`);
      } else {
        // By own index, so no iterator, method or prototype of the array decides what is checked.
        const copy = Array.from({ length }, (_, index): unknown =>
          Object.prototype.hasOwnProperty.call(scopes, index) ? scopes[index] : undefined
        );
        copy.forEach((scope, index) => check(`identity.scopes[${index}]`, scope, checkScope));
        if (copy.some((scope) => typeof scope === "string" && HEADER_SCOPE.test(scope))) refuse("identity.scopes", "must not name an HTTP header");
        identity.scopes = copy;
      }
    }
  }

  if (issues.length > 0) return { valid: false, issues };
  return { valid: true, event: { ...event, correlation, identity } as unknown as KeyDecisionEvent, issues: [] };
}

/** An accessor or proxy may throw, with anything in its message, so such a value is refused without it. */
function guarded(run: () => KeyDecisionValidationResult): KeyDecisionValidationResult {
  try {
    return run();
  } catch {
    return { valid: false, issues: [{ code: "INVALID_EVENT", path: "", message: "could not be read" }] };
  }
}

/**
 * Validates an unknown value against the contract and returns a checked copy
 * that holds only contract fields. Issues name contract fields and never repeat
 * input, since a refused value or field name may hold a credential.
 */
export function validateKeyDecisionEvent(value: unknown): KeyDecisionValidationResult {
  return guarded(() => inspect(value, false));
}

function assertValid(value: unknown, fill: boolean): KeyDecisionEvent {
  const result = guarded(() => inspect(value, fill));
  if (!result.valid) throw new KeyDecisionEventError(result.issues);
  return result.event;
}

/** Builds a key-decision event. Throws KeyDecisionEventError when a field breaks the contract. */
export function createKeyDecisionEvent(input: KeyDecisionEventInput): KeyDecisionEvent {
  return assertValid(input, true);
}

/**
 * Wraps a key-decision event in a LogEvent, in `ctx.keyDecision`, and runs
 * LogFn's redaction on it. Throws KeyDecisionEventError on an invalid event or
 * option. Checked scopes are exempt here: they are names, not `key: value` text.
 */
export function toKeyDecisionLogEvent(event: KeyDecisionEvent, options: { name?: string; level?: LogLevel } = {}): LogEvent {
  const checked = assertValid(event, false);
  let name: string;
  let level: LogLevel;
  try {
    ({ name = KEY_DECISION_EVENT_TYPE, level = checked.decision === "deny" ? "warn" : "info" } = options);
  } catch {
    throw new KeyDecisionEventError([{ code: "INVALID_FIELD", path: "options", message: "could not be read" }]);
  }
  const nameIssue = checkId(name);
  if (nameIssue !== undefined) throw new KeyDecisionEventError([{ code: "INVALID_FIELD", path: "name", message: nameIssue }]);
  const levelIssue = oneOf(Object.keys(LOG_LEVEL_VALUES))(level);
  if (levelIssue !== undefined) throw new KeyDecisionEventError([{ code: "INVALID_FIELD", path: "level", message: levelIssue }]);

  const { requestId, traceId, spanId } = checked.correlation;
  const { userId, tenantId, scopes = [] } = checked.identity;
  return redactEvent(
    {
      ts: checked.timestamp,
      level,
      msg: KEY_DECISION_EVENT_TYPE,
      name,
      version: DEFAULT_VERSION,
      requestId,
      traceId,
      spanId,
      userId,
      tenantId,
      tags: ["key_decision", `stage:${checked.stage}`, `decision:${checked.decision}`],
      ctx: { keyDecision: checked },
    },
    { allowlist: scopes.map((_, index) => `keyDecision.identity.scopes[${index}]`) }
  );
}

/** Reads and validates the key-decision event inside a LogEvent. */
export function fromKeyDecisionLogEvent(logEvent: unknown): KeyDecisionValidationResult {
  return guarded(() => {
    // Reads each schema field once, so an accessor cannot change ctx after its check.
    const source = typeof logEvent === "object" && logEvent !== null ? (logEvent as Record<string, unknown>) : {};
    const copy: unknown = Object.fromEntries(Array.from(OWN_BUDGET, (field) => [field, source[field]]));
    return isValidLogEvent(copy)
      ? inspect(copy.ctx?.keyDecision, false)
      : { valid: false, issues: [{ code: "INVALID_EVENT", path: "", message: "must be a valid LogEvent" }] };
  });
}
