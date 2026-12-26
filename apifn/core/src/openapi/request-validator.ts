import { isScalar, parseDocument, visit } from "yaml";
import { readHeaderMap } from "../header-map.js";
import type {
  OpenAPIDocument,
  OperationObject,
  ParameterObject,
  PathItemObject,
  ValidationError,
} from "../types.js";
import { parseOpenAPI } from "./parse.js";
import { bodyKindOf, DEFAULT_MAX_BODY_BYTES, readBodyBytes, readContentType, trimOptionalWhitespace } from "./request-body.js";
import { compileBoundedPattern, MAX_PATTERN_VALUE_LENGTH } from "./request-validator-pattern.js";
import { dereferenceWithSource, findComponentsReference, isPlainRecord, type OpenAPISource, type OpenAPIValidationOptions } from "./validate.js";

export type OpenAPIParameterLocation = "path" | "query" | "header" | "cookie";

export type OpenAPIValidationIssueCode =
  | "route_not_found"
  | "method_not_allowed"
  | "missing_parameter"
  | "invalid_parameter"
  | "invalid_request";

export type OpenAPIBodyIssueCode =
  | "missing_body"
  | "malformed_body"
  | "invalid_body"
  | "body_too_large"
  | "unsupported_content_type";

export interface OpenAPIRequestValidationIssue {
  code: OpenAPIValidationIssueCode;
  location: OpenAPIParameterLocation | "route" | "method" | "request";
  name?: string;
  path?: string;
  message: string;
}

/** An issue in a request body. `path` is a JSON Pointer; "" is the whole body. */
export interface OpenAPIBodyValidationIssue {
  code: OpenAPIBodyIssueCode;
  location: "body";
  path: string;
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

/** What `validateRequest` found of the request body. Only a `json` body was read and checked. */
export type OpenAPIValidatedBody =
  /** `value` is the parsed body and `bytes` what was received; the request's own body has been read. */
  | { kind: "json"; contentType: string; value: unknown; bytes: Uint8Array }
  /** A binary body, left to the caller to stream: its size was not checked and it may be empty. */
  | { kind: "unread"; contentType: string }
  /** The operation declares an optional body and the request has none. */
  | { kind: "absent" }
  /** The operation declares no body. One that the request may still have was not read. */
  | { kind: "undeclared" };

export interface OpenAPIInvalidBodyResult {
  valid: false;
  code: OpenAPIBodyIssueCode;
  status: 400 | 413 | 415;
  matched: OpenAPIMatchedOperation;
  issues: readonly OpenAPIBodyValidationIssue[];
}

export type OpenAPIRequestWithBodyValidationResult =
  | (OpenAPIValidRequestResult & { body: OpenAPIValidatedBody })
  | OpenAPIRequestValidationFailure
  | OpenAPIInvalidBodyResult;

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
  /** The encoded body, read only by `validateRequest`. */
  body?: ReadableStream<Uint8Array> | Uint8Array | string | null;
}

export interface OpenAPIRequestValidatorOptions extends OpenAPIValidationOptions {
  /** Optional mount prefix stripped from incoming request paths before matching OpenAPI paths. */
  basePath?: string;
  /** The most bytes of a JSON body that `validateRequest` accepts. Defaults to 1 MiB (1,048,576). */
  maxBodyBytes?: number;
}

/**
 * Supports parameters that hold one scalar value or a list of scalar values. Creation throws
 * OpenAPIRequestValidatorContractError for every other parameter: objects, `content`, nested lists and
 * combined schemas (`allOf`, `anyOf`, `oneOf`, `not`, `if`).
 *
 * A numeric value is returned as a number only when that number equals the integer, or prints as the fraction, that the
 * client sent. An `int64` beyond the safe integer range is returned as a bigint; any other inexact number is an invalid
 * parameter. Limits, `const` and `enum` numbers in contract text are compared as written.
 *
 * Creation also throws for a declared request body outside the supported content types and schema keywords.
 */
export interface OpenAPIRequestValidator {
  readonly document: OpenAPIDocument;
  /** Checks the method, route and parameters. It does not look at the body. */
  validate(request: Request | OpenAPIRequestInput): OpenAPIRequestValidationResult;
  /** Makes the checks of `validate`, then reads and checks the body. It never rejects. */
  validateRequest(request: Request | OpenAPIRequestInput): Promise<OpenAPIRequestWithBodyValidationResult>;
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
const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
/** The bytes an HTTP field value may hold (RFC 9110, section 5.5): tab, space, visible ASCII and 0x80 to 0xFF. */
const FIELD_VALUE_RE = /^[\t\u0020-\u007E\u0080-\u00FF]*$/;
const NUMBER_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
/** A percent sign that starts no escape (RFC 3986, section 2.1), which URL parsing lets through. */
const STRAY_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;
const UNRESERVED_BYTE_RE = /^[A-Za-z0-9\-._~]$/;
const PCHAR_NO_PCT_RE = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]$/;
const IGNORED_HEADER_PARAMETERS = new Set(["accept", "content-type", "authorization"]);
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = (2n ** 63n) - 1n;
const MAX_NUMBER_LENGTH = 400;
/** The methods Fetch upper-cases (its "normalize a method"); every other method is case-sensitive. */
const FETCH_NORMALIZED_METHODS = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);
/** Years whose June or December ended with a leap second, from the IANA leap-seconds.list that expires in June 2027. */
const JUNE_LEAP_SECONDS = new Set([1972, 1981, 1982, 1983, 1985, 1992, 1993, 1994, 1997, 2012, 2015]);
const DECEMBER_LEAP_SECONDS = new Set([
  1972, 1973, 1974, 1975, 1976, 1977, 1978, 1979, 1987, 1989, 1990, 1995, 1998, 2005, 2008, 2016,
]);
/** From this year's June on, that list does not say which months end with a leap second. */
const FIRST_UNLISTED_LEAP_SECOND_YEAR = 2027;

type CompiledSegment =
  | { kind: "static"; literal: string }
  | { kind: "param"; name: string }
  | { kind: "partial"; literals: string[]; names: string[]; staticLength: number };

type SupportedParameterObject = ParameterObject & { in: OpenAPIParameterLocation };

interface SourcedParameter {
  param: SupportedParameterObject;
  source: OpenAPISource;
}

type ScalarType = "string" | "number" | "integer" | "boolean" | "null";

/** An exact decimal, `mantissa * 10 ** exponent`, whose mantissa has no trailing zeros. */
interface Decimal {
  mantissa: bigint;
  exponent: number;
}

interface ScalarRule {
  types: ReadonlySet<ScalarType>;
  /** Canonical keys (see scalarKey) of the values `const` and `enum` allow. */
  allowed: ReadonlyArray<{ keys: ReadonlySet<string>; message: string }>;
  bounds: ReadonlyArray<{ accepts: (order: number) => boolean; limit: Decimal; message: string }>;
  multipleOf?: { divisor: Decimal; message: string };
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  format?: string;
}

interface ListRule {
  item: ScalarRule;
  minItems?: number;
  maxItems?: number;
  uniqueItems: boolean;
  /** Splits one wire value into items; undefined when each item is its own `name=value` pair. */
  delimiter?: RegExp | string;
}

interface CompiledParameter {
  name: string;
  in: OpenAPIParameterLocation;
  required: boolean;
  allowReserved: boolean;
  rule: { kind: "scalar"; scalar: ScalarRule } | { kind: "list"; list: ListRule };
}

/** What a JSON value must be: a part for each kind of value that its types allow. */
export interface BodyRule {
  expected: string;
  scalar?: ScalarRule;
  list?: { item: BodyRule; minItems?: number; maxItems?: number; uniqueItems: boolean };
  object?: { properties: ReadonlyMap<string, BodyRule>; required: readonly string[]; additional: BodyRule | boolean };
}

interface CompiledBody {
  required: boolean;
  content: ReadonlyMap<string, BodyRule | "unread">;
}

interface CompiledOperation {
  matched: OpenAPIMatchedOperation;
  parameters: CompiledParameter[];
  body?: CompiledBody;
}

interface CompiledRoute {
  pathTemplate: string;
  segments: CompiledSegment[];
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

interface PathSegmentText {
  /**
   * The segment with equivalent spellings made equal, per RFC 3986: unreserved %XX decoded, other %XX in upper case and
   * other characters percent-encoded. A "%" that starts no escape becomes "%%", so it never forms one with what follows.
   */
  key: string;
  /** The segment as sent, with non-pchar characters percent-encoded. */
  text: string;
  /** The offset in `text` for each offset in `key` where a character or escape starts or the segment ends. */
  textAt: ReadonlyMap<number, number>;
}

function readPathSegment(segment: string): PathSegmentText {
  let key = "";
  let text = "";
  const textAt = new Map<number, number>([[0, 0]]);
  const add = (keyPart: string, textPart: string) => {
    key += keyPart;
    text += textPart;
    textAt.set(key.length, text.length);
  };
  let i = 0;
  while (i < segment.length) {
    const escape = segment.slice(i, i + 3);
    if (/^%[0-9a-fA-F]{2}$/.test(escape)) {
      const decoded = String.fromCharCode(parseInt(escape.slice(1), 16));
      add(UNRESERVED_BYTE_RE.test(decoded) ? decoded : escape.toUpperCase(), escape);
      i += 3;
      continue;
    }
    const char = String.fromCodePoint(segment.codePointAt(i)!);
    i += char.length;
    if (char === "%") {
      add("%%", "%");
    } else if (PCHAR_NO_PCT_RE.test(char) || /^[\uD800-\uDFFF]$/.test(char)) {
      add(char, char);
    } else {
      for (const [byte] of encodeURIComponent(char).matchAll(/%../g)) add(byte, byte);
    }
  }
  return { key, text, textAt };
}

const normalizePathSegment = (segment: string): string => readPathSegment(segment).key;

function normalizeBasePath(basePath?: string): string {
  if (!basePath) return "";
  if (CONTROL_CHAR_RE.test(basePath) || !basePath.startsWith("/")) {
    throw new OpenAPIRequestValidatorContractError(`Invalid basePath '${basePath}': must start with '/'`);
  }
  let end = basePath.length;
  while (end > 1 && basePath[end - 1] === "/") end -= 1;
  if (end === 1) return "";
  return `/${splitPathSegments(basePath.slice(0, end)).map(normalizePathSegment).join("/")}`;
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

/**
 * Matches a partial segment left to right without backtracking, so the work is linear in the segment length. Literals
 * match by key, only where a character or escape starts; the captured values keep the text that was sent.
 */
function matchPartialSegment(
  segment: Extract<CompiledSegment, { kind: "partial" }>,
  { key, text, textAt }: PathSegmentText,
): string[] | null {
  const { literals, names } = segment;
  const head = literals[0]!;
  const tail = literals[names.length]!;
  const end = key.length - tail.length;
  if (key.length < segment.staticLength + names.length || !key.startsWith(head) || !key.endsWith(tail) || !textAt.has(end)) {
    return null;
  }
  const values: string[] = [];
  let pos = head.length;
  for (let i = 1; i < names.length; i += 1) {
    const literal = literals[i]!;
    let next = key.indexOf(literal, pos + 1);
    while (next !== -1 && !textAt.has(next)) next = key.indexOf(literal, next + 1);
    if (next === -1 || next >= end) return null;
    values.push(text.slice(textAt.get(pos), textAt.get(next)));
    pos = next + literal.length;
  }
  if (pos >= end) return null;
  values.push(text.slice(textAt.get(pos), textAt.get(end)));
  return values;
}

function segmentRank(segment: CompiledSegment): number {
  return segment.kind === "static" ? 2 : segment.kind === "partial" ? 1 : 0;
}

/** Orders routes by segment count, then most specific first. Comparing specificity across counts is not transitive. */
function compareRoutes(a: CompiledRoute, b: CompiledRoute): number {
  if (a.segments.length !== b.segments.length) return a.segments.length - b.segments.length;
  for (let i = 0; i < a.segments.length; i += 1) {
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
  pathTemplate: string,
  sources: { pathItem: OpenAPISource; operation: OpenAPISource },
): SourcedParameter[] {
  const merged = new Map<string, SourcedParameter>();
  const add = (list: Array<ParameterObject | { $ref: string }> | undefined, holder: OpenAPISource) => {
    if (!Array.isArray(list)) return;
    const listSource = holder.member("parameters");
    refuseTaken(listSource);
    for (const [index, entry] of list.entries()) {
      if (!entry || "$ref" in entry || (entry.in !== "path" && entry.in !== "query" && entry.in !== "header" && entry.in !== "cookie")) {
        throw new OpenAPIRequestValidatorContractError(`Unsupported parameter declaration in '${pathTemplate}'`);
      }
      const source = listSource.member(String(index));
      refuseRefSiblings(source, PARAMETER_FIELDS, `${entry.in} parameter '${entry.name}' of '${pathTemplate}'`);
      statedFields(source, ["name", "in"]);
      if (entry.in === "header" && isIgnoredHeaderParameter(entry.name)) continue;
      const supported: SupportedParameterObject = { ...entry, in: entry.in };
      const key = `${supported.in}:${supported.in === "header" ? supported.name.toLowerCase() : supported.name}`;
      merged.set(key, { param: supported, source });
    }
  };
  add(pathParams, sources.pathItem);
  add(opParams, sources.operation);
  return [...merged.values()];
}

function compileRoutes(document: OpenAPIDocument, facts: ContractFacts): CompiledRoute[] {
  const routes: CompiledRoute[] = [];
  const bodyRules = new Map<unknown, BodyRule>();
  let order = 0;

  refuseRefSiblings(facts.source, DOCUMENT_FIELDS, "document");
  const pathsSource = facts.source.member("paths");
  refuseRefSiblings(pathsSource, PATHS_FIELDS, "paths");
  for (const [pathTemplate, pathItem] of Object.entries(document.paths ?? {})) {
    if (pathTemplate.startsWith("x-") || !pathItem || typeof pathItem !== "object") continue;
    if (!pathTemplate.startsWith("/")) {
      throw new OpenAPIRequestValidatorContractError(
        `Invalid OpenAPI path '${pathTemplate}': paths must start with '/'`,
      );
    }
    const pathItemSource = pathsSource.member(pathTemplate);
    refuseRefSiblings(pathItemSource, PATH_ITEM_FIELDS, `path item '${pathTemplate}'`);
    const seenParams = new Set<string>();
    const segments = splitPathSegments(pathTemplate).map((segment) =>
      compileSegment(segment, pathTemplate, seenParams),
    );
    const operations = new Map<string, CompiledOperation>();
    for (const methodKey of HTTP_METHODS) {
      const operation = pathItem[methodKey];
      if (!operation || typeof operation !== "object") continue;
      const method = methodKey.toUpperCase();
      const operationSource = pathItemSource.member(methodKey);
      refuseRefSiblings(operationSource, OPERATION_FIELDS, `operation ${method} '${pathTemplate}'`);
      const sources = { pathItem: pathItemSource, operation: operationSource };
      const parameters = mergeParameters(pathItem.parameters, operation.parameters, pathTemplate, sources).map(({ param, source }) => {
        if (param.in === "path" && !seenParams.has(param.name)) {
          throw new OpenAPIRequestValidatorContractError(
            `Path parameter '${param.name}' does not appear in the path template '${pathTemplate}'`,
          );
        }
        return compileParameter(param, pathTemplate, facts, source);
      });
      for (const name of seenParams) {
        if (parameters.some((param) => param.in === "path" && param.name === name)) continue;
        throw new OpenAPIRequestValidatorContractError(
          `Path placeholder '${name}' has no path parameter declared for ${method} '${pathTemplate}'`,
        );
      }
      operations.set(method, {
        matched: { method, pathTemplate, operationId: operation.operationId, operation },
        parameters,
        body: compileRequestBody(operationSource, `request body of ${method} '${pathTemplate}'`, facts, bodyRules),
      });
    }
    if (operations.size === 0) continue;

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
  const segmentTexts = segments.map(readPathSegment);
  for (const route of routes) {
    if (route.segments.length !== segments.length) continue;
    const rawParams = new Map<string, string>();
    let matched = true;
    for (let i = 0; i < segments.length; i += 1) {
      const expected = route.segments[i]!;
      const raw = segments[i]!;
      const segmentText = segmentTexts[i]!;
      if (expected.kind === "static") {
        if (segmentText.key !== expected.literal) {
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
        const result = matchPartialSegment(expected, segmentText);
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

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day <= daysInMonth;
}

/**
 * True when the minute is the last one, in UTC, of a June or December that ended with a leap second, or that is too far
 * ahead to know.
 */
function canHoldLeapSecond(year: number, month: number, day: number, hour: number, minute: number, offset: number): boolean {
  const next = new Date(0);
  next.setUTCFullYear(year, month - 1, day);
  next.setUTCHours(hour, minute + 1 - offset);
  if (next.getUTCHours() !== 0 || next.getUTCMinutes() !== 0 || next.getUTCDate() !== 1) return false;
  const nextYear = next.getUTCFullYear();
  switch (next.getUTCMonth()) {
    case 6:
      return nextYear >= FIRST_UNLISTED_LEAP_SECOND_YEAR || JUNE_LEAP_SECONDS.has(nextYear);
    case 0:
      return nextYear > FIRST_UNLISTED_LEAP_SECOND_YEAR || DECEMBER_LEAP_SECONDS.has(nextYear - 1);
    default:
      return false;
  }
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

function checkStringFormat(value: string, format: string): string | null {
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
      const isUtc = tz === "Z" || tz === "z";
      const tzHour = isUtc ? 0 : Number(tz.slice(1, 3));
      const tzMinute = isUtc ? 0 : Number(tz.slice(4, 6));
      const offset = (tz.startsWith("-") ? -1 : 1) * (tzHour * 60 + tzMinute);
      const secondOk =
        second <= 59 ||
        (second === 60 && canHoldLeapSecond(Number(m[1]), Number(m[2]), Number(m[3]), hour, minute, offset));
      return hour <= 23 && minute <= 59 && tzHour <= 23 && tzMinute <= 59 && secondOk
        ? null
        : "Value must be a valid RFC 3339 date-time";
    }
    case "uri":
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || /\s/.test(value) || STRAY_PERCENT_RE.test(value)) {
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

/** Reads a decimal literal exactly, or returns null when it is not one of a supported length. */
function parseDecimal(raw: string): Decimal | null {
  const m = raw.length <= MAX_NUMBER_LENGTH ? NUMBER_RE.exec(raw) : null;
  if (!m) return null;
  const fraction = m[3] ?? m[4] ?? "";
  const digits = `${m[2] ?? ""}${fraction}`;
  const significant = digits.replace(/0+$/, "");
  if (significant === "") return { mantissa: 0n, exponent: 0 };
  return {
    mantissa: BigInt(`${m[1] === "-" ? "-" : ""}${significant}`),
    exponent: Number(m[5] ?? 0) - fraction.length + digits.length - significant.length,
  };
}

/** Reads a contract literal exactly: a decimal, or an integer in a notation JavaScript shares with YAML, such as 0x1F. */
function parseLiteral(text: string): Decimal | null {
  const decimal = parseDecimal(text);
  if (decimal || text.length > MAX_NUMBER_LENGTH) return decimal;
  try {
    return parseDecimal(BigInt(text).toString());
  } catch {
    return null;
  }
}

/**
 * Reads exactly a literal that YAML 1.1 resolved to `value` and JavaScript reads otherwise: with `_` between digits,
 * octal as 012, signed 0x1F or 0b11, or in base 60 as 1:30. Null when the text does not account for the value.
 */
function parseYaml11Literal(text: string, value: number): Decimal | null {
  if (text.length > MAX_NUMBER_LENGTH) return null;
  const digits = text.replaceAll("_", "");
  const body = digits.replace(/^[+-]/, "");
  let read: Decimal | null;
  if (/^0[0-7]+$/.test(body)) {
    read = parseLiteral(`0o${body.replace(/^0+(?=[0-7])/, "")}`);
  } else if (/^\d+(?::\d+)+(?:\.\d*)?$/.test(body)) {
    const [whole = "", fraction = ""] = body.split(".");
    read = parseDecimal(`${whole.split(":").reduce((sum, part) => sum * 60n + BigInt(part), 0n)}.${fraction}`);
  } else {
    read = parseLiteral(body);
  }
  if (!read) return null;
  const decimal = digits.startsWith("-") ? { ...read, mantissa: -read.mantissa } : read;
  return Number(`${decimal.mantissa}e${decimal.exponent}`) === value ? decimal : null;
}

/** The decimal a finite number stands for: its exact value for an integer, else its shortest literal. */
function numberToDecimal(value: number): Decimal {
  return parseDecimal(Number.isInteger(value) ? BigInt(value).toString() : String(value))!;
}

function sameDecimal(a: Decimal, b: Decimal): boolean {
  return a.mantissa === b.mantissa && a.exponent === b.exponent;
}

/** Scales two decimals to one exponent. Callers pass only values within the range of a finite number. */
function alignDecimals(a: Decimal, b: Decimal): [bigint, bigint] {
  const exponent = Math.min(a.exponent, b.exponent);
  const scale = (d: Decimal) => d.mantissa * 10n ** BigInt(d.exponent - exponent);
  return [scale(a), scale(b)];
}

/** A number of the contract: the decimal its text states, and that text for messages. */
interface ContractNumber {
  decimal: Decimal;
  text: string;
  /** False when only literals that JavaScript reads as another number, such as 012 under YAML 1.1, state it. */
  plain: boolean;
}

/** Contract numbers by parsed value; null when the contract text does not settle which decimal that value stands for. */
type ContractNumbers = ReadonlyMap<number, ContractNumber | null>;

/** What the contract as written states and its dereferenced document no longer shows. */
interface ContractFacts {
  numbers: ContractNumbers;
  /** The contract as its documents state it, read beside the dereferenced document. */
  source: OpenAPISource;
}

/** The number literals of a JSON text, in one pass that never goes back: strings are skipped, not matched. */
function* jsonNumberLiterals(text: string): Generator<string> {
  let i = 0;
  while (i < text.length) {
    const start = i;
    const char = text[i]!;
    i += 1;
    if (char === '"') {
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i += 1;
    } else if (char === "-" || (char >= "0" && char <= "9")) {
      while (i < text.length && "0123456789.eE+-".includes(text[i]!)) i += 1;
      yield text.slice(start, i);
    }
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Collects the exact decimals behind the numbers of a contract, which parsing rounds. Two literals that round to one
 * number cannot be told apart after parsing, so that number becomes null and a parameter that uses it is refused.
 */
function collectContractNumbers(
  input: string | object,
  externalReferences: ReadonlyMap<string, string> | undefined,
): ContractNumbers {
  const numbers = new Map<number, ContractNumber | null>();
  const add = (value: number, text: string, decimal: Decimal | null, plain = true) => {
    if (!Number.isFinite(value)) return;
    const known = numbers.get(value);
    const settled = decimal !== null && known !== null && (known === undefined || sameDecimal(known.decimal, decimal));
    if (!settled) numbers.set(value, null);
    else if (known === undefined || (plain && !known.plain)) numbers.set(value, { decimal, text, plain });
  };
  const addLiteral = (value: number, text: string) => {
    // YAML can read a text as another number than JavaScript does (YAML 1.1 reads 012 as 10). Such a literal does not
    // settle a parameter's number, but elsewhere it leaves an equal plain one in force.
    const plain = Number(text) === value;
    const decimal = plain ? parseLiteral(text) : parseYaml11Literal(text, value);
    // A literal that underflows to 0 has been rounded.
    add(value, text, value === 0 && decimal?.mantissa !== 0n ? null : decimal, plain);
  };
  const addText = (text: string) => {
    if (isJson(text)) {
      for (const literal of jsonNumberLiterals(text)) addLiteral(Number(literal), literal);
      return;
    }
    visit(parseDocument(text), {
      Scalar: (_key, node) => {
        if (isScalar(node) && typeof node.value === "number") addLiteral(node.value, node.source ?? "");
      },
    });
  };

  if (typeof input === "string") {
    // Trimmed as parseOpenAPI trims it: a leading space can change how YAML nests the rest.
    addText(input.trim());
  } else if (externalReferences?.size) {
    const seen = new Set<object>();
    const pending: unknown[] = [input];
    while (pending.length > 0) {
      const value = pending.pop();
      if (typeof value === "number" && Number.isFinite(value)) add(value, String(value), numberToDecimal(value));
      if (typeof value !== "object" || value === null || seen.has(value)) continue;
      seen.add(value);
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  for (const text of externalReferences?.values() ?? []) addText(text);
  return numbers;
}

function compareDecimals(a: Decimal, b: Decimal): number {
  const [left, right] = alignDecimals(a, b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function isMultipleOf(value: Decimal, divisor: Decimal): boolean {
  const [left, right] = alignDecimals(value, divisor);
  return left % right === 0n;
}

/** One key per distinct JSON scalar, so equal numbers share a key and `1` never equals `"1"`. */
function scalarKey(value: string | boolean | null | Decimal): string {
  if (typeof value === "string") return `s:${value}`;
  return typeof value === "object" && value !== null ? `n:${value.mantissa}e${value.exponent}` : String(value);
}

type ReadResult<T> = { ok: true; value: T; key: string } | { ok: false; messages: string[] };
type ScalarValue = string | number | bigint | boolean | null;

const rejected = (...messages: string[]): { ok: false; messages: string[] } => ({ ok: false, messages });

function checkAllowed(key: string, rule: ScalarRule): string[] {
  return rule.allowed.filter(({ keys }) => !keys.has(key)).map(({ message }) => message);
}

function readNumber(raw: string, rule: ScalarRule): ReadResult<ScalarValue> | null {
  if (raw.length > MAX_NUMBER_LENGTH) return rejected(`Value must be at most ${MAX_NUMBER_LENGTH} characters to be read as a number`);
  const sent = parseDecimal(raw);
  if (!sent) return null;
  const isInteger = sent.exponent >= 0;
  if (!isInteger && !rule.types.has("number")) return rejected("Expected type integer, received a fractional number");

  const parsed = sent.mantissa === 0n ? 0 : Number(raw);
  let value: number | bigint = parsed;
  if (rule.format === "int64") {
    const integer = isInteger && Number.isFinite(parsed) ? sent.mantissa * 10n ** BigInt(sent.exponent) : null;
    if (integer === null || integer < INT64_MIN || integer > INT64_MAX) return rejected("Value must be a valid 64-bit integer");
    if (!Number.isSafeInteger(parsed)) value = integer;
  } else if (!Number.isFinite(parsed) || !sameDecimal(numberToDecimal(parsed), sent)) {
    return rejected(
      isInteger
        ? "Integer value is outside the exactly representable range"
        : "Number has more precision than can be represented exactly",
    );
  }

  const key = scalarKey(sent);
  const messages = checkAllowed(key, rule);
  for (const { accepts, limit, message } of rule.bounds) {
    if (!accepts(compareDecimals(sent, limit))) messages.push(message);
  }
  if (rule.multipleOf && !isMultipleOf(sent, rule.multipleOf.divisor)) messages.push(rule.multipleOf.message);
  if (rule.format === "int32" && (!isInteger || parsed < -2147483648 || parsed > 2147483647)) {
    messages.push("Value must be a 32-bit signed integer");
  }
  return messages.length > 0 ? { ok: false, messages } : { ok: true, value, key };
}

function readString(raw: string, rule: ScalarRule): ReadResult<ScalarValue> {
  const key = scalarKey(raw);
  const messages = checkAllowed(key, rule);
  if (rule.minLength !== undefined || rule.maxLength !== undefined) {
    const length = [...raw].length;
    if (rule.minLength !== undefined && length < rule.minLength) messages.push(`String length must be at least ${rule.minLength}`);
    if (rule.maxLength !== undefined && length > rule.maxLength) messages.push(`String length must be at most ${rule.maxLength}`);
  }
  if (rule.pattern) {
    // A character takes at most two UTF-16 units, so a much longer value is refused without counting.
    const tooLong = raw.length > 2 * MAX_PATTERN_VALUE_LENGTH || [...raw].length > MAX_PATTERN_VALUE_LENGTH;
    if (tooLong) messages.push(`String length must be at most ${MAX_PATTERN_VALUE_LENGTH} for a value with a pattern`);
    else if (!rule.pattern.test(raw)) messages.push(`String does not match pattern '${rule.pattern.source}'`);
  }
  const formatError = rule.format === undefined ? null : checkStringFormat(raw, rule.format);
  if (formatError) messages.push(formatError);
  return messages.length > 0 ? { ok: false, messages } : { ok: true, value: raw, key };
}

function readLiteral(value: boolean | null, rule: ScalarRule): ReadResult<ScalarValue> {
  const key = scalarKey(value);
  const messages = checkAllowed(key, rule);
  return messages.length > 0 ? { ok: false, messages } : { ok: true, value, key };
}

/** Reads one wire value as the first declared type that accepts it, trying string before the others. */
function readScalar(raw: string, rule: ScalarRule): ReadResult<ScalarValue> {
  const { types } = rule;
  const results: ReadResult<ScalarValue>[] = [];
  if (types.has("string")) results.push(readString(raw, rule));
  if (types.has("boolean") && (raw === "true" || raw === "false")) results.push(readLiteral(raw === "true", rule));
  if (types.has("integer") || types.has("number")) {
    const read = readNumber(raw, rule);
    if (read) results.push(read);
  }
  if (types.has("null") && raw === "null") results.push(readLiteral(null, rule));
  return results.find((result) => result.ok) ?? results[0] ?? rejected(`Expected type ${[...types].join(" | ")}`);
}

const SCALAR_TYPES: ReadonlySet<unknown> = new Set<ScalarType>(["string", "number", "integer", "boolean", "null"]);
const isAnyValue = () => true;
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const isBound = (value: unknown) => isNumber(value) || typeof value === "boolean";
const isText = (value: unknown) => typeof value === "string";

const COUNT_KEYWORDS = ["minLength", "maxLength", "minItems", "maxItems"] as const;

/** The keywords this validator reads from a parameter schema, with the values each accepts. */
const VALIDATION_KEYWORDS = new Map<string, (value: unknown) => boolean>([
  ...COUNT_KEYWORDS.map((key) => [key, isCount] as const),
  ...["minimum", "maximum"].map((key) => [key, isNumber] as const),
  // OpenAPI 3.0 documents keep their boolean form after upconversion.
  ...["exclusiveMinimum", "exclusiveMaximum"].map((key) => [key, isBound] as const),
  ["multipleOf", (value) => isNumber(value) && (value as number) > 0],
  ["pattern", isText],
  ["format", isText],
  ["enum", Array.isArray],
  ["uniqueItems", (value) => typeof value === "boolean"],
  ...["type", "const", "items"].map((key) => [key, isAnyValue] as const),
]);

/** The fields this validator reads from each object between the document and a parameter schema. */
const PARAMETER_FIELDS: ReadonlySet<string> = new Set([
  "name", "in", "required", "schema", "content", "style", "explode", "allowReserved", "allowEmptyValue",
]);
const OPERATION_FIELDS: ReadonlySet<string> = new Set(["parameters", "requestBody"]);
const PATH_ITEM_FIELDS: ReadonlySet<string> = new Set([...HTTP_METHODS, "parameters"]);
const DOCUMENT_FIELDS: ReadonlySet<string> = new Set(["paths"]);
const PATHS_FIELDS = { has: (field: string) => field.startsWith("/") };

/**
 * Dereferencing let a field beside a `$ref` replace the same field of the referenced object, so its limits may be gone.
 * Also refuses an object that a pointer found under a name beside a `$ref`: it can replace a definition in the same way.
 */
function refuseRefSiblings(source: OpenAPISource, fields: { has(field: string): boolean }, what: string): void {
  const siblings = [...new Set(source.refSiblings)].filter((field) => fields.has(field));
  if (siblings.length) {
    throw new OpenAPIRequestValidatorContractError(
      `Unsupported ${what}: ${siblings.map((field) => `'${field}'`).join(", ")} beside a $ref`,
    );
  }
  refuseTaken(source);
}

function refuseTaken(source: OpenAPISource): void {
  if (source.takenIn) throw new OpenAPIRequestValidatorContractError(`Unsupported ${source.takenIn}: a $ref directly inside`);
  if (source.notObject) throw new OpenAPIRequestValidatorContractError(`Unsupported ${source.notObject}: its $ref does not lead to an object`);
}

/** The fields of an object, and the items of those that are lists, as the documents state them. Refuses one found beside a `$ref`. */
function statedFields(source: OpenAPISource, fields: Iterable<string>): Record<string, unknown> {
  const stated = (member: OpenAPISource): unknown => {
    refuseTaken(member);
    return Array.isArray(member.value) ? member.value.map((_item, index) => stated(member.member(String(index)))) : member.value;
  };
  return Object.fromEntries([...fields].map((field) => [field, stated(source.member(field))]));
}

/** The schema keywords a parameter may use: those above and annotations. Every other keyword is refused. */
const SCHEMA_KEYWORDS = new Map<string, (value: unknown) => boolean>([
  ...VALIDATION_KEYWORDS,
  ...[
    "$schema", "$id", "$anchor", "$comment", "$defs", "definitions", "title", "description", "default", "examples",
    "example", "deprecated", "readOnly", "writeOnly", "nullable", "xml", "externalDocs", "contentEncoding",
    "contentMediaType", "contentSchema",
  ].map((key) => [key, isAnyValue] as const),
]);

const isFalse = (value: unknown) => value === false;

/** The formats checked on a value. A parameter ignores any other; in a body schema it is refused. */
const CHECKED_FORMATS: ReadonlySet<unknown> = new Set([
  "uuid", "email", "date", "date-time", "uri", "ipv4", "ipv6", "int32", "int64",
]);

/** The keywords a body schema may use. Those that cannot be applied exactly to a request body are left out. */
const BODY_KEYWORDS = new Map<string, (value: unknown) => boolean>([
  ...[...SCHEMA_KEYWORDS].filter(([key]) => key !== "$id" && !key.startsWith("content")),
  ["format", (value) => CHECKED_FORMATS.has(value)],
  // OpenAPI 3.0 and 3.1 disagree on a required property that is read-only, and 3.1 has no `nullable`.
  ["readOnly", isFalse],
  ["nullable", isFalse],
  ["properties", isPlainRecord],
  ["required", (value) => Array.isArray(value) && value.every(isText)],
  ["additionalProperties", (value) => typeof value === "boolean" || isPlainRecord(value)],
]);
const BODY_ANNOTATIONS = new Set([...BODY_KEYWORDS.keys()].filter((key) =>
  !VALIDATION_KEYWORDS.has(key) && !["readOnly", "nullable", "properties", "required", "additionalProperties"].includes(key)));
/** What may not stand beside the `$ref` of a body schema: everything but annotations. */
const BODY_REF_SIBLINGS = { has: (field: string) => !field.startsWith("x-") && !BODY_ANNOTATIONS.has(field) };
const ANY_FIELD = { has: () => true };

/** Reads a schema from the documents as written, which the resolved copy need not match beside a `$ref`. */
function readSchema(where: string, facts: ContractFacts, source: OpenAPISource, inBody = false): Record<string, unknown> {
  const supported = inBody ? BODY_KEYWORDS : SCHEMA_KEYWORDS;
  refuseRefSiblings(source, inBody ? BODY_REF_SIBLINGS : VALIDATION_KEYWORDS, `schema for ${where}`);
  if (!isPlainRecord(source.value)) {
    throw new OpenAPIRequestValidatorContractError(`Unsupported schema for ${where}: declare a schema object with a type`);
  }
  // The items matter only to a list, which reads them as a schema.
  const keywords = Object.keys(source.value).filter((key) => key !== "items" && (VALIDATION_KEYWORDS.has(key) || (inBody && supported.has(key) && !BODY_ANNOTATIONS.has(key))));
  const schema = { ...Object.fromEntries(source.refSiblings.map((key) => [key, undefined])), ...source.value, ...statedFields(source, keywords) };
  if (!inBody && [schema.type].flat().includes("object")) {
    throw new OpenAPIRequestValidatorContractError(`Unsupported object schema for ${where}`);
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key.startsWith("x-")) continue;
    const accepts = supported.get(key);
    if (!accepts) throw new OpenAPIRequestValidatorContractError(`Unsupported schema keyword '${key}' for ${where}`);
    if (!accepts(value)) throw new OpenAPIRequestValidatorContractError(`Invalid value of schema keyword '${key}' for ${where}`);
  }
  for (const key of COUNT_KEYWORDS) checkCount(schema, key, where, facts);
  return schema;
}

/** The decimal the contract text states for a number a parameter uses. Throws when the text does not settle it. */
function exactNumber(value: number, where: string, { numbers }: ContractFacts): ContractNumber {
  const known = numbers.get(value);
  if (known === null || known?.plain === false) {
    throw new OpenAPIRequestValidatorContractError(
      `Unsupported schema for ${where}: the contract text does not give one exact value for the number ${value}`,
    );
  }
  return known ?? { decimal: numberToDecimal(value), text: String(value), plain: true };
}

/** Throws when parsing rounded a length or item limit to the count that readSchema sees. */
function checkCount(schema: Record<string, unknown>, key: string, where: string, facts: ContractFacts): void {
  const value = schema[key];
  if (typeof value !== "number") return;
  const { decimal, text } = exactNumber(value, where, facts);
  if (!sameDecimal(decimal, numberToDecimal(value))) {
    throw new OpenAPIRequestValidatorContractError(
      `Unsupported schema for ${where}: '${key}' is written as ${text}, which is not a whole number`,
    );
  }
}

function compileScalar(schema: Record<string, unknown>, where: string, facts: ContractFacts): ScalarRule {
  const refuse = (detail: string) => new OpenAPIRequestValidatorContractError(`Unsupported schema for ${where}: ${detail}`);
  const exact = (value: number) => exactNumber(value, where, facts);
  const print = (value: unknown) => (typeof value === "number" ? exact(value).text : JSON.stringify(value));

  const constants: Array<{ values: unknown[]; message: string }> = [];
  if (Object.hasOwn(schema, "const")) {
    constants.push({ values: [schema.const], message: `Value must equal ${print(schema.const)}` });
  }
  if (Array.isArray(schema.enum)) {
    constants.push({ values: schema.enum, message: `Value must be one of [${schema.enum.map(print).join(",")}]` });
  }
  const types = new Set<ScalarType>();
  const allowed = constants.map(({ values, message }) => {
    const keys = values.map((value) => {
      if (value !== null && typeof value !== "string" && typeof value !== "boolean" && !isNumber(value)) {
        throw refuse("const and enum values must be scalars");
      }
      if (schema.type === undefined) types.add(value === null ? "null" : (typeof value as ScalarType));
      return scalarKey(typeof value === "number" ? exact(value).decimal : (value as string | boolean | null));
    });
    return { keys: new Set(keys), message };
  });
  for (const type of schema.type === undefined ? [] : [schema.type].flat()) {
    if (!SCALAR_TYPES.has(type)) throw refuse(`type '${String(type)}' is not supported for a single value`);
    types.add(type as ScalarType);
  }
  if (types.size === 0) throw refuse("declare a type");

  const bounds: Array<ScalarRule["bounds"][number]> = [];
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = schema;
  const bound = (limit: unknown, accepts: (order: number) => boolean, label: string) => {
    if (typeof limit !== "number") return;
    const { decimal, text } = exact(limit);
    bounds.push({ accepts, limit: decimal, message: `Value must be ${label} ${text}` });
  };
  const above = (order: number) => order > 0;
  const below = (order: number) => order < 0;
  if (exclusiveMinimum === true) bound(minimum, above, "greater than");
  else bound(minimum, (order) => order >= 0, "at least");
  if (exclusiveMaximum === true) bound(maximum, below, "less than");
  else bound(maximum, (order) => order <= 0, "at most");
  bound(exclusiveMinimum, above, "greater than");
  bound(exclusiveMaximum, below, "less than");

  let pattern: RegExp | undefined;
  if (typeof schema.pattern === "string") {
    try {
      pattern = compileBoundedPattern(schema.pattern);
    } catch (error) {
      throw refuse(`pattern '${schema.pattern}' ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    types,
    allowed,
    bounds,
    ...(typeof multipleOf === "number"
      ? { multipleOf: { divisor: exact(multipleOf).decimal, message: `Value must be a multiple of ${exact(multipleOf).text}` } }
      : {}),
    minLength: schema.minLength as number | undefined,
    maxLength: schema.maxLength as number | undefined,
    pattern,
    format: schema.format as string | undefined,
  };
}

/**
 * Compiles a body schema and those it refers to. Each schema object of the documents is compiled once, from a work list,
 * so a recursive schema gives a rule that refers to itself and the work is bounded by the size of the documents. `known`
 * holds the rules of earlier calls and takes those of this one when all its schemas are supported.
 *
 * As for parameters, a schema states its `type`, or implies it with scalar `const` or `enum` values; a list states its
 * `items`; `const` and `enum` do not go with an object or list type; and beside a `$ref` stand only annotations. Every
 * other schema is refused, so none is applied in part.
 */
export function compileBodySchema(root: OpenAPISource, rootName: string, facts: ContractFacts, known: Map<unknown, BodyRule>): BodyRule {
  const pending: Array<{ source: OpenAPISource; where: string; rule: BodyRule }> = [];
  const added = new Map<unknown, BodyRule>();
  const ruleOf = (source: OpenAPISource, where: string): BodyRule => {
    refuseRefSiblings(source, BODY_REF_SIBLINGS, `schema for ${where}`);
    let rule = known.get(source.value) ?? added.get(source.value);
    if (!rule) {
      rule = { expected: "" };
      added.set(source.value, rule);
      pending.push({ source, where, rule });
    }
    return rule;
  };
  const compiled = ruleOf(root, rootName);
  for (const { source, where, rule } of pending) {
    const refuse = (detail: string) => new OpenAPIRequestValidatorContractError(`Unsupported schema for ${where}: ${detail}`);
    const schema = readSchema(where, facts, source, true);
    const types = schema.type === undefined ? [] : [schema.type].flat();
    const [isObject, isList] = [types.includes("object"), types.includes("array")];
    for (const key of isObject ? [] : ["properties", "required", "additionalProperties"]) {
      if (schema[key] !== undefined) throw refuse(`'${key}' without type 'object'`);
    }
    if (!isList && schema.items !== undefined) throw refuse("'items' without type 'array'");
    if ((isObject || isList) && (Object.hasOwn(schema, "const") || schema.enum !== undefined)) throw refuse("const or enum on an object or list");

    const scalars = types.filter((type) => type !== "object" && type !== "array");
    if (scalars.length > 0 || !(isObject || isList)) {
      rule.scalar = compileScalar(schema.type === undefined ? schema : { ...schema, type: scalars }, where, facts);
    }
    if (isList) {
      const items = source.member("items");
      const itemTypes = [items.member("type").value].flat();
      if (schema.uniqueItems === true && (itemTypes.includes("object") || itemTypes.includes("array"))) {
        throw refuse("uniqueItems on a list of objects or lists");
      }
      rule.list = {
        item: ruleOf(items, `the items of ${where}`),
        minItems: schema.minItems as number | undefined,
        maxItems: schema.maxItems as number | undefined,
        uniqueItems: schema.uniqueItems === true,
      };
    }
    if (isObject) {
      const properties = source.member("properties");
      refuseRefSiblings(properties, ANY_FIELD, `properties for ${where}`);
      const { additionalProperties = true } = schema;
      rule.object = {
        properties: new Map(Object.keys(schema.properties ?? {}).map((name) => [name, ruleOf(properties.member(name), `'${name}' of ${where}`)])),
        required: [...new Set((schema.required ?? []) as string[])],
        additional: typeof additionalProperties === "boolean"
          ? additionalProperties
          : ruleOf(source.member("additionalProperties"), `the additional properties of ${where}`),
      };
    }
    rule.expected = `Expected type ${[...(rule.scalar?.types ?? []), ...(isObject ? ["object"] : []), ...(isList ? ["array"] : [])].join(" | ")}`;
  }
  for (const [schema, rule] of added) known.set(schema, rule);
  return compiled;
}

/** The most levels of objects and lists a JSON body may nest. */
const MAX_BODY_DEPTH = 64;
/** The most issues reported for one body. */
const MAX_BODY_ISSUES = 100;
const ANY_NUMBER: ScalarRule = { types: new Set(["number"]), allowed: [], bounds: [] };

/** A place in a body. Below a name that the contract does not declare it stays where it is, so that no name is echoed. */
interface BodyPlace {
  pointer: string;
  declared: boolean;
}

/**
 * Reads a JSON text against a rule in one pass, so that a number is judged by its digits and a repeated name is seen.
 * A number that JavaScript cannot hold exactly is an issue in undeclared properties too. `value` is the parsed body when
 * there are no issues.
 */
export function readJsonBody(text: string, root: BodyRule): { value: unknown; issues: OpenAPIBodyValidationIssue[] } {
  const refused = (code: OpenAPIBodyIssueCode, path: string, message: string) =>
    ({ value: undefined, issues: [{ code, location: "body" as const, path, message }] });
  // The reading below relies on a valid syntax. The parser's own message can quote the body.
  if (!isJson(text)) return refused("malformed_body", "", "Body must be valid JSON");
  const issues: OpenAPIBodyValidationIssue[] = [];
  let at = 0;
  const report = ({ pointer }: BodyPlace, ...messages: string[]) => {
    for (const message of messages) {
      if (issues.length < MAX_BODY_ISSUES) issues.push({ code: "invalid_body", location: "body", path: pointer, message });
    }
  };
  const inside = ({ pointer, declared }: BodyPlace, name?: string | number): BodyPlace =>
    declared && name !== undefined
      ? { pointer: `${pointer}/${String(name).replaceAll("~", "~0").replaceAll("/", "~1")}`, declared }
      : { pointer, declared: false };
  const skipSpace = () => {
    while (text.charCodeAt(at) <= 0x20) at += 1;
  };
  /** Moves past `char` when it comes next. */
  const eat = (char: string) => {
    skipSpace();
    if (text[at] !== char) return false;
    at += 1;
    return true;
  };
  const readText = (): string => {
    const start = at;
    at += 1;
    while (text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    at += 1;
    return JSON.parse(text.slice(start, at)) as string;
  };
  const readSingle = (rule: BodyRule | undefined): ReadResult<ScalarValue> => {
    const types = rule?.scalar?.types;
    const mismatch = rejected(rule?.expected ?? "");
    if (text[at] === '"') {
      const value = readText();
      if (!rule) return { ok: true, value, key: "" };
      return types?.has("string") ? readString(value, rule.scalar!) : mismatch;
    }
    for (const value of [true, false, null]) {
      if (!text.startsWith(String(value), at)) continue;
      at += String(value).length;
      if (!rule) return { ok: true, value, key: "" };
      return types?.has(value === null ? "null" : "boolean") ? readLiteral(value, rule.scalar!) : mismatch;
    }
    const start = at;
    while (at < text.length && "0123456789.eE+-".includes(text[at]!)) at += 1;
    if (rule && !types?.has("number") && !types?.has("integer")) return mismatch;
    return readNumber(text.slice(start, at), rule?.scalar ?? ANY_NUMBER) ?? mismatch;
  };
  const readList = (rule: BodyRule | undefined, place: BodyPlace, depth: number): unknown[] => {
    const values: unknown[] = [];
    const keys = new Set<string>();
    while (!eat("]")) {
      const read = readValue(rule?.list?.item, inside(place, values.length), depth);
      values.push(read.value);
      // An item that failed has no key; its own place gives it one, so it never counts as repeated.
      if (rule?.list?.uniqueItems) keys.add(read.key ?? `invalid ${values.length}`);
      eat(",");
    }
    if (rule?.list) {
      const { minItems = 0, maxItems = Infinity, uniqueItems } = rule.list;
      if (values.length < minItems) report(place, `Array must contain at least ${minItems} item(s)`);
      if (values.length > maxItems) report(place, `Array must contain at most ${maxItems} item(s)`);
      if (uniqueItems && keys.size < values.length) report(place, "Array items must be unique");
    }
    return values;
  };
  const readObject = (rule: BodyRule | undefined, place: BodyPlace, depth: number): Record<string, unknown> => {
    const value: Record<string, unknown> = {};
    while (!eat("}")) {
      skipSpace();
      const name = readText();
      eat(":");
      if (Object.hasOwn(value, name)) report(place, "Object must not repeat a property name");
      const property = rule?.object?.properties.get(name);
      const additional = rule?.object?.additional ?? true;
      if (!property && additional === false) report(place, "Object must not have properties that are not declared");
      const propertyRule = property ?? (typeof additional === "object" ? additional : undefined);
      setDataProperty(value, name, readValue(propertyRule, inside(place, property && name), depth).value);
      eat(",");
    }
    for (const name of rule?.object?.required ?? []) {
      // Each name is then either in the text or an issue, which keeps the work linear in the text.
      if (issues.length === MAX_BODY_ISSUES) break;
      if (!Object.hasOwn(value, name)) report(place, `Required property '${name}' is missing`);
    }
    return value;
  };
  const readValue = (rule: BodyRule | undefined, place: BodyPlace, depth: number): { value: unknown; key?: string } => {
    skipSpace();
    const isObject = text[at] === "{";
    if (!isObject && text[at] !== "[") {
      const read = readSingle(rule);
      if (read.ok) return read;
      report(place, ...read.messages);
      return { value: undefined };
    }
    if (depth === MAX_BODY_DEPTH) throw new BodyDepthError(place.pointer);
    at += 1;
    if (rule && !(isObject ? rule.object : rule.list)) report(place, rule.expected);
    return { value: (isObject ? readObject : readList)(rule, place, depth + 1) };
  };
  try {
    const { value } = readValue(root, { pointer: "", declared: true }, 0);
    return { value: issues.length === 0 ? value : undefined, issues };
  } catch (error) {
    if (!(error instanceof BodyDepthError)) throw error;
    return refused("invalid_body", error.pointer, `Body must not nest objects and lists more than ${MAX_BODY_DEPTH} levels deep`);
  }
}

class BodyDepthError extends Error {
  constructor(readonly pointer: string) {
    super();
  }
}

/** Compiles the request body an operation declares, refusing any content type or schema this validator cannot apply exactly. */
function compileRequestBody(
  operation: OpenAPISource,
  where: string,
  facts: ContractFacts,
  known: Map<unknown, BodyRule>,
): CompiledBody | undefined {
  const source = operation.member("requestBody");
  refuseRefSiblings(source, new Set(["content", "required"]), where);
  if (source.value === undefined) return undefined;
  const refuse = (detail: string) => new OpenAPIRequestValidatorContractError(`Unsupported ${detail} for ${where}`);
  const { required = false } = statedFields(source, ["required"]);
  if (typeof required !== "boolean") throw refuse("value of 'required'");
  const declared = source.member("content");
  refuseRefSiblings(declared, ANY_FIELD, `content for ${where}`);
  if (!isPlainRecord(declared.value) || Object.keys(declared.value).length === 0) throw refuse("empty content");

  const content = new Map<string, BodyRule | "unread">();
  for (const name of Object.keys(declared.value)) {
    const mediaType = name.toLowerCase();
    const kind = bodyKindOf(name);
    if (!kind || content.has(mediaType)) throw refuse(`content type '${name}'`);
    const media = declared.member(name);
    refuseRefSiblings(media, new Set(["schema"]), `content type '${name}' for ${where}`);
    const schema = media.member("schema");
    if (kind === "json") {
      content.set(mediaType, compileBodySchema(schema, `'${name}' ${where}`, facts, known));
      continue;
    }
    // Binary data has no schema in OpenAPI 3.1, and this one in 3.0.
    refuseRefSiblings(schema, BODY_REF_SIBLINGS, `schema for '${name}' ${where}`);
    const { type, format } = statedFields(schema, ["type", "format"]);
    const isBinary = isPlainRecord(schema.value) && type === "string" && format === "binary" &&
      Object.keys(schema.value).every((key) => key === "type" || key === "format" || !BODY_REF_SIBLINGS.has(key));
    if (schema.value !== undefined && !isBinary) throw refuse(`schema of content type '${name}'`);
    content.set(mediaType, kind);
  }
  return { required, content };
}

type BodyOutcome =
  | { ok: true; body: OpenAPIValidatedBody }
  | { ok: false; code: OpenAPIBodyIssueCode; issues: OpenAPIBodyValidationIssue[] };

const BODY_STATUS = {
  missing_body: 400, malformed_body: 400, invalid_body: 400, body_too_large: 413, unsupported_content_type: 415,
} as const;

const bodyFailure = (code: OpenAPIBodyIssueCode, message: string): BodyOutcome =>
  ({ ok: false, code, issues: [{ code, location: "body", path: "", message }] });

/** Reads and checks the body of a request whose parameters are valid; undefined when it cannot be read. */
async function readRequestBody(
  request: Request | OpenAPIRequestInput,
  headers: ParameterSource,
  { required, content }: CompiledBody,
  maxBodyBytes: number,
): Promise<BodyOutcome | undefined> {
  const header = (name: string) => {
    const own = headers.byKey.get(name) ?? [];
    return own.length === 1 ? own[0]!.value : "";
  };
  const { body, bodyUsed } = request as { body?: unknown; bodyUsed?: unknown };
  if (bodyUsed === true || (body as { locked?: unknown } | null | undefined)?.locked === true) {
    return undefined;
  }
  if (body instanceof ReadableStream) {
    try {
      // Refuses a stream that was read before, which `bodyUsed` of a plain input need not tell, and does not read it itself.
      new Response(body as ReadableStream<Uint8Array>);
    } catch {
      void body.cancel().catch(() => undefined);
      return undefined;
    }
  }

  const contentType = readContentType(header("content-type"));
  const rule = contentType === undefined ? undefined : content.get(contentType);
  if (rule === "unread" && body !== undefined && body !== null) return { ok: true, body: { kind: "unread", contentType: contentType! } };
  // Without a supported type, one byte is enough to tell a body from none.
  const length = header("content-length");
  const bytes = await readBodyBytes(body, rule ? maxBodyBytes : 0, /^\d+$/.test(length) && Number(length) > maxBodyBytes);
  if (bytes === "unreadable") return undefined;
  if (bytes === "too_large") {
    return rule
      ? bodyFailure("body_too_large", `Request body must be at most ${maxBodyBytes} bytes`)
      : bodyFailure("unsupported_content_type", `Request Content-Type must be one of: ${[...content.keys()].join(", ")}`);
  }
  if (bytes.length === 0) return required ? bodyFailure("missing_body", "Required request body is missing") : { ok: true, body: { kind: "absent" } };

  try {
    const { value, issues } = readJsonBody(new TextDecoder("utf-8", { fatal: true }).decode(bytes), rule as BodyRule);
    if (issues.length > 0) return { ok: false, code: issues[0]!.code, issues };
    return { ok: true, body: { kind: "json", contentType: contentType!, value, bytes } };
  } catch {
    return bodyFailure("malformed_body", "Request body must be UTF-8 text");
  }
}

const LIST_STYLES: Record<OpenAPIParameterLocation, readonly string[]> = {
  path: ["simple"],
  query: ["form", "spaceDelimited", "pipeDelimited"],
  header: ["simple"],
  cookie: ["form"],
};
const DELIMITERS: Record<string, RegExp | string> = {
  simple: ",",
  form: ",",
  spaceDelimited: /\+|%20| /i,
  pipeDelimited: /\||%7C/i,
};

/** Compiles one parameter, refusing any declaration this validator cannot read exactly. */
function compileParameter(
  param: SupportedParameterObject,
  pathTemplate: string,
  facts: ContractFacts,
  source: OpenAPISource,
): CompiledParameter {
  statedFields(source, PARAMETER_FIELDS);
  const where = `${param.in} parameter '${param.name}' of '${pathTemplate}'`;
  const refuse = (detail: string) => new OpenAPIRequestValidatorContractError(`Unsupported ${detail} for ${where}`);
  if (param.content !== undefined) throw refuse("content");
  if (param.allowEmptyValue === true) throw refuse("allowEmptyValue");

  const formLocation = param.in === "query" || param.in === "cookie";
  const style = param.style ?? (formLocation ? "form" : "simple");
  const schema = readSchema(where, facts, source.member("schema"));
  // A nullable list has type ["array", "null"]; its wire form is always a list.
  const types = [schema.type].flat();
  const isList = types.includes("array") && types.every((type) => type === "array" || type === "null");
  if (!LIST_STYLES[param.in].includes(style) || (!isList && style.endsWith("Delimited"))) throw refuse(`style '${style}'`);

  const compiled = {
    name: param.name,
    in: param.in,
    required: param.required === true || param.in === "path",
    allowReserved: param.in === "query" && param.allowReserved === true,
  };
  if (!isList) return { ...compiled, rule: { kind: "scalar", scalar: compileScalar(schema, where, facts) } };

  if (Object.hasOwn(schema, "const") || schema.enum !== undefined) throw refuse("const or enum on a list");
  const exploded = formLocation && (param.explode ?? style === "form");
  // With allowReserved, a delimiter inside an item looks the same as one between items.
  if (compiled.allowReserved && !exploded) throw refuse("allowReserved on a delimited list");
  const itemsOf = `the items of ${where}`;
  return {
    ...compiled,
    rule: {
      kind: "list",
      list: {
        item: compileScalar(readSchema(itemsOf, facts, source.member("schema").member("items")), itemsOf, facts),
        minItems: schema.minItems as number | undefined,
        maxItems: schema.maxItems as number | undefined,
        uniqueItems: schema.uniqueItems === true,
        delimiter: exploded ? undefined : DELIMITERS[style],
      },
    },
  };
}

interface WireEntry {
  value: string;
  encoded: boolean;
}

/** Wire values for one parameter location by name, each with its own encoding state. */
interface ParameterSource {
  byKey: Map<string, WireEntry[]>;
  decode: (raw: string) => string;
}

const decodeQueryComponent = (raw: string) => decodeURIComponent(raw.replace(/\+/g, " "));

/** Splits a parameter's own wire entries into decoded items. Throws URIError on malformed encoding. */
function listParts(param: CompiledParameter, list: ListRule, own: WireEntry[], decode: (entry: WireEntry) => string): string[] | string {
  const { delimiter } = list;
  if (param.in === "header") return own.flatMap((entry) => entry.value.split(",").map(trimOptionalWhitespace));
  if (delimiter === undefined) return own.map(decode);
  if (own.length > 1) return `Duplicate values are not allowed for non-exploded ${param.in} parameter '${param.name}'`;
  const { value, encoded } = own[0]!;
  if (!encoded) return `Delimited ${param.in} parameter '${param.name}' requires a raw query string to preserve encoded delimiters`;
  return value.split(delimiter).map((part) => decode({ value: part, encoded }));
}

type ParameterIssue = { message: string; path?: string };

/** Reads one parameter from its own wire entries only; undefined when the request does not send it. */
function readParameter(
  param: CompiledParameter,
  source: ParameterSource,
): { ok: true; value: unknown } | { ok: false; issues: ParameterIssue[] } | undefined {
  const own = source.byKey.get(param.in === "header" ? param.name.toLowerCase() : param.name);
  if (own === undefined) return undefined;
  const fail = (...messages: string[]) => ({ ok: false as const, issues: messages.map((message) => ({ message })) });
  // allowReserved sends "+" as itself, so only the default form encoding reads it as a space.
  const decodeValue = param.allowReserved ? decodeURIComponent : source.decode;
  const decode = (entry: WireEntry) => (entry.encoded ? decodeValue(entry.value) : entry.value);

  try {
    if (param.rule.kind === "scalar") {
      if (own.length > 1 && param.in !== "header") {
        return fail(`Duplicate values are not allowed for scalar ${param.in} parameter '${param.name}'`);
      }
      const read = readScalar(param.in === "header" ? own.map((entry) => entry.value).join(", ") : decode(own[0]!), param.rule.scalar);
      return read.ok ? { ok: true, value: read.value } : fail(...read.messages);
    }

    const { list } = param.rule;
    const parts = listParts(param, list, own, decode);
    if (typeof parts === "string") return fail(parts);
    if (list.maxItems !== undefined && parts.length > list.maxItems) {
      return fail(`Array must contain at most ${list.maxItems} item(s)`);
    }
    const issues: ParameterIssue[] = [];
    if (list.minItems !== undefined && parts.length < list.minItems) {
      issues.push({ message: `Array must contain at least ${list.minItems} item(s)` });
    }
    const values: ScalarValue[] = [];
    const keys = new Set<string>();
    for (const [index, part] of parts.entries()) {
      const read = readScalar(part, list.item);
      if (read.ok) {
        values.push(read.value);
        keys.add(read.key);
      } else {
        for (const message of read.messages) issues.push({ message, path: `[${index}]` });
      }
    }
    if (list.uniqueItems && keys.size < values.length) issues.push({ message: "Array items must be unique" });
    return issues.length > 0 ? { ok: false, issues } : { ok: true, value: values };
  } catch (error) {
    const problem = error instanceof URIError ? "contains malformed percent-encoding" : "could not be validated";
    return fail(`${param.in} parameter '${param.name}' ${problem}`);
  }
}

function createSource(decode: (raw: string) => string): ParameterSource {
  return { byKey: new Map(), decode };
}

function addWireEntry(source: ParameterSource, key: string, value: string, encoded: boolean): void {
  const existing = source.byKey.get(key);
  if (existing) existing.push({ value, encoded });
  else source.byKey.set(key, [{ value, encoded }]);
}

/** Splits a raw query string into decoded names and still-encoded values. Throws URIError on a malformed name. */
function parseQueryString(raw: string, query: ParameterSource): void {
  for (const part of raw.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = decodeQueryComponent(eq === -1 ? part : part.slice(0, eq));
    addWireEntry(query, key, eq === -1 ? "" : part.slice(eq + 1), true);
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
  // WHATWG parsing would rewrite these to another path, so a server behind this check could see a different route.
  if (pathname.includes("\\") || splitPathSegments(pathname).some((segment) => DOT_SEGMENT_RE.test(segment))) {
    return { ok: false, message: "Request path must not contain dot segments or backslashes" };
  }
  return { ok: true, pathname, search: queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1) };
}

/**
 * The path, query and fragment of an http(s) URL exactly as sent. URL parsing resolves dot segments and backslashes, so
 * its pathname cannot show that they were there. The scheme and authority end where that parsing ends them, and trailing
 * spaces are dropped as it drops them.
 */
function rawUrlTarget(url: string): string {
  const target = trimOptionalWhitespace(url).replace(/^https?:[\\/]*[^\\/?#]*/i, "");
  return target.startsWith("/") ? target : `/${target}`;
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
    if (typeof rawMethod !== "string" || !HTTP_TOKEN_RE.test(rawMethod)) {
      return invalid("method", "Request method must be a valid non-empty HTTP token");
    }
    const upperMethod = rawMethod.toUpperCase();
    const method = FETCH_NORMALIZED_METHODS.has(upperMethod) ? upperMethod : rawMethod;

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
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return invalid("request", "Request URL must use http or https with a valid path");
        }
        const sent = parseRelativeUrl(rawUrlTarget(rawUrl));
        if (!sent.ok) return invalid("request", sent.message);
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
        for (const [k, v] of extraQuery.entries()) addWireEntry(query, k, v, false);
      } else if (isPlainRecord(extraQuery)) {
        for (const [k, v] of Object.entries(extraQuery)) {
          if (v === undefined) continue;
          if (typeof v === "string") addWireEntry(query, k, v, false);
          else if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
            for (const item of v) addWireEntry(query, k, item, false);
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
    const headers = createSource((raw) => raw);
    for (const [name, value] of headerRead.headers) {
      if (!HTTP_TOKEN_RE.test(name)) return invalid("header", "Request header name must be a valid HTTP token", name);
      if (!FIELD_VALUE_RE.test(value)) return invalid("header", "Request header value contains characters HTTP does not allow", name);
      addWireEntry(headers, name.toLowerCase(), trimOptionalWhitespace(value), false);
    }

    const cookies = createSource(decodeURIComponent);
    for (const line of headers.byKey.get("cookie") ?? []) {
      for (const pair of line.value.split(";")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const k = trimOptionalWhitespace(pair.slice(0, eq));
        addWireEntry(cookies, k, trimOptionalWhitespace(pair.slice(eq + 1)), true);
      }
    }

    return { ok: true, method, pathname, query, headers, cookies };
  } catch {
    return invalid("request", "Request could not be read");
  }
}

/** A caller's own copy of a matched operation. The operation itself can be large, so it is copied when first read. */
function copyMatched({ operation, ...rest }: OpenAPIMatchedOperation): OpenAPIMatchedOperation {
  let own: OperationObject | undefined;
  const copy = { ...rest } as OpenAPIMatchedOperation;
  return Object.defineProperty(copy, "operation", {
    get: () => (own ??= structuredClone(operation)),
    set(this: OpenAPIMatchedOperation, value: OperationObject) {
      if (Object.isFrozen(copy)) throw new TypeError("Cannot assign to 'operation' of a frozen matched operation");
      // An object derived from this one gets its own property, as it would from an ordinary one.
      if (this === copy) own = value;
      else Object.defineProperty(this, "operation", { value, writable: true, enumerable: true, configurable: true });
    },
    enumerable: true,
    configurable: true,
  });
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

export async function loadContract(
  input: string | OpenAPIDocument | Record<string, unknown>,
  options?: OpenAPIRequestValidatorOptions,
): Promise<{ document: OpenAPIDocument; facts: ContractFacts }> {
  let validation: Awaited<ReturnType<typeof dereferenceWithSource>>;
  let numbers: ContractNumbers;
  try {
    // The caller can change its map and document while this waits, so everything is read before the first await.
    const externalReferences = options?.externalReferences && new Map(options.externalReferences);
    const parsed = structuredClone(parseOpenAPI(input as string | Record<string, unknown>));
    const reference = findComponentsReference(parsed);
    if (reference) throw new OpenAPIRequestValidatorContractError(`Unsupported ${reference}: a $ref directly inside`);
    numbers = collectContractNumbers(input, externalReferences);
    validation = await dereferenceWithSource(parsed, { externalReferences });
  } catch (error) {
    if (error instanceof OpenAPIRequestValidatorContractError) throw error;
    throw new OpenAPIRequestValidatorContractError(error instanceof Error ? error.message : String(error));
  }
  if (!validation.document) {
    const first = validation.errors[0];
    const detail = first ? `${first.path}: ${first.message}` : "Invalid OpenAPI document";
    throw new OpenAPIRequestValidatorContractError(`Invalid OpenAPI document: ${detail}`, validation.errors);
  }
  return { document: validation.document, facts: { numbers, source: validation.source } };
}

export async function createOpenAPIRequestValidator(
  input: string | OpenAPIDocument | Record<string, unknown>,
  options?: OpenAPIRequestValidatorOptions,
): Promise<OpenAPIRequestValidator> {
  const { document, facts } = await loadContract(input, options);
  const basePath = normalizeBasePath(options?.basePath);
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new OpenAPIRequestValidatorContractError("Invalid maxBodyBytes: must be a positive whole number of bytes");
  }
  const routes = compileRoutes(document, facts);

  /** `onMatch` gets the operation and headers of a request that matches one, before its parameters are checked. */
  const check = (
    request: Request | OpenAPIRequestInput,
    onMatch?: (operation: CompiledOperation, headers: ParameterSource) => void,
  ): OpenAPIRequestValidationResult => {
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
        allowedMethods: [...routeMatch.route.allowedMethods],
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

    onMatch?.(compiledOp, parsedReq.headers);
    const issues: OpenAPIRequestValidationIssue[] = [];
    const validated: OpenAPIValidatedParameters = { path: {}, query: {}, header: {}, cookie: {} };
    const failedPathDecode = new Set<string>();
    const pathSource = createSource(decodeURIComponent);

    for (const [name, raw] of routeMatch.rawParams.entries()) {
      addWireEntry(pathSource, name, raw, true);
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

      const read = readParameter(param, sources[param.in]);
      if (read === undefined) {
        if (param.required) issue("missing_parameter", `Required ${param.in} parameter '${param.name}' is missing`);
      } else if (!read.ok) {
        for (const { message, path } of read.issues) issue("invalid_parameter", message, path);
      } else {
        setDataProperty(validated[param.in], param.name, read.value);
      }
    }

    if (issues.length > 0) {
      return {
        valid: false,
        code: "invalid_parameters",
        status: 400,
        matched: copyMatched(compiledOp.matched),
        issues,
      };
    }

    return { valid: true, matched: copyMatched(compiledOp.matched), parameters: validated };
  };

  return {
    document,
    validate: (request) => check(request),
    async validateRequest(request) {
      let match: { operation: CompiledOperation; headers: ParameterSource } | undefined;
      const result = check(request, (operation, headers) => (match = { operation, headers }));
      if (!result.valid) return result;
      const { operation, headers } = match!;
      if (!operation.body) return { ...result, body: { kind: "undeclared" } };
      const read = await readRequestBody(request, headers, operation.body, maxBodyBytes).catch(() => undefined);
      if (!read) {
        const message = "Request body was already read, is locked or could not be read";
        return { valid: false, code: "invalid_request", status: 400, issues: [{ code: "invalid_request", location: "request", message }] };
      }
      if (read.ok) return { ...result, body: read.body };
      const { code, issues } = read;
      return { valid: false, code, status: BODY_STATUS[code], matched: result.matched, issues };
    },
  };
}
