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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const MAX_SCHEMA_DEPTH = 64;

type CompiledSegment =
  | { kind: "static"; literal: string }
  | { kind: "param"; name: string }
  | { kind: "partial"; literals: string[]; names: string[]; staticLength: number };

type SupportedParameterObject = ParameterObject & { in: OpenAPIParameterLocation };

interface CompiledOperation {
  matched: OpenAPIMatchedOperation;
  parameters: SupportedParameterObject[];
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

function normalizeBasePath(basePath?: string): string {
  if (!basePath) return "";
  if (CONTROL_CHAR_RE.test(basePath) || !basePath.startsWith("/")) {
    throw new OpenAPIRequestValidatorContractError(`Invalid basePath '${basePath}': must start with '/'`);
  }
  const trimmed = basePath.length > 1 ? basePath.replace(/\/+$/, "") : basePath;
  return trimmed === "/" ? "" : trimmed;
}

function splitPathSegments(pathname: string): string[] {
  return pathname === "/" ? [] : pathname.slice(1).split("/");
}

function compileSegment(segment: string, pathTemplate: string, seenParams: Set<string>): CompiledSegment {
  if (!segment.includes("{") && !segment.includes("}")) {
    return { kind: "static", literal: segment };
  }

  let cursor = 0;
  let staticLength = 0;
  const names: string[] = [];
  const literals: string[] = [""];

  while (cursor < segment.length) {
    const open = segment.indexOf("{", cursor);
    const closeBeforeOpen = segment.indexOf("}", cursor);
    if (closeBeforeOpen !== -1 && (open === -1 || closeBeforeOpen < open)) {
      throw new OpenAPIRequestValidatorContractError(
        `Malformed path template '${pathTemplate}': unexpected '}'`,
      );
    }
    if (open === -1) {
      const literal = segment.slice(cursor);
      literals[names.length] += literal;
      staticLength += literal.length;
      break;
    }
    if (open > cursor) {
      const literal = segment.slice(cursor, open);
      literals[names.length] += literal;
      staticLength += literal.length;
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
    literals.push("");
    cursor = close + 1;
  }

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
      for (const param of parameters) assertSupportedParameter(param, pathTemplate);
      operations.set(method, {
        matched: { method, pathTemplate, operationId: operation.operationId, operation },
        parameters,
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
  for (const route of routes) {
    if (route.segments.length !== segments.length) continue;
    const rawParams = new Map<string, string>();
    let matched = true;
    for (let i = 0; i < segments.length; i += 1) {
      const expected = route.segments[i]!;
      const actual = segments[i]!;
      if (expected.kind === "static") {
        if (actual !== expected.literal) {
          matched = false;
          break;
        }
      } else if (expected.kind === "param") {
        if (actual.length === 0) {
          matched = false;
          break;
        }
        rawParams.set(expected.name, actual);
      } else {
        const result = matchPartialSegment(expected, actual);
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

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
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
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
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
  const validHex = (group: string) => /^[0-9a-fA-F]{1,4}$/.test(group);
  if (!left.every(validHex) || !right.every(validHex)) return false;
  return zones.length === 2 ? left.length + right.length < 8 : left.length === 8;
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

function isMultipleOf(value: number, divisor: number): boolean {
  if (!(divisor > 0) || !Number.isFinite(divisor)) return false;
  if (Number.isInteger(value) && Number.isInteger(divisor)) return value % divisor === 0;
  // Allow only floating-point rounding error relative to the operands, never a fraction of the divisor.
  const nearest = Math.round(value / divisor) * divisor;
  return Math.abs(value - nearest) <= 4 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(divisor));
}

function actualJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesSchemaType(value: unknown, expected: string): boolean {
  if (expected === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  if (expected === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  return actualJsonType(value) === expected;
}

function testPattern(pattern: string, value: string): boolean | null {
  try {
    return new RegExp(pattern).test(value);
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
  collectSchemaIssues(value, schema, path, depth, issues);
  return issues;
}

function schemaAccepts(value: unknown, schema: unknown, path: string, depth: number): boolean {
  return validateSchemaValue(value, schema as SchemaObject | boolean, path, depth).length === 0;
}

/** Appends issues to one shared list, so nested results never pass through a spread call. */
function collectSchemaIssues(
  value: unknown,
  schema: SchemaObject | boolean,
  path: string,
  depth: number,
  issues: SchemaValueIssue[],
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
  const child = (childValue: unknown, childSchema: unknown, childPath: string) =>
    collectSchemaIssues(childValue, childSchema as SchemaObject | boolean, childPath, depth + 1, issues);

  const types = Array.isArray(schema.type)
    ? schema.type.filter((t): t is string => typeof t === "string")
    : typeof schema.type === "string"
      ? [schema.type]
      : [];

  if (types.length > 0 && !types.some((t) => matchesSchemaType(value, t))) {
    const unsafeInteger = types.includes("integer") && typeof value === "number" && Number.isInteger(value);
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

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number") {
      if (schema.exclusiveMinimum === true ? value <= schema.minimum : value < schema.minimum) {
        push(`Value must be ${schema.exclusiveMinimum === true ? "greater than" : "at least"} ${schema.minimum}`);
      }
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      push(`Value must be greater than ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.maximum === "number") {
      if (schema.exclusiveMaximum === true ? value >= schema.maximum : value > schema.maximum) {
        push(`Value must be ${schema.exclusiveMaximum === true ? "less than" : "at most"} ${schema.maximum}`);
      }
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      push(`Value must be less than ${schema.exclusiveMaximum}`);
    }
    if (typeof schema.multipleOf === "number" && !isMultipleOf(value, schema.multipleOf)) {
      push(`Value must be a multiple of ${schema.multipleOf}`);
    }
  }

  if (typeof schema.format === "string") {
    const formatError = checkFormat(value, schema.format);
    if (formatError) push(formatError);
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      push(`Array must contain at least ${schema.minItems} item(s)`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      push(`Array must contain at most ${schema.maxItems} item(s)`);
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i += 1) {
        if (value.slice(0, i).some((prev) => jsonDeepEqual(prev, value[i]))) {
          push("Array items must be unique");
          break;
        }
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
    for (const sub of schema.allOf) child(value, sub, path);
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((sub) => schemaAccepts(value, sub, path, depth + 1))) {
      push("Value did not match any allowed schema");
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matchCount = schema.oneOf.filter((sub) => schemaAccepts(value, sub, path, depth + 1)).length;
    if (matchCount !== 1) push(`Value must match exactly one schema (matched ${matchCount})`);
  }
  if (schema.not !== undefined && schemaAccepts(value, schema.not, path, depth + 1)) {
    push("Value must not match disallowed schema");
  }
  if (schema.if !== undefined) {
    const branch = schemaAccepts(value, schema.if, path, depth + 1) ? schema.then : schema.else;
    if (branch !== undefined) child(value, branch, path);
  }
}

function collectExpectedTypes(schema: SchemaObject | boolean | undefined, out = new Set<string>(), depth = 0): Set<string> {
  if (!schema || typeof schema !== "object" || depth > 8) return out;
  if (typeof schema.type === "string") out.add(schema.type);
  else if (Array.isArray(schema.type)) {
    for (const t of schema.type) if (typeof t === "string") out.add(t);
  }
  if (Object.hasOwn(schema, "const")) out.add(actualJsonType(schema.const));
  if (Array.isArray(schema.enum)) {
    for (const entry of schema.enum) out.add(actualJsonType(entry));
  }
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const list = schema[key];
    if (Array.isArray(list)) {
      for (const sub of list) collectExpectedTypes(sub as SchemaObject | boolean, out, depth + 1);
    }
  }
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
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) candidates.push(parsed);
    }
  }
  if (types.has("null") && raw === "null") {
    candidates.push(null);
  }

  if (allowsString) {
    for (const candidate of candidates) {
      if (schema !== undefined && validateSchemaValue(candidate, schema).length === 0) {
        return candidate;
      }
    }
    return raw;
  }
  return candidates.length > 0 ? candidates[0] : raw;
}

type WireValues = Map<string, string[]>;
type Coerced = { ok: true; value: unknown } | { ok: false; message: string };

/** Wire values for one parameter location, kept encoded so delimiters are found before members are decoded. */
interface ParameterSource {
  values: WireValues;
  decode: (raw: string) => string;
}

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
/** Re-encodes an already decoded query value, keeping the array delimiters a caller wrote literally. */
const encodeQueryValue = (value: string) =>
  encodeURIComponent(value).replace(/%2C/gi, ",").replace(/%7C/gi, "|");

function assertSupportedSchema(schema: unknown, where: string, seen = new Set<object>()): void {
  if (!schema || typeof schema !== "object" || seen.has(schema)) return;
  seen.add(schema);
  const record = schema as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!key.startsWith("x-") && !SCHEMA_KEYWORDS.has(key)) {
      throw new OpenAPIRequestValidatorContractError(`Unsupported schema keyword '${key}' in ${where}`);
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

function branchSchemas(schema: unknown, out: SchemaObject[] = [], depth = 0): SchemaObject[] {
  if (!schema || typeof schema !== "object" || depth > 8) return out;
  const record = schema as SchemaObject;
  out.push(record);
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const list = record[key];
    if (Array.isArray(list)) for (const sub of list) branchSchemas(sub, out, depth + 1);
  }
  return out;
}

function itemSchemaOptions(schema: SchemaObject | boolean): Array<SchemaObject | boolean | undefined> {
  const options = new Set<SchemaObject | boolean>();
  for (const branch of branchSchemas(schema)) {
    if (branch.items !== undefined) options.add(branch.items as SchemaObject | boolean);
  }
  return options.size > 0 ? [...options] : [undefined];
}

function declaredMembers(schema: SchemaObject | boolean): string[] {
  const names = new Set<string>();
  for (const branch of branchSchemas(schema)) {
    if (isPlainRecord(branch.properties)) for (const key of Object.keys(branch.properties)) names.add(key);
  }
  return [...names];
}

function memberSchema(schema: SchemaObject | boolean, key: string): SchemaObject | boolean | undefined {
  const branches = branchSchemas(schema);
  for (const branch of branches) {
    if (isPlainRecord(branch.properties) && Object.hasOwn(branch.properties, key)) {
      return branch.properties[key] as SchemaObject | boolean;
    }
  }
  for (const branch of branches) {
    const extra = branch.additionalProperties;
    if (extra && typeof extra === "object") return extra as SchemaObject;
  }
  return undefined;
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

/** Rejects, at creation, parameter forms the validator would otherwise ignore or always reject. */
function assertSupportedParameter(param: SupportedParameterObject, pathTemplate: string): void {
  const where = `${param.in} parameter '${param.name}' of '${pathTemplate}'`;
  const style = parameterStyle(param);
  if (!SUPPORTED_STYLES[param.in].includes(style)) {
    throw new OpenAPIRequestValidatorContractError(`Unsupported style '${style}' for ${where}`);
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
  if (param.content !== undefined || schema === undefined || !collectExpectedTypes(schema).has("object")) return;
  if (style === "spaceDelimited" || style === "pipeDelimited") {
    throw new OpenAPIRequestValidatorContractError(`Unsupported object serialization '${style}' for ${where}`);
  }
  if (style === "form" && param.explode !== false && declaredMembers(schema).length === 0) {
    throw new OpenAPIRequestValidatorContractError(
      `Exploded form object ${where} must declare its properties`,
    );
  }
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

function arrayParts(param: SupportedParameterObject, style: string, explode: boolean, own: string[], source: ParameterSource): string[] {
  if (param.in === "header") return own.flatMap((entry) => entry.split(",").map((part) => part.trim()));
  if ((param.in === "query" || param.in === "cookie") && explode) return own.map(source.decode);
  if (own.length > 1) {
    throw new ParameterShapeError(`Duplicate values are not allowed for non-exploded ${param.in} parameter '${param.name}'`);
  }
  const delimiter = style === "spaceDelimited" ? /\+|%20/i : style === "pipeDelimited" ? "|" : ",";
  return own[0]!.split(delimiter).map(source.decode);
}

/** Reads `k,v,k,v` (and `k=v,k=v` for exploded simple style) into an object. */
function pairsObject(param: SupportedParameterObject, explode: boolean, own: string[], schema: SchemaObject | boolean, source: ParameterSource): Record<string, unknown> {
  if (own.length > 1 && param.in !== "header") {
    throw new ParameterShapeError(`Duplicate values are not allowed for ${param.in} parameter '${param.name}'`);
  }
  const parts = (param.in === "header" ? own.join(",") : own[0]!).split(",");
  const entries: Array<[string, string]> = [];
  if (explode && param.style !== "form" && param.in !== "query" && param.in !== "cookie") {
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq <= 0) throw new ParameterShapeError(`${param.in} parameter '${param.name}' must be a list of name=value members`);
      entries.push([part.slice(0, eq), part.slice(eq + 1)]);
    }
  } else {
    if (parts.length % 2 !== 0) {
      throw new ParameterShapeError(`${param.in} parameter '${param.name}' must alternate member names and values`);
    }
    for (let i = 0; i < parts.length; i += 2) entries.push([parts[i]!, parts[i + 1]!]);
  }
  const out: Record<string, unknown> = {};
  for (const [rawKey, rawValue] of entries) {
    const key = source.decode(rawKey);
    if (Object.hasOwn(out, key)) {
      throw new ParameterShapeError(`${param.in} parameter '${param.name}' repeats member '${key}'`);
    }
    setDataProperty(out, key, coerceScalar(source.decode(rawValue), memberSchema(schema, key)));
  }
  return out;
}

/** Reads object members spread over separate keys: `name[member]` for deepObject, the declared property names for exploded form. */
function spreadMembers(param: SupportedParameterObject, schema: SchemaObject | boolean, style: string, source: ParameterSource): Coerced | undefined {
  let found = false;
  const result = attempt(param, () => {
    const out: Record<string, unknown> = {};
    const add = (member: string, values: string[]) => {
      if (values.length > 1) {
        throw new ParameterShapeError(`Duplicate values are not allowed for member '${member}' of ${param.in} parameter '${param.name}'`);
      }
      found = true;
      setDataProperty(out, member, coerceScalar(source.decode(values[0]!), memberSchema(schema, member)));
    };
    if (style === "deepObject") {
      const prefix = `${param.name}[`;
      for (const [key, values] of source.values) {
        if (!key.startsWith(prefix) || !key.endsWith("]")) continue;
        const member = key.slice(prefix.length, -1);
        if (member.includes("[") || member.includes("]")) {
          throw new ParameterShapeError(`Nested members are not supported for ${param.in} parameter '${param.name}'`);
        }
        add(member, values);
      }
    } else {
      for (const member of declaredMembers(schema)) {
        const values = source.values.get(member);
        if (values) add(member, values);
      }
    }
    return out;
  });
  return found || !result.ok ? result : undefined;
}

/**
 * Builds each wire reading the schema allows (array, object, scalar) and keeps the first that validates, else the
 * first readable one so its schema issues are reported. Returns undefined when the parameter is absent.
 */
function coerceParameter(param: SupportedParameterObject, schema: SchemaObject | boolean, source: ParameterSource): Coerced | undefined {
  const types = collectExpectedTypes(schema);
  const style = parameterStyle(param);
  const explode = param.explode ?? (style === "form" || style === "deepObject");
  const own = source.values.get(param.in === "header" ? param.name.toLowerCase() : param.name);
  const spread = types.has("object") && (param.in === "query" || param.in === "cookie") && (style === "deepObject" || (style === "form" && explode));
  const members = spread ? spreadMembers(param, schema, style, source) : undefined;
  if (own === undefined && members === undefined) return undefined;

  const candidates: Coerced[] = [];
  if (own !== undefined && types.has("array")) {
    for (const itemSchema of itemSchemaOptions(schema)) {
      candidates.push(attempt(param, () => arrayParts(param, style, explode, own, source).map((item) => coerceScalar(item, itemSchema))));
    }
  }
  if (members !== undefined) candidates.push(members);
  else if (own !== undefined && types.has("object") && !spread) {
    candidates.push(attempt(param, () => pairsObject(param, explode, own, schema, source)));
  }
  if (own !== undefined && (types.size === 0 || [...types].some((t) => t !== "array" && t !== "object"))) {
    candidates.push(
      own.length > 1 && param.in !== "header"
        ? { ok: false, message: `Duplicate values are not allowed for scalar ${param.in} parameter '${param.name}'` }
        : attempt(param, () => coerceScalar(param.in === "header" ? own.join(", ") : source.decode(own[0]!), schema)),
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
  const own = source.values.get(param.in === "header" ? param.name.toLowerCase() : param.name);
  if (own === undefined) return undefined;
  if (own.length > 1 && param.in !== "header") {
    return { ok: false, message: `Duplicate values are not allowed for content ${param.in} parameter '${param.name}'` };
  }
  const decoded = attempt(param, () => (param.in === "header" ? own.join(", ") : source.decode(own[0]!)));
  if (!decoded.ok || mediaKind(mediaType) !== "json") return decoded;
  try {
    return { ok: true, value: JSON.parse(decoded.value as string) };
  } catch {
    return { ok: false, message: `Invalid JSON in ${param.in} parameter '${param.name}'` };
  }
}

function addWireValue(values: WireValues, key: string, value: string): void {
  const existing = values.get(key);
  if (existing) existing.push(value);
  else values.set(key, [value]);
}

/** Splits a raw query string into decoded names and still-encoded values. Throws URIError on a malformed name. */
function parseQueryString(raw: string, query: WireValues): void {
  for (const part of raw.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const name = decodeQueryComponent(eq === -1 ? part : part.slice(0, eq));
    addWireValue(query, name, eq === -1 ? "" : part.slice(eq + 1));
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
  | { ok: true; method: string; pathname: string; query: WireValues; headers: WireValues; cookies: WireValues }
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
    const query: WireValues = new Map();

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
        for (const [k, v] of extraQuery.entries()) addWireValue(query, k, encodeQueryValue(v));
      } else if (isPlainRecord(extraQuery)) {
        for (const [k, v] of Object.entries(extraQuery)) {
          if (v === undefined) continue;
          if (typeof v === "string") addWireValue(query, k, encodeQueryValue(v));
          else if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
            for (const item of v) addWireValue(query, k, encodeQueryValue(item));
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
    const headers: WireValues = new Map();
    for (const [name, value] of headerRead.headers) addWireValue(headers, name.toLowerCase(), value);

    const cookies: WireValues = new Map();
    for (const line of headers.get("cookie") ?? []) {
      for (const pair of line.split(";")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        addWireValue(cookies, pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }

    return { ok: true, method, pathname, query, headers, cookies };
  } catch {
    return invalid("request", "Request could not be read");
  }
}

function stripBasePath(pathname: string, basePath: string): string | null {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  return null;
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
      const pathValues: WireValues = new Map();

      for (const [name, raw] of routeMatch.rawParams.entries()) {
        pathValues.set(name, [raw]);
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
        path: { values: pathValues, decode: decodeURIComponent },
        query: { values: parsedReq.query, decode: decodeQueryComponent },
        header: { values: parsedReq.headers, decode: (raw) => raw.trim() },
        cookie: { values: parsedReq.cookies, decode: decodeURIComponent },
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
            : coerceParameter(param, schema ?? {}, sources[param.in]);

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
