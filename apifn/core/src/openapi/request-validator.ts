import { readHeaderMap } from "../header-map.js";
import type {
  OpenAPIDocument,
  OperationObject,
  MediaTypeObject,
  ParameterObject,
  PathItemObject,
  SchemaObject,
  ValidationError,
} from "../types.js";
import { parseOpenAPI } from "./parse.js";
import { type OpenAPIValidationOptions, validateAndDereferenceOpenAPI } from "./validate.js";

export type OpenAPIParameterLocation = "path" | "query" | "header" | "cookie";

export type OpenAPIValidationIssueCode =
  | "route_not_found"
  | "method_not_allowed"
  | "missing_parameter"
  | "invalid_parameter"
  | "invalid_request";

export interface OpenAPIRequestValidationIssue {
  code: OpenAPIValidationIssueCode;
  location: OpenAPIParameterLocation | "route" | "method" | "request";
  name?: string;
  path?: string;
  message: string;
}

export interface OpenAPIMatchedOperation {
  method: string;
  pathTemplate: string;
  operationId?: string;
  operation: OperationObject;
}

export interface OpenAPIValidatedParameters {
  path: Record<string, unknown>;
  query: Record<string, unknown>;
  header: Record<string, unknown>;
  cookie: Record<string, unknown>;
}

export interface OpenAPIValidRequestResult {
  valid: true;
  matched: OpenAPIMatchedOperation;
  parameters: OpenAPIValidatedParameters;
}

export interface OpenAPIInvalidRouteResult {
  valid: false;
  code: "route_not_found";
  status: 404;
  path: string;
  method: string;
  issues: readonly OpenAPIRequestValidationIssue[];
}

export interface OpenAPIInvalidMethodResult {
  valid: false;
  code: "method_not_allowed";
  status: 405;
  path: string;
  pathTemplate: string;
  method: string;
  allowedMethods: readonly string[];
  issues: readonly OpenAPIRequestValidationIssue[];
}

export interface OpenAPIInvalidParametersResult {
  valid: false;
  code: "invalid_parameters";
  status: 400;
  matched: OpenAPIMatchedOperation;
  issues: readonly OpenAPIRequestValidationIssue[];
}

export interface OpenAPIInvalidRequestResult {
  valid: false;
  code: "invalid_request";
  status: 400;
  issues: readonly OpenAPIRequestValidationIssue[];
}

export type OpenAPIRequestValidationFailure =
  | OpenAPIInvalidRouteResult
  | OpenAPIInvalidMethodResult
  | OpenAPIInvalidParametersResult
  | OpenAPIInvalidRequestResult;

export type OpenAPIRequestValidationResult =
  | OpenAPIValidRequestResult
  | OpenAPIRequestValidationFailure;

export interface OpenAPIRequestInput {
  method: string;
  url?: string;
  path?: string;
  query?: URLSearchParams | Record<string, string | readonly string[] | undefined>;
  headers?:
    | Headers
    | ReadonlyArray<readonly [string, string]>
    | ReadonlyMap<string, string>
    | Record<string, string | undefined>;
}

export interface OpenAPIRequestValidatorOptions extends OpenAPIValidationOptions {
  /** Optional mount prefix stripped from incoming request paths before matching OpenAPI paths. */
  basePath?: string;
}

export interface OpenAPIRequestValidator {
  readonly document: OpenAPIDocument;
  validate(request: Request | OpenAPIRequestInput): OpenAPIRequestValidationResult;
}

export interface SchemaValueIssue {
  path?: string;
  message: string;
}

export class OpenAPIRequestValidatorContractError extends Error {
  readonly errors: readonly ValidationError[];

  constructor(message: string, errors: readonly ValidationError[] = []) {
    super(message);
    this.name = "OpenAPIRequestValidatorContractError";
    this.errors = errors;
  }
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const METHOD_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const EXACT_DEC_RE = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const UNRESERVED_BYTE_RE = /^[A-Za-z0-9\-._~]$/;
const PCHAR_NO_PCT_RE = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]$/;
const IGNORED_HEADER_PARAMETERS = new Set(["accept", "content-type", "authorization"]);
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = (2n ** 63n) - 1n;
const MAX_SAFE_INT_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_INT_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SCHEMA_DEPTH = 64;
const MAX_UNIQUE_ITEMS_WORK = 50_000;
const MAX_UNIQUE_ITEMS_CHARS = 500_000;
const MAX_COERCION_BRANCHES = 32;

type CompiledSegment =
  | { kind: "static"; literal: string }
  | { kind: "param"; name: string }
  | { kind: "partial"; literals: string[]; names: string[]; staticLength: number };

type SupportedParameterObject = ParameterObject & { in: OpenAPIParameterLocation };

interface ExplodedObjectPlan {
  kind: "closed" | "pattern" | "open";
  declaredKeys: Set<string>;
  patternRes: RegExp[];
  otherExactKeys: Set<string>;
  otherDeepObjectNames: string[];
}

interface CompiledOperation {
  matched: OpenAPIMatchedOperation;
  parameters: SupportedParameterObject[];
  explodedPlans: Map<SupportedParameterObject, ExplodedObjectPlan>;
}

interface CompiledRoute {
  pathTemplate: string;
  segments: CompiledSegment[];
  paramNames: string[];
  staticCount: number;
  staticLength: number;
  order: number;
  operations: Map<string, CompiledOperation>;
  allowedMethods: string[];
}

function setDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isIgnoredHeaderParameter(name: string): boolean {
  return IGNORED_HEADER_PARAMETERS.has(name.replace(/[A-Z]/g, (c) => c.toLowerCase()));
}

/** Normalizes a path segment per RFC 3986: decodes unreserved %XX, uppercases reserved %XX (keeping %2F encoded), and percent-encodes non-ASCII/non-pchar literals. */
function normalizePathSegment(segment: string): string {
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === "%" && i + 2 < segment.length && /^[0-9a-fA-F]{2}$/.test(segment.slice(i + 1, i + 3))) {
      const hex = segment.slice(i + 1, i + 3).toUpperCase();
      const byte = parseInt(hex, 16);
      const decoded = byte < 0x80 ? String.fromCharCode(byte) : "";
      out += decoded && UNRESERVED_BYTE_RE.test(decoded) ? decoded : `%${hex}`;
      i += 3;
      continue;
    }
    const cp = segment.codePointAt(i)!;
    const char = String.fromCodePoint(cp);
    i += char.length;
    if (char === "%" || PCHAR_NO_PCT_RE.test(char)) {
      out += char;
    } else {
      try {
        out += encodeURIComponent(char);
      } catch {
        out += char;
      }
    }
  }
  return out;
}

function normalizeBasePath(basePath?: string): string {
  if (!basePath) return "";
  if (CONTROL_CHAR_RE.test(basePath) || !basePath.startsWith("/")) {
    throw new OpenAPIRequestValidatorContractError(`Invalid basePath '${basePath}': must start with '/'`);
  }
  const trimmed = basePath.length > 1 ? basePath.replace(/\/+$/, "") : basePath;
  if (trimmed === "/") return "";
  return `/${splitPathSegments(trimmed).map(normalizePathSegment).join("/")}`;
}

function splitPathSegments(pathname: string): string[] {
  return pathname === "/" ? [] : pathname.slice(1).split("/");
}

function compileSegment(segment: string, pathTemplate: string, seenParams: Set<string>): CompiledSegment {
  if (!segment.includes("{") && !segment.includes("}")) {
    return { kind: "static", literal: normalizePathSegment(segment) };
  }

  let cursor = 0;
  const names: string[] = [];
  const rawLiterals: string[] = [""];

  while (cursor < segment.length) {
    const open = segment.indexOf("{", cursor);
    const closeBeforeOpen = segment.indexOf("}", cursor);
    if (closeBeforeOpen !== -1 && (open === -1 || closeBeforeOpen < open)) {
      throw new OpenAPIRequestValidatorContractError(
        `Malformed path template '${pathTemplate}': unexpected '}'`,
      );
    }
    if (open === -1) {
      rawLiterals[names.length] += segment.slice(cursor);
      break;
    }
    if (open > cursor) {
      rawLiterals[names.length] += segment.slice(cursor, open);
    } else if (names.length > 0) {
      throw new OpenAPIRequestValidatorContractError(
        `Malformed path template '${pathTemplate}': adjacent path parameters need a literal between them`,
      );
    }
    const close = segment.indexOf("}", open + 1);
    if (close === -1) {
      throw new OpenAPIRequestValidatorContractError(
        `Malformed path template '${pathTemplate}': unclosed '{'`,
      );
    }
    const name = segment.slice(open + 1, close);
    if (!name || name.includes("{") || name.includes("/")) {
      throw new OpenAPIRequestValidatorContractError(
        `Malformed path template '${pathTemplate}': invalid parameter '{${name}}'`,
      );
    }
    if (seenParams.has(name)) {
      throw new OpenAPIRequestValidatorContractError(
        `Malformed path template '${pathTemplate}': duplicate path parameter '${name}'`,
      );
    }
    seenParams.add(name);
    names.push(name);
    rawLiterals.push("");
    cursor = close + 1;
  }

  const literals = rawLiterals.map(normalizePathSegment);
  const staticLength = literals.reduce((sum, lit) => sum + lit.length, 0);
  if (names.length === 1 && staticLength === 0) {
    return { kind: "param", name: names[0]! };
  }
  return { kind: "partial", literals, names, staticLength };
}

/** Matches a partial segment left to right without backtracking, so the work is linear in the segment length. */
function matchPartialSegment(segment: Extract<CompiledSegment, { kind: "partial" }>, actual: string): string[] | null {
  const { literals, names } = segment;
  const head = literals[0]!;
  const tail = literals[names.length]!;
  if (actual.length < segment.staticLength + names.length || !actual.startsWith(head) || !actual.endsWith(tail)) {
    return null;
  }
  const end = actual.length - tail.length;
  const values: string[] = [];
  let pos = head.length;
  for (let i = 1; i < names.length; i += 1) {
    const next = actual.indexOf(literals[i]!, pos + 1);
    if (next === -1 || next >= end) return null;
    values.push(actual.slice(pos, next));
    pos = next + literals[i]!.length;
  }
  if (pos >= end) return null;
  values.push(actual.slice(pos, end));
  return values;
}

function segmentRank(segment: CompiledSegment): number {
  return segment.kind === "static" ? 2 : segment.kind === "partial" ? 1 : 0;
}

function compareRoutes(a: CompiledRoute, b: CompiledRoute): number {
  const shared = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < shared; i += 1) {
    const sa = a.segments[i]!;
    const sb = b.segments[i]!;
    const rankDiff = segmentRank(sb) - segmentRank(sa);
    if (rankDiff !== 0) return rankDiff;
    if (sa.kind === "partial" && sb.kind === "partial" && sb.staticLength !== sa.staticLength) {
      return sb.staticLength - sa.staticLength;
    }
  }
  if (b.staticCount !== a.staticCount) return b.staticCount - a.staticCount;
  if (b.staticLength !== a.staticLength) return b.staticLength - a.staticLength;
  return a.order - b.order;
}

function mergeParameters(
  pathParams: PathItemObject["parameters"],
  opParams: OperationObject["parameters"],
): SupportedParameterObject[] {
  const merged = new Map<string, SupportedParameterObject>();
  const add = (list?: Array<ParameterObject | { $ref: string }>) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || "$ref" in entry) continue;
      if (entry.in !== "path" && entry.in !== "query" && entry.in !== "header" && entry.in !== "cookie") continue;
      if (entry.in === "header" && isIgnoredHeaderParameter(entry.name)) continue;
      const supported: SupportedParameterObject = { ...entry, in: entry.in };
      const key = `${supported.in}:${supported.in === "header" ? supported.name.toLowerCase() : supported.name}`;
      merged.set(key, supported);
    }
  };
  add(pathParams);
  add(opParams);
  return [...merged.values()];
}

function compileRoutes(document: OpenAPIDocument): CompiledRoute[] {
  const routes: CompiledRoute[] = [];
  let order = 0;

  for (const [pathTemplate, pathItem] of Object.entries(document.paths ?? {})) {
    if (pathTemplate.startsWith("x-") || !pathItem || typeof pathItem !== "object") continue;
    if (!pathTemplate.startsWith("/")) {
      throw new OpenAPIRequestValidatorContractError(
        `Invalid OpenAPI path '${pathTemplate}': paths must start with '/'`,
      );
    }
    const operations = new Map<string, CompiledOperation>();
    for (const methodKey of HTTP_METHODS) {
      const operation = pathItem[methodKey];
      if (!operation || typeof operation !== "object") continue;
      const method = methodKey.toUpperCase();
      const parameters = mergeParameters(pathItem.parameters, operation.parameters);
      const explodedPlans = compileOperationParameters(parameters, pathTemplate);
      operations.set(method, {
        matched: { method, pathTemplate, operationId: operation.operationId, operation },
        parameters,
        explodedPlans,
      });
    }
    if (operations.size === 0) continue;

    const seenParams = new Set<string>();
    const segments = splitPathSegments(pathTemplate).map((segment) =>
      compileSegment(segment, pathTemplate, seenParams),
    );
    let staticCount = 0;
    let staticLength = 0;
    for (const segment of segments) {
      if (segment.kind === "static") {
        staticCount += 1;
        staticLength += segment.literal.length;
      } else if (segment.kind === "partial") {
        staticLength += segment.staticLength;
      }
    }
    routes.push({
      pathTemplate,
      segments,
      paramNames: [...seenParams],
      staticCount,
      staticLength,
      order: order++,
      operations,
      allowedMethods: [...operations.keys()],
    });
  }

  routes.sort(compareRoutes);
  return routes;
}

function matchRoute(
  routes: readonly CompiledRoute[],
  pathname: string,
): { route: CompiledRoute; rawParams: Map<string, string> } | null {
  const segments = splitPathSegments(pathname);
  const normalizedSegments = segments.map(normalizePathSegment);
  for (const route of routes) {
    if (route.segments.length !== segments.length) continue;
    const rawParams = new Map<string, string>();
    let matched = true;
    for (let i = 0; i < segments.length; i += 1) {
      const expected = route.segments[i]!;
      const raw = segments[i]!;
      const normalized = normalizedSegments[i]!;
      if (expected.kind === "static") {
        if (normalized !== expected.literal) {
          matched = false;
          break;
        }
      } else if (expected.kind === "param") {
        if (raw.length === 0) {
          matched = false;
          break;
        }
        rawParams.set(expected.name, raw);
      } else {
        const result = matchPartialSegment(expected, normalized);
        if (!result) {
          matched = false;
          break;
        }
        for (let j = 0; j < expected.names.length; j += 1) {
          rawParams.set(expected.names[j]!, result[j]!);
        }
      }
    }
    if (matched) return { route, rawParams };
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function compareBigIntToNumber(bi: bigint, num: number): -1 | 0 | 1 {
  if (Number.isInteger(num)) {
    const nb = BigInt(num);
    return bi < nb ? -1 : bi > nb ? 1 : 0;
  }
  const floor = BigInt(Math.floor(num));
  return bi <= floor ? -1 : 1;
}

function cmpNumeric(value: number | bigint, bound: number): number {
  return typeof value === "bigint" ? compareBigIntToNumber(value, bound) : value < bound ? -1 : value > bound ? 1 : 0;
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "bigint" && typeof b === "number") return Number.isFinite(b) && compareBigIntToNumber(a, b) === 0;
  if (typeof a === "number" && typeof b === "bigint") return Number.isFinite(a) && compareBigIntToNumber(b, a) === 0;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonDeepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) => Object.hasOwn(b, k) && jsonDeepEqual(Reflect.get(a, k), Reflect.get(b, k)),
    );
  }
  return false;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day <= daysInMonth;
}

function isValidIPv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidIPv6(value: string): boolean {
  const zones = value.split("::");
  if (zones.length > 2) return false;
  const parseGroup = (part: string) => (part === "" ? [] : part.split(":"));
  const left = parseGroup(zones[0]!);
  const right = zones.length === 2 ? parseGroup(zones[1]!) : [];
  let ipv4Groups = 0;
  const tailSide = zones.length === 2 ? right : left;
  if (tailSide.length > 0 && tailSide[tailSide.length - 1]!.includes(".")) {
    const last = tailSide.pop()!;
    if (!isValidIPv4(last)) return false;
    ipv4Groups = 2;
  }
  const validHex = (group: string) => /^[0-9a-fA-F]{1,4}$/.test(group);
  if (!left.every(validHex) || !right.every(validHex)) return false;
  const total = left.length + right.length + ipv4Groups;
  return zones.length === 2 ? total < 8 : total === 8;
}

function checkFormat(value: unknown, format: string): string | null {
  if (typeof value === "number") {
    if (format === "int32" && (!Number.isInteger(value) || value < -2147483648 || value > 2147483647)) {
      return "Value must be a 32-bit signed integer";
    }
    if (format === "int64" && (!Number.isInteger(value) || !Number.isSafeInteger(value))) {
      return "Value must be a valid 64-bit integer";
    }
    return null;
  }
  if (typeof value === "bigint") {
    if (format === "int32" && (value < -2147483648n || value > 2147483647n)) {
      return "Value must be a 32-bit signed integer";
    }
    if (format === "int64" && (value < INT64_MIN || value > INT64_MAX)) {
      return "Value must be a valid 64-bit integer";
    }
    return null;
  }
  if (typeof value !== "string") return null;

  switch (format) {
    case "uuid":
      return UUID_RE.test(value) ? null : "Value must be a valid UUID";
    case "email": {
      const at = value.indexOf("@");
      const domain = at > 0 ? value.slice(at + 1) : "";
      const ok =
        value.length <= 254 &&
        at > 0 &&
        value.indexOf("@", at + 1) === -1 &&
        !/\s/.test(value) &&
        domain.includes(".") &&
        !domain.startsWith(".") &&
        !domain.endsWith(".") &&
        !domain.includes("..");
      return ok ? null : "Value must be a valid email address";
    }
    case "date": {
      const m = DATE_RE.exec(value);
      return m && isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))
        ? null
        : "Value must be a valid RFC 3339 date";
    }
    case "date-time": {
      const m = DATE_TIME_RE.exec(value);
      if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
        return "Value must be a valid RFC 3339 date-time";
      }
      const hour = Number(m[4]);
      const minute = Number(m[5]);
      const second = Number(m[6]);
      const tz = m[7]!;
      const tzOk =
        tz === "Z" ||
        tz === "z" ||
        (Number(tz.slice(1, 3)) <= 23 && Number(tz.slice(4, 6)) <= 59);
      return hour <= 23 && minute <= 59 && second <= 60 && tzOk
        ? null
        : "Value must be a valid RFC 3339 date-time";
    }
    case "uri":
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || /\s/.test(value)) {
        return "Value must be a valid URI";
      }
      try {
        new URL(value);
        return null;
      } catch {
        return "Value must be a valid URI";
      }
    case "ipv4":
      return isValidIPv4(value) ? null : "Value must be a valid IPv4 address";
    case "ipv6":
      return isValidIPv6(value) ? null : "Value must be a valid IPv6 address";
    default:
      return null;
  }
}

function toDecimalParts(value: number | bigint): { mantissa: bigint; exp10: number } | null {
  if (typeof value === "bigint") return { mantissa: value, exp10: 0 };
  if (!Number.isFinite(value)) return null;
  if (value === 0) return { mantissa: 0n, exp10: 0 };
  const m = EXACT_DEC_RE.exec(String(value));
  if (!m) return null;
  const sign = m[1] === "-" ? "-" : "";
  const intPart = m[2]!;
  const fracPart = m[3] ?? "";
  const exp = m[4] ? Number(m[4]) : 0;
  return { mantissa: BigInt(`${sign}${intPart}${fracPart}`), exp10: exp - fracPart.length };
}

function isMultipleOf(value: number | bigint, divisor: number): boolean {
  if (!(divisor > 0) || !Number.isFinite(divisor)) return false;
  const v = toDecimalParts(value);
  const d = toDecimalParts(divisor);
  if (!v || !d || d.mantissa === 0n) return false;
  if (v.mantissa === 0n) return true;
  const diff = v.exp10 - d.exp10;
  if (diff >= 0) {
    return (v.mantissa * (10n ** BigInt(diff))) % d.mantissa === 0n;
  }
  const shift = -diff;
  const absMv = v.mantissa < 0n ? -v.mantissa : v.mantissa;
  if (shift > absMv.toString().length) return false;
  return absMv % (d.mantissa * (10n ** BigInt(shift))) === 0n;
}

function parseExactInteger(raw: string): bigint | null {
  if (raw.length > 400) return null;
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!m) return null;
  const sign = m[1] === "-" ? "-" : "";
  const intPart = m[2] ?? "";
  const fracPart = (m[3] ?? m[4] ?? "").replace(/0+$/, "");
  const exp = m[5] ? Number(m[5]) : 0;
  if (!Number.isSafeInteger(exp)) return null;
  const effectiveExp = exp - fracPart.length;
  if (effectiveExp < 0) return null;
  const digits = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (digits.length === 0) return 0n;
  if (digits.length + effectiveExp > 400) return null;
  return BigInt(`${sign}${digits}${"0".repeat(effectiveExp)}`);
}

function canonicalKey(value: unknown, budget: { steps: number; chars: number }): string | null {
  budget.steps += 1;
  if (budget.steps > MAX_UNIQUE_ITEMS_WORK || budget.chars > MAX_UNIQUE_ITEMS_CHARS) return null;
  let out: string;
  if (value === null) out = "null";
  else if (typeof value === "boolean") out = value ? "true" : "false";
  else if (typeof value === "number") out = `n:${Object.is(value, -0) ? "0" : String(value)}`;
  else if (typeof value === "bigint") out = `n:${value.toString()}`;
  else if (typeof value === "string") out = `s:${JSON.stringify(value)}`;
  else if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const key = canonicalKey(item, budget);
      if (key === null) return null;
      parts.push(key);
    }
    out = `[${parts.join(",")}]`;
  } else if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const key = canonicalKey(Reflect.get(value, k), budget);
      if (key === null) return null;
      parts.push(`${JSON.stringify(k)}:${key}`);
    }
    out = `{${parts.join(",")}}`;
  } else {
    out = `u:${String(value)}`;
  }
  budget.chars += out.length;
  return budget.chars > MAX_UNIQUE_ITEMS_CHARS ? null : out;
}

function actualJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "bigint") return "integer";
  return typeof value;
}

function hasInt64Format(schema: SchemaObject | boolean, depth = 0): boolean {
  if (!schema || typeof schema !== "object" || depth > 8) return false;
  if (schema.format === "int64") return true;
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.some((sub) => hasInt64Format(sub as SchemaObject | boolean, depth + 1));
  }
  return false;
}

function matchesSchemaType(value: unknown, expected: string, allowInt64 = false): boolean {
  if (expected === "integer") {
    if (typeof value === "number") return Number.isSafeInteger(value);
    if (typeof value === "bigint") return allowInt64;
    return false;
  }
  if (expected === "number") {
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value === "bigint") return allowInt64;
    return false;
  }
  if (expected === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  return actualJsonType(value) === expected;
}

function testPattern(pattern: string, value: string): boolean | null {
  try {
    return new RegExp(pattern, "u").test(value);
  } catch {
    return null;
  }
}

export function validateSchemaValue(
  value: unknown,
  schema: SchemaObject | boolean,
  path = "",
  depth = 0,
): SchemaValueIssue[] {
  const issues: SchemaValueIssue[] = [];
  const state = { int64Accepted: false };
  collectSchemaIssues(value, schema, path, depth, issues, false, state);
  if (typeof value === "bigint" && issues.length === 0 && !state.int64Accepted) {
    issues.push(path ? { path, message: "Integer value is outside the exactly representable range" } : { message: "Integer value is outside the exactly representable range" });
  }
  return issues;
}

function schemaAcceptsWithState(
  value: unknown,
  schema: unknown,
  path: string,
  depth: number,
  allowInt64: boolean,
): { ok: boolean; int64Accepted: boolean } {
  const subIssues: SchemaValueIssue[] = [];
  const subState = { int64Accepted: false };
  collectSchemaIssues(value, schema as SchemaObject | boolean, path, depth, subIssues, allowInt64, subState);
  const ok = subIssues.length === 0 && (typeof value !== "bigint" || allowInt64 || subState.int64Accepted);
  return { ok, int64Accepted: subState.int64Accepted };
}

function schemaAccepts(value: unknown, schema: unknown, path: string, depth: number, allowInt64 = false): boolean {
  return schemaAcceptsWithState(value, schema, path, depth, allowInt64).ok;
}

/** Appends issues to one shared list, so nested results never pass through a spread call. */
function collectSchemaIssues(
  value: unknown,
  schema: SchemaObject | boolean,
  path: string,
  depth: number,
  issues: SchemaValueIssue[],
  allowInt64 = false,
  state = { int64Accepted: false },
): void {
  const push = (message: string, subPath = path) => {
    issues.push(subPath ? { path: subPath, message } : { message });
  };
  if (depth > MAX_SCHEMA_DEPTH) {
    push("Schema validation exceeded maximum depth");
    return;
  }
  if (typeof schema === "boolean") {
    if (!schema) push("Value is disallowed by schema");
    return;
  }
  if (!schema || typeof schema !== "object") return;
  const effectiveInt64 = allowInt64 || hasInt64Format(schema);
  const sameValueChild = (childSchema: unknown) =>
    collectSchemaIssues(value, childSchema as SchemaObject | boolean, path, depth + 1, issues, effectiveInt64, state);
  const child = (childValue: unknown, childSchema: unknown, childPath: string) => {
    const startLen = issues.length;
    const childState = { int64Accepted: false };
    collectSchemaIssues(childValue, childSchema as SchemaObject | boolean, childPath, depth + 1, issues, false, childState);
    if (typeof childValue === "bigint" && issues.length === startLen && !childState.int64Accepted) {
      push("Integer value is outside the exactly representable range", childPath);
    }
  };

  const types = Array.isArray(schema.type)
    ? schema.type.filter((t): t is string => typeof t === "string")
    : typeof schema.type === "string"
      ? [schema.type]
      : [];

  if (types.length > 0 && !types.some((t) => matchesSchemaType(value, t, effectiveInt64))) {
    const unsafeInteger =
      (types.includes("integer") || types.includes("number")) &&
      (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value)));
    push(
      unsafeInteger
        ? "Integer value is outside the exactly representable range"
        : `Expected type ${types.join(" | ")}, received ${actualJsonType(value)}`,
    );
    return;
  }

  if (Object.hasOwn(schema, "const") && !jsonDeepEqual(value, schema.const)) {
    push(`Value must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => jsonDeepEqual(value, entry))) {
    push(`Value must be one of ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      push(`String length must be at least ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      push(`String length must be at most ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string") {
      const matched = testPattern(schema.pattern, value);
      if (matched === null) push(`Invalid schema pattern '${schema.pattern}'`);
      else if (!matched) push(`String does not match pattern '${schema.pattern}'`);
    }
  }

  if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "bigint") {
    if (typeof schema.minimum === "number") {
      const cmp = cmpNumeric(value, schema.minimum);
      if (schema.exclusiveMinimum === true ? cmp <= 0 : cmp < 0) {
        push(`Value must be ${schema.exclusiveMinimum === true ? "greater than" : "at least"} ${schema.minimum}`);
      }
    }
    if (typeof schema.exclusiveMinimum === "number" && cmpNumeric(value, schema.exclusiveMinimum) <= 0) {
      push(`Value must be greater than ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.maximum === "number") {
      const cmp = cmpNumeric(value, schema.maximum);
      if (schema.exclusiveMaximum === true ? cmp >= 0 : cmp > 0) {
        push(`Value must be ${schema.exclusiveMaximum === true ? "less than" : "at most"} ${schema.maximum}`);
      }
    }
    if (typeof schema.exclusiveMaximum === "number" && cmpNumeric(value, schema.exclusiveMaximum) >= 0) {
      push(`Value must be less than ${schema.exclusiveMaximum}`);
    }
    if (typeof schema.multipleOf === "number" && !isMultipleOf(value, schema.multipleOf)) {
      push(`Value must be a multiple of ${schema.multipleOf}`);
    }
  }

  if (typeof schema.format === "string") {
    const formatError = checkFormat(value, schema.format);
    if (formatError) push(formatError);
    else if (schema.format === "int64" && typeof value === "bigint") state.int64Accepted = true;
  }

  if (Array.isArray(value)) {
    const overMaxItems = typeof schema.maxItems === "number" && value.length > schema.maxItems;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      push(`Array must contain at least ${schema.minItems} item(s)`);
    }
    if (overMaxItems) {
      push(`Array must contain at most ${schema.maxItems} item(s)`);
    }
    if (schema.uniqueItems === true && !overMaxItems) {
      const seen = new Set<string>();
      const budget = { steps: 0, chars: 0 };
      for (let i = 0; i < value.length; i += 1) {
        const key = canonicalKey(value[i], budget);
        if (key === null) {
          push("Array uniqueness validation exceeded supported work budget");
          break;
        }
        if (seen.has(key)) {
          push("Array items must be unique");
          break;
        }
        seen.add(key);
      }
    }
    const prefixItems = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
    for (let i = 0; i < value.length; i += 1) {
      const itemSchema = i < prefixItems.length ? prefixItems[i] : schema.items;
      if (itemSchema !== undefined) child(value[i], itemSchema, path ? `${path}[${i}]` : `[${i}]`);
    }
    if (schema.contains !== undefined) {
      let count = 0;
      for (let i = 0; i < value.length; i += 1) {
        if (schemaAccepts(value[i], schema.contains, path, depth + 1)) count += 1;
      }
      const min = typeof schema.minContains === "number" ? schema.minContains : 1;
      if (count < min) push(`Array must contain at least ${min} matching item(s)`);
      if (typeof schema.maxContains === "number" && count > schema.maxContains) {
        push(`Array must contain at most ${schema.maxContains} matching item(s)`);
      }
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
      push(`Object must have at least ${schema.minProperties} properties`);
    }
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
      push(`Object must have at most ${schema.maxProperties} properties`);
    }
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !Object.hasOwn(value, req)) {
          push(`Missing required property '${req}'`, path ? `${path}.${req}` : req);
        }
      }
    }
    if (isPlainRecord(schema.dependentRequired)) {
      for (const [key, needed] of Object.entries(schema.dependentRequired)) {
        if (!Object.hasOwn(value, key) || !Array.isArray(needed)) continue;
        for (const req of needed) {
          if (typeof req === "string" && !Object.hasOwn(value, req)) {
            push(`Property '${req}' is required when '${key}' is present`, path ? `${path}.${req}` : req);
          }
        }
      }
    }
    const properties = isPlainRecord(schema.properties) ? schema.properties : undefined;
    const patternProperties = isPlainRecord(schema.patternProperties) ? schema.patternProperties : undefined;
    for (const key of keys) {
      const propPath = path ? `${path}.${key}` : key;
      const propVal = Reflect.get(value, key);
      if (schema.propertyNames !== undefined && !schemaAccepts(key, schema.propertyNames, propPath, depth + 1)) {
        push(`Property name '${key}' is not allowed`, propPath);
      }
      let evaluated = false;
      if (properties && Object.hasOwn(properties, key)) {
        evaluated = true;
        child(propVal, properties[key], propPath);
      }
      for (const [pattern, patternSchema] of Object.entries(patternProperties ?? {})) {
        const matched = testPattern(pattern, key);
        if (matched === null) push(`Invalid schema pattern '${pattern}'`, propPath);
        if (!matched) continue;
        evaluated = true;
        child(propVal, patternSchema, propPath);
      }
      if (evaluated) continue;
      if (schema.additionalProperties === false) {
        push(`Additional property '${key}' is not allowed`, propPath);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        child(propVal, schema.additionalProperties, propPath);
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) sameValueChild(sub);
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.map((sub) => schemaAcceptsWithState(value, sub, path, depth + 1, effectiveInt64));
    const winner = matches.find((m) => m.ok);
    if (!winner) push("Value did not match any allowed schema");
    else if (winner.int64Accepted) state.int64Accepted = true;
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf
      .map((sub) => schemaAcceptsWithState(value, sub, path, depth + 1, effectiveInt64))
      .filter((m) => m.ok);
    if (matches.length !== 1) push(`Value must match exactly one schema (matched ${matches.length})`);
    else if (matches[0]!.int64Accepted) state.int64Accepted = true;
  }
  if (schema.not !== undefined && schemaAccepts(value, schema.not, path, depth + 1, effectiveInt64)) {
    push("Value must not match disallowed schema");
  }
  if (schema.if !== undefined) {
    const branch = schemaAccepts(value, schema.if, path, depth + 1, effectiveInt64) ? schema.then : schema.else;
    if (branch !== undefined) sameValueChild(branch);
  }
}

const OBJECT_STRUCTURAL_KEYS = [
  "properties", "patternProperties", "additionalProperties", "required", "minProperties", "maxProperties",
  "propertyNames", "dependentRequired",
] as const;
const ARRAY_STRUCTURAL_KEYS = [
  "items", "prefixItems", "contains", "minItems", "maxItems", "uniqueItems", "minContains", "maxContains",
] as const;
const NUMBER_STRUCTURAL_KEYS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"] as const;
const STRING_STRUCTURAL_KEYS = ["minLength", "maxLength", "pattern"] as const;

function collectExpectedTypes(
  schema: SchemaObject | boolean | undefined,
  out = new Set<string>(),
  depth = 0,
): Set<string> {
  if (!schema || typeof schema !== "object" || depth > 8) return out;
  const hasExplicitType = typeof schema.type === "string" || Array.isArray(schema.type);
  if (typeof schema.type === "string") out.add(schema.type);
  else if (Array.isArray(schema.type)) {
    for (const t of schema.type) if (typeof t === "string") out.add(t);
  }
  if (Object.hasOwn(schema, "const")) out.add(actualJsonType(schema.const));
  if (Array.isArray(schema.enum)) {
    for (const entry of schema.enum) out.add(actualJsonType(entry));
  }
  if (!hasExplicitType) {
    if (OBJECT_STRUCTURAL_KEYS.some((k) => schema[k] !== undefined)) out.add("object");
    if (ARRAY_STRUCTURAL_KEYS.some((k) => schema[k] !== undefined)) out.add("array");
    if (NUMBER_STRUCTURAL_KEYS.some((k) => schema[k] !== undefined)) out.add("number");
    if (STRING_STRUCTURAL_KEYS.some((k) => schema[k] !== undefined)) out.add("string");
    if (schema.format === "int32" || schema.format === "int64") out.add("integer");
  }
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const list = schema[key];
    if (Array.isArray(list)) {
      for (const sub of list) collectExpectedTypes(sub as SchemaObject | boolean, out, depth + 1);
    }
  }
  if (schema.then !== undefined) collectExpectedTypes(schema.then as SchemaObject | boolean, out, depth + 1);
  if (schema.else !== undefined) collectExpectedTypes(schema.else as SchemaObject | boolean, out, depth + 1);
  return out;
}

function coerceScalar(raw: string, schema: SchemaObject | boolean | undefined): unknown {
  const types = collectExpectedTypes(schema);
  if (types.size === 0) return raw;
  const allowsString = types.has("string");
  if (allowsString && (schema === undefined || validateSchemaValue(raw, schema).length === 0)) {
    return raw;
  }

  const candidates: unknown[] = [];
  if (types.has("boolean")) {
    if (raw === "true") candidates.push(true);
    else if (raw === "false") candidates.push(false);
  }
  if (types.has("integer") || types.has("number")) {
    if (STRICT_NUMBER_RE.test(raw)) {
      const exactInt = parseExactInteger(raw);
      if (exactInt !== null) {
        if (exactInt >= MIN_SAFE_INT_BIGINT && exactInt <= MAX_SAFE_INT_BIGINT) {
          candidates.push(Number(exactInt));
        } else {
          const parsed = Number(raw);
          if (!types.has("integer") && Number.isFinite(parsed) && Number.isInteger(parsed) && BigInt(parsed) === exactInt) {
            candidates.push(parsed);
          }
          candidates.push(exactInt);
        }
      } else if (raw.length <= 400) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) candidates.push(parsed);
      }
    }
  }
  if (types.has("null") && raw === "null") {
    candidates.push(null);
  }

  if (schema !== undefined) {
    for (const candidate of candidates) {
      if (validateSchemaValue(candidate, schema).length === 0) return candidate;
    }
  }
  if (allowsString) return raw;
  return candidates.length > 0 ? candidates[0] : raw;
}

interface WireEntry {
  rawKey: string;
  key: string;
  value: string;
  encoded: boolean;
}

/** Wire values for one parameter location, preserving per-entry encoding state and raw keys. */
interface ParameterSource {
  entries: WireEntry[];
  byKey: Map<string, WireEntry[]>;
  decode: (raw: string) => string;
}

type Coerced = { ok: true; value: unknown } | { ok: false; message: string };

class ParameterShapeError extends Error {}

const SUPPORTED_STYLES: Record<OpenAPIParameterLocation, readonly string[]> = {
  path: ["simple"],
  query: ["form", "deepObject", "spaceDelimited", "pipeDelimited"],
  header: ["simple"],
  cookie: ["form"],
};
const SCHEMA_KEYWORDS = new Set([
  "type", "enum", "const", "minLength", "maxLength", "pattern", "minimum", "maximum", "exclusiveMinimum",
  "exclusiveMaximum", "multipleOf", "format", "minItems", "maxItems", "uniqueItems", "prefixItems", "items",
  "contains", "minContains", "maxContains", "minProperties", "maxProperties", "required", "properties",
  "patternProperties", "additionalProperties", "propertyNames", "dependentRequired", "allOf", "anyOf", "oneOf",
  "not", "if", "then", "else", "$schema", "$id", "$anchor", "$comment", "$defs", "definitions", "title",
  "description", "default", "examples", "example", "deprecated", "readOnly", "writeOnly", "nullable",
  "discriminator", "xml", "externalDocs", "contentEncoding", "contentMediaType", "contentSchema",
]);
const SUBSCHEMA_KEYS = ["items", "contains", "additionalProperties", "propertyNames", "not", "if", "then", "else"];
const SUBSCHEMA_LIST_KEYS = ["prefixItems", "allOf", "anyOf", "oneOf"];
const SUBSCHEMA_MAP_KEYS = ["properties", "patternProperties"];

const decodeQueryComponent = (raw: string) => decodeURIComponent(raw.replace(/\+/g, " "));

function decodeEntryValue(entry: WireEntry, source: ParameterSource): string {
  return entry.encoded ? source.decode(entry.value) : entry.value;
}

function assertSupportedSchema(schema: unknown, where: string, seen = new Set<object>()): void {
  if (!schema || typeof schema !== "object" || seen.has(schema)) return;
  seen.add(schema);
  const record = schema as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!key.startsWith("x-") && !SCHEMA_KEYWORDS.has(key)) {
      throw new OpenAPIRequestValidatorContractError(`Unsupported schema keyword '${key}' in ${where}`);
    }
  }
  if (typeof record.pattern === "string") {
    try {
      new RegExp(record.pattern, "u");
    } catch {
      throw new OpenAPIRequestValidatorContractError(`Invalid Unicode regular expression pattern '${record.pattern}' in ${where}`);
    }
  }
  if (isPlainRecord(record.patternProperties)) {
    for (const pattern of Object.keys(record.patternProperties)) {
      try {
        new RegExp(pattern, "u");
      } catch {
        throw new OpenAPIRequestValidatorContractError(`Invalid Unicode patternProperties expression '${pattern}' in ${where}`);
      }
    }
  }
  for (const key of SUBSCHEMA_KEYS) assertSupportedSchema(record[key], where, seen);
  for (const key of SUBSCHEMA_LIST_KEYS) {
    const list = record[key];
    if (Array.isArray(list)) for (const sub of list) assertSupportedSchema(sub, where, seen);
  }
  for (const key of SUBSCHEMA_MAP_KEYS) {
    const map = record[key];
    if (isPlainRecord(map)) for (const sub of Object.values(map)) assertSupportedSchema(sub, where, seen);
  }
}

/** Expands composition keywords into bounded conjunction branches for schema-aware wire coercion. */
function expandCoercionBranches(
  schema: unknown,
  where: string,
  depth = 0,
  ancestors = new Set<object>(),
): SchemaObject[][] {
  if (!schema || typeof schema !== "object" || depth > 8 || ancestors.has(schema)) return [[]];
  const record = schema as SchemaObject;
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(record);
  let current: SchemaObject[][] = [[record]];

  const product = (left: SchemaObject[][], right: SchemaObject[][]): SchemaObject[][] => {
    if (left.length * right.length > MAX_COERCION_BRANCHES) {
      throw new OpenAPIRequestValidatorContractError(
        `Parameter schema composition exceeds ${MAX_COERCION_BRANCHES} coercion branches in ${where}`,
      );
    }
    const merged: SchemaObject[][] = [];
    for (const a of left) for (const b of right) merged.push([...a, ...b]);
    return merged;
  };

  if (Array.isArray(record.allOf)) {
    for (const sub of record.allOf) {
      current = product(current, expandCoercionBranches(sub, where, depth + 1, nextAncestors));
    }
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const list = record[key];
    if (!Array.isArray(list) || list.length === 0) continue;
    const alts: SchemaObject[][] = [];
    for (const sub of list) {
      alts.push(...expandCoercionBranches(sub, where, depth + 1, nextAncestors));
      if (alts.length > MAX_COERCION_BRANCHES) {
        throw new OpenAPIRequestValidatorContractError(
          `Parameter schema composition exceeds ${MAX_COERCION_BRANCHES} coercion branches in ${where}`,
        );
      }
    }
    if (alts.length > 0) current = product(current, alts);
  }
  if (record.if !== undefined && (record.then !== undefined || record.else !== undefined)) {
    const condAlts: SchemaObject[][] = [
      ...(record.then !== undefined ? expandCoercionBranches(record.then, where, depth + 1, nextAncestors) : [[]]),
      ...(record.else !== undefined ? expandCoercionBranches(record.else, where, depth + 1, nextAncestors) : [[]]),
    ];
    current = product(current, condAlts);
  }
  return current;
}

function branchAllowsType(branch: readonly SchemaObject[], target: "array" | "object"): boolean {
  for (const s of branch) {
    if (typeof s.type === "string" && s.type !== target) return false;
    if (Array.isArray(s.type) && !s.type.includes(target)) return false;
  }
  return true;
}

function elementSchemaForBranch(branch: readonly SchemaObject[], index: number): SchemaObject | boolean | undefined {
  const schemas: Array<SchemaObject | boolean> = [];
  for (const s of branch) {
    if (Array.isArray(s.prefixItems) && index < s.prefixItems.length) {
      schemas.push(s.prefixItems[index] as SchemaObject | boolean);
    } else if (s.items !== undefined) {
      schemas.push(s.items as SchemaObject | boolean);
    }
  }
  return schemas.length === 0 ? undefined : schemas.length === 1 ? schemas[0] : { allOf: schemas };
}

function memberSchemaForBranch(branch: readonly SchemaObject[], key: string): SchemaObject | boolean | undefined {
  const schemas: Array<SchemaObject | boolean> = [];
  for (const s of branch) {
    let matched = false;
    if (isPlainRecord(s.properties) && Object.hasOwn(s.properties, key)) {
      schemas.push(s.properties[key] as SchemaObject | boolean);
      matched = true;
    }
    if (isPlainRecord(s.patternProperties)) {
      for (const [pattern, patSchema] of Object.entries(s.patternProperties)) {
        if (testPattern(pattern, key) === true) {
          schemas.push(patSchema as SchemaObject | boolean);
          matched = true;
        }
      }
    }
    if (!matched && s.additionalProperties !== undefined && typeof s.additionalProperties === "object") {
      schemas.push(s.additionalProperties as SchemaObject);
    }
  }
  return schemas.length === 0 ? undefined : schemas.length === 1 ? schemas[0] : { allOf: schemas };
}

function parameterStyle(param: SupportedParameterObject): string {
  return param.style ?? (param.in === "query" || param.in === "cookie" ? "form" : "simple");
}

function singleContent(param: SupportedParameterObject): [string, MediaTypeObject] | undefined {
  const entries = Object.entries(param.content ?? {});
  return entries.length > 0 ? (entries[0] as [string, MediaTypeObject]) : undefined;
}

function mediaKind(mediaType: string): "json" | "text" | null {
  const base = mediaType.split(";")[0]!.trim().toLowerCase();
  if (base === "application/json" || (base.startsWith("application/") && base.endsWith("+json"))) return "json";
  return base === "text/plain" ? "text" : null;
}

function analyzeExplodedObject(branches: SchemaObject[][]): {
  kind: "closed" | "pattern" | "open";
  declaredKeys: Set<string>;
  patternRes: RegExp[];
} {
  const objectBranches = branches.filter((b) => branchAllowsType(b, "object"));
  const declaredKeys = new Set<string>();
  const patternSources = new Set<string>();
  let allowsAdditional = false;

  for (const branch of objectBranches) {
    let branchClosed = false;
    for (const s of branch) {
      if (isPlainRecord(s.properties)) for (const k of Object.keys(s.properties)) declaredKeys.add(k);
      if (isPlainRecord(s.patternProperties)) for (const pat of Object.keys(s.patternProperties)) patternSources.add(pat);
      if (s.additionalProperties === false) branchClosed = true;
    }
    if (!branchClosed) allowsAdditional = true;
  }
  const patternRes = [...patternSources].map((pat) => new RegExp(pat, "u"));
  const kind = allowsAdditional ? "open" : patternRes.length > 0 ? "pattern" : "closed";
  return { kind, declaredKeys, patternRes };
}

/** Rejects, at creation, unsupported parameter forms and ambiguous exploded-form wire-key ownership. */
function compileOperationParameters(
  parameters: readonly SupportedParameterObject[],
  pathTemplate: string,
): Map<SupportedParameterObject, ExplodedObjectPlan> {
  const explodedPlans = new Map<SupportedParameterObject, ExplodedObjectPlan>();
  const paramBranches = new Map<SupportedParameterObject, SchemaObject[][]>();

  for (const param of parameters) {
    const where = `${param.in} parameter '${param.name}' of '${pathTemplate}'`;
    const style = parameterStyle(param);
    if (!SUPPORTED_STYLES[param.in].includes(style)) {
      throw new OpenAPIRequestValidatorContractError(`Unsupported style '${style}' for ${where}`);
    }
    if (param.allowEmptyValue === true) {
      throw new OpenAPIRequestValidatorContractError(`Unsupported allowEmptyValue for ${where}`);
    }
    if (param.content !== undefined) {
      const entries = Object.keys(param.content);
      if (entries.length !== 1 || mediaKind(entries[0]!) === null) {
        throw new OpenAPIRequestValidatorContractError(
          `Unsupported content for ${where}: declare exactly one application/json, +json or text/plain media type`,
        );
      }
    }
    const schema = param.schema ?? singleContent(param)?.[1].schema;
    assertSupportedSchema(schema, where);
    if (param.content !== undefined || schema === undefined) continue;
    const branches = expandCoercionBranches(schema, where);
    paramBranches.set(param, branches);
    const types = collectExpectedTypes(schema);
    if (style === "deepObject") {
      if (!branches.some((b) => branchAllowsType(b, "object"))) {
        throw new OpenAPIRequestValidatorContractError(`Style 'deepObject' requires an object-compatible schema for ${where}`);
      }
      types.add("object");
    }
    if (types.has("object") && (style === "spaceDelimited" || style === "pipeDelimited")) {
      throw new OpenAPIRequestValidatorContractError(`Unsupported object serialization '${style}' for ${where}`);
    }
  }

  for (const loc of ["query", "cookie"] as const) {
    const locParams = parameters.filter((p) => p.in === loc);
    const exactClaimed = new Map<string, SupportedParameterObject>();
    const deepObjectParams: SupportedParameterObject[] = [];
    const explodedEntries: Array<{
      param: SupportedParameterObject;
      kind: "closed" | "pattern" | "open";
      declaredKeys: Set<string>;
      patternRes: RegExp[];
    }> = [];

    const claimExact = (key: string, owner: SupportedParameterObject) => {
      const prev = exactClaimed.get(key);
      if (prev && prev !== owner) {
        throw new OpenAPIRequestValidatorContractError(
          `Ambiguous ${loc} wire key '${key}' shared by '${prev.name}' and '${owner.name}' of '${pathTemplate}'`,
        );
      }
      exactClaimed.set(key, owner);
    };

    for (const param of locParams) {
      const where = `${loc} parameter '${param.name}' of '${pathTemplate}'`;
      const style = parameterStyle(param);
      const explode = param.explode ?? (style === "form" || style === "deepObject");
      const schema = param.schema;
      if (param.content !== undefined) {
        claimExact(param.name, param);
        continue;
      }
      if (style === "deepObject") {
        deepObjectParams.push(param);
        continue;
      }
      const types = collectExpectedTypes(schema);
      const isExplodedFormObject = style === "form" && explode && types.has("object");
      if (!isExplodedFormObject) {
        claimExact(param.name, param);
        continue;
      }
      const branches = paramBranches.get(param) ?? [[]];
      const analyzed = analyzeExplodedObject(branches);
      if (analyzed.kind === "closed" && analyzed.declaredKeys.size === 0) {
        throw new OpenAPIRequestValidatorContractError(
          `Exploded form object ${where} must declare at least one allowed property`,
        );
      }
      for (const key of analyzed.declaredKeys) claimExact(key, param);
      if ([...types].some((t) => t !== "object")) claimExact(param.name, param);
      explodedEntries.push({ param, ...analyzed });
    }

    for (const [key, owner] of exactClaimed) {
      for (const deep of deepObjectParams) {
        if (deep !== owner && key.startsWith(`${deep.name}[`) && key.endsWith("]")) {
          throw new OpenAPIRequestValidatorContractError(
            `Ambiguous ${loc} wire key '${key}' collides with deepObject parameter '${deep.name}' of '${pathTemplate}'`,
          );
        }
      }
    }

    const dynamic = explodedEntries.filter((e) => e.kind !== "closed");
    if (dynamic.length > 1) {
      throw new OpenAPIRequestValidatorContractError(
        `Multiple exploded form object ${loc} parameters with dynamic properties in '${pathTemplate}'`,
      );
    }
    if (dynamic.length === 1 && dynamic[0]!.kind === "pattern") {
      const dyn = dynamic[0]!;
      for (const [key, owner] of exactClaimed) {
        if (owner !== dyn.param && dyn.patternRes.some((re) => re.test(key))) {
          throw new OpenAPIRequestValidatorContractError(
            `Ambiguous ${loc} wire key '${key}' matches patternProperties of '${dyn.param.name}' in '${pathTemplate}'`,
          );
        }
      }
    }

    for (const entry of explodedEntries) {
      const otherExactKeys = new Set<string>();
      for (const [key, owner] of exactClaimed) {
        if (owner !== entry.param) otherExactKeys.add(key);
      }
      explodedPlans.set(entry.param, {
        kind: entry.kind,
        declaredKeys: entry.declaredKeys,
        patternRes: entry.patternRes,
        otherExactKeys,
        otherDeepObjectNames: deepObjectParams.filter((d) => d !== entry.param).map((d) => d.name),
      });
    }
  }

  return explodedPlans;
}

function attempt(param: SupportedParameterObject, run: () => unknown): Coerced {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    if (error instanceof ParameterShapeError) return { ok: false, message: error.message };
    if (error instanceof URIError) {
      return { ok: false, message: `${param.in} parameter '${param.name}' contains malformed percent-encoding` };
    }
    throw error;
  }
}

function arrayParts(
  param: SupportedParameterObject,
  style: string,
  explode: boolean,
  own: WireEntry[],
  source: ParameterSource,
): string[] {
  if (param.in === "header") return own.flatMap((entry) => entry.value.split(",").map((part) => part.trim()));
  if ((param.in === "query" || param.in === "cookie") && explode) {
    return own.map((entry) => decodeEntryValue(entry, source));
  }
  if (own.length > 1) {
    throw new ParameterShapeError(`Duplicate values are not allowed for non-exploded ${param.in} parameter '${param.name}'`);
  }
  const entry = own[0]!;
  if (param.in === "query" && !entry.encoded) {
    throw new ParameterShapeError(
      `Delimited ${param.in} parameter '${param.name}' requires a raw query string to preserve encoded delimiters`,
    );
  }
  const delimiter = style === "spaceDelimited" ? /\+|%20| /i : style === "pipeDelimited" ? /\||%7C/i : ",";
  return entry.value.split(delimiter).map(source.decode);
}

/** Reads `k,v,k,v` (and `k=v,k=v` for exploded simple style) into decoded `[key, value]` entries. */
function pairEntries(
  param: SupportedParameterObject,
  explode: boolean,
  own: WireEntry[],
  source: ParameterSource,
): Array<[string, string]> {
  if (own.length > 1 && param.in !== "header") {
    throw new ParameterShapeError(`Duplicate values are not allowed for ${param.in} parameter '${param.name}'`);
  }
  if (param.in === "query" && !own[0]!.encoded) {
    throw new ParameterShapeError(
      `Delimited ${param.in} parameter '${param.name}' requires a raw query string to preserve encoded delimiters`,
    );
  }
  const rawJoined = param.in === "header" ? own.map((e) => e.value).join(",") : own[0]!.value;
  const parts = rawJoined.split(",");
  const rawPairs: Array<[string, string]> = [];
  if (explode && param.style !== "form" && param.in !== "query" && param.in !== "cookie") {
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq <= 0) throw new ParameterShapeError(`${param.in} parameter '${param.name}' must be a list of name=value members`);
      rawPairs.push([part.slice(0, eq), part.slice(eq + 1)]);
    }
  } else {
    if (parts.length % 2 !== 0) {
      throw new ParameterShapeError(`${param.in} parameter '${param.name}' must alternate member names and values`);
    }
    for (let i = 0; i < parts.length; i += 2) rawPairs.push([parts[i]!, parts[i + 1]!]);
  }
  const decoded: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [rawKey, rawValue] of rawPairs) {
    const key = source.decode(rawKey);
    if (seen.has(key)) {
      throw new ParameterShapeError(`${param.in} parameter '${param.name}' repeats member '${key}'`);
    }
    seen.add(key);
    decoded.push([key, source.decode(rawValue)]);
  }
  return decoded;
}

/** Extracts a flat deepObject member name from a wire entry, distinguishing structural brackets from percent-encoded brackets inside member names. */
function extractDeepObjectMember(
  entry: WireEntry,
  paramName: string,
  paramIn: OpenAPIParameterLocation,
): { matched: false } | { matched: true; member: string } {
  if (entry.encoded) {
    const open = entry.rawKey.indexOf("[");
    if (open > 0 && entry.rawKey.endsWith("]")) {
      const prefix = decodeQueryComponent(entry.rawKey.slice(0, open));
      if (prefix !== paramName) return { matched: false };
      const rawInner = entry.rawKey.slice(open + 1, -1);
      if (rawInner.includes("[") || rawInner.includes("]")) {
        throw new ParameterShapeError(`Nested members are not supported for ${paramIn} parameter '${paramName}'`);
      }
      return { matched: true, member: decodeQueryComponent(rawInner) };
    }
    if (entry.rawKey.includes("[")) return { matched: false };
  }
  const prefix = `${paramName}[`;
  if (!entry.key.startsWith(prefix) || !entry.key.endsWith("]")) return { matched: false };
  const inner = entry.key.slice(prefix.length, -1);
  if (inner.includes("[") || inner.includes("]")) {
    throw new ParameterShapeError(`Nested members are not supported for ${paramIn} parameter '${paramName}'`);
  }
  return { matched: true, member: inner };
}

function matchesDeepObjectPrefix(entry: WireEntry, paramName: string): boolean {
  if (entry.encoded) {
    const open = entry.rawKey.indexOf("[");
    if (open > 0 && entry.rawKey.endsWith("]")) {
      try {
        return decodeQueryComponent(entry.rawKey.slice(0, open)) === paramName;
      } catch {
        return false;
      }
    }
    if (entry.rawKey.includes("[")) return false;
  }
  return entry.key.startsWith(`${paramName}[`) && entry.key.endsWith("]");
}

function coerceObjectEntries(
  entries: ReadonlyArray<readonly [string, string]>,
  branch: readonly SchemaObject[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [member, value] of entries) {
    setDataProperty(out, member, coerceScalar(value, memberSchemaForBranch(branch, member)));
  }
  return out;
}

/** Reads object members spread over separate keys: `name[member]` for deepObject, owned keys for exploded form. */
function spreadObjectEntries(
  param: SupportedParameterObject,
  style: string,
  source: ParameterSource,
  plan: ExplodedObjectPlan | undefined,
): { ok: true; entries: Array<[string, string]> | undefined } | { ok: false; message: string } {
  const raw = attempt(param, () => {
    const entries: Array<[string, string]> = [];
    const seen = new Set<string>();
    const add = (member: string, entry: WireEntry) => {
      if (seen.has(member)) {
        throw new ParameterShapeError(
          `Duplicate values are not allowed for member '${member}' of ${param.in} parameter '${param.name}'`,
        );
      }
      seen.add(member);
      entries.push([member, decodeEntryValue(entry, source)]);
    };

    if (style === "deepObject") {
      for (const entry of source.entries) {
        const parsed = extractDeepObjectMember(entry, param.name, param.in);
        if (parsed.matched) add(parsed.member, entry);
      }
    } else if (plan) {
      for (const entry of source.entries) {
        if (plan.kind === "closed") {
          if (plan.declaredKeys.has(entry.key)) add(entry.key, entry);
          continue;
        }
        if (plan.otherExactKeys.has(entry.key)) continue;
        if (plan.otherDeepObjectNames.some((name) => matchesDeepObjectPrefix(entry, name))) continue;
        if (
          plan.kind === "open" ||
          plan.declaredKeys.has(entry.key) ||
          plan.patternRes.some((re) => re.test(entry.key))
        ) {
          add(entry.key, entry);
        }
      }
    }
    return entries.length > 0 ? entries : undefined;
  });
  return raw.ok ? { ok: true, entries: raw.value as Array<[string, string]> | undefined } : raw;
}

/**
 * Builds each wire reading the schema allows (array, object, scalar) across applicable composition branches and
 * keeps the first that validates, else the first readable one so its schema issues are reported.
 */
function coerceParameter(
  param: SupportedParameterObject,
  schema: SchemaObject | boolean,
  source: ParameterSource,
  plan: ExplodedObjectPlan | undefined,
): Coerced | undefined {
  const types = collectExpectedTypes(schema);
  const style = parameterStyle(param);
  if (style === "deepObject") types.add("object");
  const explode = param.explode ?? (style === "form" || style === "deepObject");
  const own = source.byKey.get(param.in === "header" ? param.name.toLowerCase() : param.name);
  const spread = types.has("object") && (param.in === "query" || param.in === "cookie") && (style === "deepObject" || (style === "form" && explode));
  const spreadRead = spread ? spreadObjectEntries(param, style, source, plan) : undefined;
  const hasSpread = spreadRead !== undefined && (!spreadRead.ok || spreadRead.entries !== undefined);
  if (own === undefined && !hasSpread) return undefined;

  const branches = expandCoercionBranches(schema, `${param.in} parameter '${param.name}'`);
  const candidates: Coerced[] = [];

  if (own !== undefined && types.has("array")) {
    const partsResult = attempt(param, () => arrayParts(param, style, explode, own, source));
    if (!partsResult.ok) {
      candidates.push(partsResult);
    } else {
      const parts = partsResult.value as string[];
      const arrayBranches = branches.filter((b) => branchAllowsType(b, "array"));
      for (const branch of arrayBranches.length > 0 ? arrayBranches : branches) {
        candidates.push({
          ok: true,
          value: parts.map((item, idx) => coerceScalar(item, elementSchemaForBranch(branch, idx))),
        });
      }
    }
  }
  if (hasSpread && spreadRead) {
    if (!spreadRead.ok) {
      candidates.push(spreadRead);
    } else {
      const objectBranches = branches.filter((b) => branchAllowsType(b, "object"));
      for (const branch of objectBranches.length > 0 ? objectBranches : branches) {
        candidates.push({ ok: true, value: coerceObjectEntries(spreadRead.entries!, branch) });
      }
    }
  } else if (own !== undefined && types.has("object") && !spread) {
    const pairsResult = attempt(param, () => pairEntries(param, explode, own, source));
    if (!pairsResult.ok) {
      candidates.push(pairsResult);
    } else {
      const objectBranches = branches.filter((b) => branchAllowsType(b, "object"));
      for (const branch of objectBranches.length > 0 ? objectBranches : branches) {
        candidates.push({ ok: true, value: coerceObjectEntries(pairsResult.value as Array<[string, string]>, branch) });
      }
    }
  }
  if (own !== undefined && (types.size === 0 || [...types].some((t) => t !== "array" && t !== "object"))) {
    candidates.push(
      own.length > 1 && param.in !== "header"
        ? { ok: false, message: `Duplicate values are not allowed for scalar ${param.in} parameter '${param.name}'` }
        : attempt(param, () =>
            coerceScalar(
              param.in === "header" ? own.map((e) => e.value).join(", ") : decodeEntryValue(own[0]!, source),
              schema,
            ),
          ),
    );
  }
  const readable = candidates.filter((candidate) => candidate.ok);
  return (
    readable.find((candidate) => validateSchemaValue(candidate.value, schema).length === 0) ??
    readable[0] ??
    candidates[0] ?? { ok: false, message: `${param.in} parameter '${param.name}' does not match its declared serialization` }
  );
}

/** Reads a parameter declared with `content`: JSON media types are parsed, text/plain stays a string. */
function readContentParameter(param: SupportedParameterObject, mediaType: string, source: ParameterSource): Coerced | undefined {
  const own = source.byKey.get(param.in === "header" ? param.name.toLowerCase() : param.name);
  if (own === undefined) return undefined;
  if (own.length > 1 && param.in !== "header") {
    return { ok: false, message: `Duplicate values are not allowed for content ${param.in} parameter '${param.name}'` };
  }
  const decoded = attempt(param, () =>
    param.in === "header" ? own.map((e) => e.value).join(", ") : decodeEntryValue(own[0]!, source),
  );
  if (!decoded.ok || mediaKind(mediaType) !== "json") return decoded;
  try {
    return { ok: true, value: JSON.parse(decoded.value as string) };
  } catch {
    return { ok: false, message: `Invalid JSON in ${param.in} parameter '${param.name}'` };
  }
}

function createSource(decode: (raw: string) => string): ParameterSource {
  return { entries: [], byKey: new Map(), decode };
}

function addWireEntry(source: ParameterSource, rawKey: string, key: string, value: string, encoded: boolean): void {
  const entry: WireEntry = { rawKey, key, value, encoded };
  source.entries.push(entry);
  const existing = source.byKey.get(key);
  if (existing) existing.push(entry);
  else source.byKey.set(key, [entry]);
}

/** Splits a raw query string into raw/decoded names and still-encoded values. Throws URIError on a malformed name. */
function parseQueryString(raw: string, query: ParameterSource): void {
  for (const part of raw.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const key = decodeQueryComponent(rawKey);
    addWireEntry(query, rawKey, key, eq === -1 ? "" : part.slice(eq + 1), true);
  }
}

const DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;

function parseRelativeUrl(raw: string): { ok: true; pathname: string; search: string } | { ok: false; message: string } {
  const hashIndex = raw.indexOf("#");
  const withoutHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const pathname = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  if (!pathname.startsWith("/")) {
    return { ok: false, message: "Request path must start with '/'" };
  }
  // Absolute URLs are normalized by WHATWG parsing; reject what that would rewrite so both forms match one route.
  if (pathname.includes("\\") || splitPathSegments(pathname).some((segment) => DOT_SEGMENT_RE.test(segment))) {
    return { ok: false, message: "Request path must not contain dot segments or backslashes" };
  }
  return { ok: true, pathname, search: queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1) };
}

function parseIncomingRequest(
  request: Request | OpenAPIRequestInput,
):
  | { ok: true; method: string; pathname: string; query: ParameterSource; headers: ParameterSource; cookies: ParameterSource }
  | { ok: false; result: OpenAPIInvalidRequestResult } {
  const invalid = (
    location: OpenAPIRequestValidationIssue["location"],
    message: string,
    name?: string,
  ): { ok: false; result: OpenAPIInvalidRequestResult } => ({
    ok: false,
    result: {
      valid: false,
      code: "invalid_request",
      status: 400,
      issues: [{ code: "invalid_request", location, ...(name === undefined ? {} : { name }), message }],
    },
  });

  try {
    if (!request || typeof request !== "object") {
      return invalid("request", "Request must be an object");
    }
    const rawMethod = (request as { method?: unknown }).method;
    if (typeof rawMethod !== "string" || !METHOD_TOKEN_RE.test(rawMethod)) {
      return invalid("method", "Request method must be a valid non-empty HTTP token");
    }
    const method = rawMethod.toUpperCase();

    const rawUrl = (request as { url?: unknown }).url;
    const rawPath = (request as { path?: unknown }).path;
    if (rawUrl !== undefined && typeof rawUrl !== "string") {
      return invalid("request", "Request url must be a string");
    }
    if (rawPath !== undefined && typeof rawPath !== "string") {
      return invalid("request", "Request path must be a string");
    }

    let pathname: string;
    let search: string;
    const query = createSource(decodeQueryComponent);

    if (typeof rawUrl === "string" && rawUrl.length > 0) {
      if (CONTROL_CHAR_RE.test(rawUrl)) return invalid("request", "Request URL contains invalid control characters");
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          return invalid("request", "Request URL is malformed");
        }
        if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.pathname.startsWith("/")) {
          return invalid("request", "Request URL must use http or https with a valid path");
        }
        pathname = parsed.pathname;
        search = parsed.search.slice(1);
      } else {
        const relative = parseRelativeUrl(rawUrl);
        if (!relative.ok) return invalid("request", relative.message);
        ({ pathname, search } = relative);
      }
    } else if (typeof rawPath === "string" && rawPath.length > 0) {
      if (CONTROL_CHAR_RE.test(rawPath)) return invalid("request", "Request path contains invalid control characters");
      const relative = parseRelativeUrl(rawPath);
      if (!relative.ok) return invalid("request", relative.message);
      ({ pathname, search } = relative);
    } else {
      return invalid("request", "Request must include a non-empty url or path");
    }

    try {
      parseQueryString(search, query);
    } catch {
      return invalid("query", "Query parameter name contains malformed percent-encoding");
    }

    const extraQuery = (request as OpenAPIRequestInput).query;
    if (extraQuery !== undefined) {
      if (extraQuery instanceof URLSearchParams) {
        for (const [k, v] of extraQuery.entries()) addWireEntry(query, k, k, v, false);
      } else if (isPlainRecord(extraQuery)) {
        for (const [k, v] of Object.entries(extraQuery)) {
          if (v === undefined) continue;
          if (typeof v === "string") addWireEntry(query, k, k, v, false);
          else if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
            for (const item of v) addWireEntry(query, k, k, item, false);
          } else {
            return invalid("query", `Query parameter '${k}' must be a string or string array`, k);
          }
        }
      } else {
        return invalid("query", "Request query must be a URLSearchParams or plain object");
      }
    }

    const headerRead = readHeaderMap((request as OpenAPIRequestInput).headers);
    if (!headerRead.complete) {
      return invalid("header", "Request headers could not be read");
    }
    const headers = createSource((raw) => raw.trim());
    for (const [name, value] of headerRead.headers) addWireEntry(headers, name, name.toLowerCase(), value.trim(), false);

    const cookies = createSource(decodeURIComponent);
    for (const line of headers.byKey.get("cookie") ?? []) {
      for (const pair of line.value.split(";")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const k = pair.slice(0, eq).trim();
        addWireEntry(cookies, k, k, pair.slice(eq + 1).trim(), true);
      }
    }

    return { ok: true, method, pathname, query, headers, cookies };
  } catch {
    return invalid("request", "Request could not be read");
  }
}

function stripBasePath(pathname: string, basePath: string): string | null {
  if (!basePath) return pathname;
  const baseSegments = splitPathSegments(basePath);
  const pathSegments = splitPathSegments(pathname);
  if (pathSegments.length < baseSegments.length) return null;
  for (let i = 0; i < baseSegments.length; i += 1) {
    if (normalizePathSegment(pathSegments[i]!) !== baseSegments[i]) return null;
  }
  const rest = pathSegments.slice(baseSegments.length);
  return rest.length === 0 ? "/" : `/${rest.join("/")}`;
}

async function loadContract(
  input: string | OpenAPIDocument | Record<string, unknown>,
  options?: OpenAPIRequestValidatorOptions,
): Promise<OpenAPIDocument> {
  let validation: Awaited<ReturnType<typeof validateAndDereferenceOpenAPI>>;
  try {
    const parsed = parseOpenAPI(input as string | Record<string, unknown>);
    validation = await validateAndDereferenceOpenAPI(parsed, { externalReferences: options?.externalReferences });
  } catch (error) {
    if (error instanceof OpenAPIRequestValidatorContractError) throw error;
    throw new OpenAPIRequestValidatorContractError(error instanceof Error ? error.message : String(error));
  }
  if (!validation.document) {
    const first = validation.errors[0];
    const detail = first ? `${first.path}: ${first.message}` : "Invalid OpenAPI document";
    throw new OpenAPIRequestValidatorContractError(`Invalid OpenAPI document: ${detail}`, validation.errors);
  }
  return validation.document;
}

export async function createOpenAPIRequestValidator(
  input: string | OpenAPIDocument | Record<string, unknown>,
  options?: OpenAPIRequestValidatorOptions,
): Promise<OpenAPIRequestValidator> {
  const document = await loadContract(input, options);
  const basePath = normalizeBasePath(options?.basePath);
  const routes = compileRoutes(document);

  return {
    document,
    validate(request: Request | OpenAPIRequestInput): OpenAPIRequestValidationResult {
      const parsedReq = parseIncomingRequest(request);
      if (!parsedReq.ok) return parsedReq.result;

      const { method, pathname } = parsedReq;
      const strippedPath = stripBasePath(pathname, basePath);
      const routeMatch = strippedPath === null ? null : matchRoute(routes, strippedPath);

      if (!routeMatch) {
        return {
          valid: false,
          code: "route_not_found",
          status: 404,
          path: pathname,
          method,
          issues: [
            {
              code: "route_not_found",
              location: "route",
              message: `No OpenAPI route matches path '${pathname}'`,
            },
          ],
        };
      }

      const compiledOp = routeMatch.route.operations.get(method);
      if (!compiledOp) {
        return {
          valid: false,
          code: "method_not_allowed",
          status: 405,
          path: pathname,
          pathTemplate: routeMatch.route.pathTemplate,
          method,
          allowedMethods: routeMatch.route.allowedMethods,
          issues: [
            {
              code: "method_not_allowed",
              location: "method",
              name: method,
              message: `Method '${method}' is not allowed for '${routeMatch.route.pathTemplate}' (allowed: ${routeMatch.route.allowedMethods.join(", ")})`,
            },
          ],
        };
      }

      const issues: OpenAPIRequestValidationIssue[] = [];
      const validated: OpenAPIValidatedParameters = { path: {}, query: {}, header: {}, cookie: {} };
      const failedPathDecode = new Set<string>();
      const pathSource = createSource(decodeURIComponent);

      for (const [name, raw] of routeMatch.rawParams.entries()) {
        addWireEntry(pathSource, name, name, raw, true);
        try {
          setDataProperty(validated.path, name, decodeURIComponent(raw));
        } catch {
          failedPathDecode.add(name);
          issues.push({
            code: "invalid_parameter",
            location: "path",
            name,
            message: `Path parameter '${name}' contains malformed percent-encoding`,
          });
        }
      }

      const sources: Record<OpenAPIParameterLocation, ParameterSource> = {
        path: pathSource,
        query: parsedReq.query,
        header: parsedReq.headers,
        cookie: parsedReq.cookies,
      };

      for (const param of compiledOp.parameters) {
        if (param.in === "path" && failedPathDecode.has(param.name)) continue;
        const issue = (code: OpenAPIValidationIssueCode, message: string, path?: string) =>
          issues.push({ code, location: param.in, name: param.name, ...(path ? { path } : {}), message });

        try {
          const content = singleContent(param);
          const schema = param.schema ?? content?.[1].schema;
          const read = content
            ? readContentParameter(param, content[0], sources[param.in])
            : coerceParameter(param, schema ?? {}, sources[param.in], compiledOp.explodedPlans.get(param));

          if (read === undefined) {
            if (param.required === true || param.in === "path") {
              issue("missing_parameter", `Required ${param.in} parameter '${param.name}' is missing`);
            }
            continue;
          }
          if (!read.ok) {
            issue("invalid_parameter", read.message);
            continue;
          }
          if (schema !== undefined) {
            const schemaIssues = validateSchemaValue(read.value, schema);
            for (const schemaIssue of schemaIssues) issue("invalid_parameter", schemaIssue.message, schemaIssue.path);
            if (schemaIssues.length > 0) continue;
          }
          setDataProperty(validated[param.in], param.name, read.value);
        } catch {
          issue("invalid_parameter", `${param.in} parameter '${param.name}' could not be validated`);
        }
      }

      if (issues.length > 0) {
        return {
          valid: false,
          code: "invalid_parameters",
          status: 400,
          matched: compiledOp.matched,
          issues,
        };
      }

      return { valid: true, matched: compiledOp.matched, parameters: validated };
    },
  };
}
