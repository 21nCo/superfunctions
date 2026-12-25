import { SecFnValidationError } from "../errors.js";

// Key grants are dot-separated and belong to an owner. `matchesPermission` in
// `@secfn/server` is separate: it reads colon-separated role permissions, which
// have no owner and where a bare `*` allows everything.

/** What an owner gives a key: every permission of `owner` that `pattern` matches. */
export interface PermissionGrant {
  readonly owner: string;
  readonly pattern: string;
}

/** One concrete permission of one owner, as a service asks for it. */
export interface PermissionRequest {
  readonly owner: string;
  readonly permission: string;
}

/** The part of a grant or request that was refused. */
export type PermissionField = "owner" | "pattern" | "permission" | "grants" | "grant" | "request";

const WILDCARD = "*";
const MAX_LENGTH = 256;
const SEGMENT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Owners are opaque ids: printable, without whitespace or the wildcard.
const OWNER = /^[^\s*\p{C}]+$/u;

/**
 * Checks a permission pattern and returns it.
 *
 * A pattern is dot-separated segments, at most 256 characters in all. The
 * first segment is a name and each later one is a name or `*`; a name is 1-64
 * characters of `a-z`, `0-9`, `_` or `-`, starting with a letter or digit.
 * Each `*` stands for exactly one segment, so `a.*` matches `a.b` but not `a`,
 * `ab` or `a.b.c`. A pattern cannot start with `*`, so none covers everything
 * an owner has.
 *
 * Throws `SecFnValidationError` for anything else.
 */
export function parsePermissionPattern(pattern: unknown): string {
  return readSegments("pattern", pattern).join(".");
}

/**
 * True when the grant and the request name the same owner and the pattern
 * matches the permission. Owners are compared exactly and never by wildcard.
 *
 * Throws `SecFnValidationError` when either side is malformed, whether or not
 * the owners are the same.
 */
export function matchesPermissionGrant(grant: PermissionGrant, request: PermissionRequest): boolean {
  return matches(readGrant(grant), readRequest(request));
}

/**
 * True when at least one grant matches the request; no grants match nothing.
 *
 * Every grant is checked, so a malformed one throws `SecFnValidationError`
 * wherever it stands in the list.
 */
export function hasPermission(grants: readonly PermissionGrant[], request: PermissionRequest): boolean {
  if (!Array.isArray(grants)) throw invalid("grants", "must be an array");
  const wanted = readRequest(request);
  // Read own entries by index: an array's own iterator could skip a grant, and
  // its prototype could supply one for an empty slot.
  const checked = Array.from({ length: grants.length }, (_, index) =>
    readGrant(Object.hasOwn(grants, index) ? grants[index] : undefined));
  return checked.some((grant) => matches(grant, wanted));
}

interface OwnedSegments {
  owner: string;
  segments: string[];
}

function matches(grant: OwnedSegments, request: OwnedSegments): boolean {
  return grant.owner === request.owner &&
    grant.segments.length === request.segments.length &&
    grant.segments.every((segment, index) => segment === WILDCARD || segment === request.segments[index]);
}

function readGrant(grant: unknown): OwnedSegments {
  if (!isObject(grant)) throw invalid("grant", "must be an object");
  return { owner: readOwner(grant.owner), segments: readSegments("pattern", grant.pattern) };
}

function readRequest(request: unknown): OwnedSegments {
  if (!isObject(request)) throw invalid("request", "must be an object");
  return { owner: readOwner(request.owner), segments: readSegments("permission", request.permission) };
}

function readOwner(owner: unknown): string {
  if (typeof owner !== "string" || owner.length > MAX_LENGTH || !OWNER.test(owner)) {
    throw invalid("owner", `must be 1-${MAX_LENGTH} printable characters without whitespace or "*"`);
  }
  return owner;
}

function readSegments(field: "pattern" | "permission", value: unknown): string[] {
  if (typeof value !== "string" || value.length > MAX_LENGTH) {
    throw invalid(field, `must be a string of 1-${MAX_LENGTH} characters`);
  }
  const segments = value.split(".");
  const wildcards = field === "pattern";
  if (!segments.every((segment, index) => SEGMENT.test(segment) || (wildcards && index > 0 && segment === WILDCARD))) {
    throw invalid(field, wildcards
      ? 'must be dot-separated names, with "*" only as a whole segment after the first'
      : "must be dot-separated names without wildcards");
  }
  return segments;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Names the field and the rule, never the value: a policy may be protected.
function invalid(field: PermissionField, rule: string): SecFnValidationError {
  return new SecFnValidationError(`Permission ${field} ${rule}`, { field });
}
