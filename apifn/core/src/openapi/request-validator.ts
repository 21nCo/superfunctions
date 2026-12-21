import { readHeaderMap } from "../header-map.js";
import type {
  OpenAPIDocument,
  OperationObject,
  ParameterObject,
  PathItemObject,
  SchemaObject,
  ValidationError,
} from "../types.js";
import { parseOpenAPI } from "./parse.js";
import { type OpenAPIValidationOptions, validateAndDereferenceOpenAPI } from "./validate.js";

export type OpenAPIParameterLocation = "path" | "query" | "header";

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
  | { kind: "partial"; regex: RegExp; names: string[]; staticLength: number };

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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
  let pattern = "";
  let staticLength = 0;
  const names: string[] = [];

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
      pattern += escapeRegExp(literal);
      staticLength += literal.length;
      break;
    }
    if (open > cursor) {
      const literal = segment.slice(cursor, open);
      pattern += escapeRegExp(literal);
      staticLength += literal.length;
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
    pattern += "([^/]+)";
    cursor = close + 1;
  }

  if (names.length === 1 && staticLength === 0) {
    return { kind: "param", name: names[0]! };
  }
  return { kind: "partial", regex: new RegExp(`^${pattern}$`), names, staticLength };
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
      if (entry.in !== "path" && entry.in !== "query" && entry.in !== "header") continue;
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
    if (!pathItem || typeof pathItem !== "object") continue;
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
      operations.set(method, {
        matched: { method, pathTemplate, operationId: operation.operationId, operation },
        parameters: mergeParameters(pathItem.parameters, operation.parameters),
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
        const result = expected.regex.exec(actual);
        if (!result) {
          matched = false;
          break;
        }
        for (let j = 0; j < expected.names.length; j += 1) {
          rawParams.set(expected.names[j]!, result[j + 1] ?? "");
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
  if (divisor <= 0 || !Number.isFinite(divisor)) return false;
  if (Number.isInteger(value) && Number.isInteger(divisor)) return value % divisor === 0;
  const quotient = value / divisor;
  return Math.abs(quotient - Math.round(quotient)) <= 1e-9 * Math.max(1, Math.abs(quotient));
}

function actualJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesSchemaType(value: unknown, expected: string): boolean {
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  if (expected === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  return actualJsonType(value) === expected;
}

export function validateSchemaValue(
  value: unknown,
  schema: SchemaObject | boolean,
  path = "",
  depth = 0,
): SchemaValueIssue[] {
  if (depth > MAX_SCHEMA_DEPTH) {
    return [{ path: path || undefined, message: "Schema validation exceeded maximum depth" }];
  }
  if (typeof schema === "boolean") {
    return schema ? [] : [{ path: path || undefined, message: "Value is disallowed by schema" }];
  }
  if (!schema || typeof schema !== "object") return [];

  const issues: SchemaValueIssue[] = [];
  const push = (message: string, subPath = path) => {
    issues.push(subPath ? { path: subPath, message } : { message });
  };

  const types = Array.isArray(schema.type)
    ? schema.type.filter((t): t is string => typeof t === "string")
    : typeof schema.type === "string"
      ? [schema.type]
      : [];

  if (types.length > 0 && !types.some((t) => matchesSchemaType(value, t))) {
    push(`Expected type ${types.join(" | ")}, received ${actualJsonType(value)}`);
    return issues;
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
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          push(`String does not match pattern '${schema.pattern}'`);
        }
      } catch {
        push(`Invalid schema pattern '${schema.pattern}'`);
      }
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
      if (itemSchema !== undefined) {
        const itemPath = path ? `${path}[${i}]` : `[${i}]`;
        issues.push(...validateSchemaValue(value[i], itemSchema as SchemaObject | boolean, itemPath, depth + 1));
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
    const properties = isPlainRecord(schema.properties) ? schema.properties : undefined;
    for (const key of keys) {
      const propPath = path ? `${path}.${key}` : key;
      const propVal = Reflect.get(value, key);
      if (properties && Object.hasOwn(properties, key)) {
        issues.push(
          ...validateSchemaValue(propVal, properties[key] as SchemaObject | boolean, propPath, depth + 1),
        );
      } else if (schema.additionalProperties === false) {
        push(`Additional property '${key}' is not allowed`, propPath);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        issues.push(
          ...validateSchemaValue(propVal, schema.additionalProperties as SchemaObject, propPath, depth + 1),
        );
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      issues.push(...validateSchemaValue(value, sub as SchemaObject | boolean, path, depth + 1));
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matchedAny = schema.anyOf.some(
      (sub) => validateSchemaValue(value, sub as SchemaObject | boolean, path, depth + 1).length === 0,
    );
    if (!matchedAny) push("Value did not match any allowed schema");
  }
  if (Array.isArray(schema.oneOf)) {
    const matchCount = schema.oneOf.filter(
      (sub) => validateSchemaValue(value, sub as SchemaObject | boolean, path, depth + 1).length === 0,
    ).length;
    if (matchCount !== 1) push(`Value must match exactly one schema (matched ${matchCount})`);
  }
  if (schema.not !== undefined) {
    if (validateSchemaValue(value, schema.not as SchemaObject | boolean, path, depth + 1).length === 0) {
      push("Value must not match disallowed schema");
    }
  }

  return issues;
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

function splitDelimited(raw: string, style?: string): string[] {
  const delimiter = style === "spaceDelimited" ? " " : style === "pipeDelimited" ? "|" : ",";
  return raw.split(delimiter);
}

function coerceParameterValue(
  rawValues: readonly string[],
  param: ParameterObject,
  schema: SchemaObject | boolean,
): { ok: true; value: unknown } | { ok: false; message: string } {
  const types = collectExpectedTypes(schema);
  const expectsArray = types.has("array");

  if (expectsArray) {
    const itemSchema = typeof schema === "object" && schema !== null ? (schema.items as SchemaObject | boolean | undefined) : undefined;
    let items: string[];
    if (param.in === "query") {
      if (param.explode === false) {
        if (rawValues.length > 1) {
          return { ok: false, message: `Duplicate values are not allowed for non-exploded query parameter '${param.name}'` };
        }
        items = splitDelimited(rawValues[0]!, param.style);
      } else {
        items = [...rawValues];
      }
    } else if (param.in === "header") {
      items = rawValues.flatMap((entry) => entry.split(",").map((part) => part.trim()));
    } else {
      items = splitDelimited(rawValues[0]!, param.style);
    }
    return { ok: true, value: items.map((item) => coerceScalar(item, itemSchema)) };
  }

  if (param.in === "query" && rawValues.length > 1) {
    return { ok: false, message: `Duplicate values are not allowed for scalar query parameter '${param.name}'` };
  }
  const raw = param.in === "header" ? rawValues.join(", ") : rawValues[0]!;
  return { ok: true, value: coerceScalar(raw, schema) };
}

function parseRelativeUrl(
  raw: string,
  addQueryParam: (key: string, value: string) => void,
): { ok: true; pathname: string } | { ok: false; message: string } {
  const hashIndex = raw.indexOf("#");
  const withoutHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const pathname = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  if (!pathname.startsWith("/")) {
    return { ok: false, message: "Request path must start with '/'" };
  }
  if (queryIndex !== -1) {
    const params = new URLSearchParams(withoutHash.slice(queryIndex + 1));
    for (const [k, v] of params.entries()) addQueryParam(k, v);
  }
  return { ok: true, pathname };
}

function parseIncomingRequest(
  request: Request | OpenAPIRequestInput,
):
  | { ok: true; method: string; pathname: string; query: Map<string, string[]>; headers: Map<string, string[]> }
  | { ok: false; result: OpenAPIInvalidRequestResult } {
  const invalid = (location: "request" | "method", message: string): { ok: false; result: OpenAPIInvalidRequestResult } => ({
    ok: false,
    result: { valid: false, code: "invalid_request", status: 400, issues: [{ code: "invalid_request", location, message }] },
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
    const query = new Map<string, string[]>();

    const addQueryParam = (key: string, value: string) => {
      const existing = query.get(key);
      if (existing) existing.push(value);
      else query.set(key, [value]);
    };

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
        for (const [k, v] of parsed.searchParams.entries()) addQueryParam(k, v);
      } else {
        const relative = parseRelativeUrl(rawUrl, addQueryParam);
        if (!relative.ok) return invalid("request", relative.message);
        pathname = relative.pathname;
      }
    } else if (typeof rawPath === "string" && rawPath.length > 0) {
      if (CONTROL_CHAR_RE.test(rawPath)) return invalid("request", "Request path contains invalid control characters");
      const relative = parseRelativeUrl(rawPath, addQueryParam);
      if (!relative.ok) return invalid("request", relative.message);
      pathname = relative.pathname;
    } else {
      return invalid("request", "Request must include a non-empty url or path");
    }

    const extraQuery = (request as OpenAPIRequestInput).query;
    if (extraQuery !== undefined) {
      if (extraQuery instanceof URLSearchParams) {
        for (const [k, v] of extraQuery.entries()) addQueryParam(k, v);
      } else if (isPlainRecord(extraQuery)) {
        for (const [k, v] of Object.entries(extraQuery)) {
          if (v === undefined) continue;
          if (typeof v === "string") addQueryParam(k, v);
          else if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
            for (const item of v) addQueryParam(k, item);
          } else {
            return invalid("request", `Query parameter '${k}' must be a string or string array`);
          }
        }
      } else {
        return invalid("request", "Request query must be a URLSearchParams or plain object");
      }
    }

    const headerRead = readHeaderMap((request as OpenAPIRequestInput).headers);
    if (!headerRead.complete) {
      return invalid("request", "Request headers could not be read");
    }
    const headers = new Map<string, string[]>();
    for (const [name, value] of headerRead.headers) {
      const lower = name.toLowerCase();
      const existing = headers.get(lower);
      if (existing) existing.push(value);
      else headers.set(lower, [value]);
    }

    return { ok: true, method, pathname, query, headers };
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

export async function createOpenAPIRequestValidator(
  input: string | OpenAPIDocument | Record<string, unknown>,
  options?: OpenAPIRequestValidatorOptions,
): Promise<OpenAPIRequestValidator> {
  const parsed = parseOpenAPI(input as string | Record<string, unknown>);
  const validation = await validateAndDereferenceOpenAPI(parsed, {
    externalReferences: options?.externalReferences,
  });
  if (!validation.document) {
    const first = validation.errors[0];
    const detail = first ? `${first.path}: ${first.message}` : "Invalid OpenAPI document";
    throw new OpenAPIRequestValidatorContractError(`Invalid OpenAPI document: ${detail}`, validation.errors);
  }

  const basePath = normalizeBasePath(options?.basePath);
  const routes = compileRoutes(validation.document);
  const document = validation.document;

  return {
    document,
    validate(request: Request | OpenAPIRequestInput): OpenAPIRequestValidationResult {
      const parsedReq = parseIncomingRequest(request);
      if (!parsedReq.ok) return parsedReq.result;

      const { method, pathname, query, headers } = parsedReq;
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
      const validatedPath: Record<string, unknown> = {};
      const validatedQuery: Record<string, unknown> = {};
      const validatedHeader: Record<string, unknown> = {};
      const decodedPath = new Map<string, string>();
      const failedPathDecode = new Set<string>();

      for (const [name, raw] of routeMatch.rawParams.entries()) {
        try {
          const decoded = decodeURIComponent(raw);
          decodedPath.set(name, decoded);
          setDataProperty(validatedPath, name, decoded);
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

      for (const param of compiledOp.parameters) {
        if (param.in === "path" && failedPathDecode.has(param.name)) continue;

        const rawValues =
          param.in === "path"
            ? decodedPath.has(param.name)
              ? [decodedPath.get(param.name)!]
              : undefined
            : param.in === "query"
              ? query.get(param.name)
              : headers.get(param.name.toLowerCase());

        if (rawValues === undefined) {
          if (param.required === true || param.in === "path") {
            issues.push({
              code: "missing_parameter",
              location: param.in,
              name: param.name,
              message: `Required ${param.in} parameter '${param.name}' is missing`,
            });
          }
          continue;
        }

        const jsonMedia = param.content?.["application/json"];
        let coercedValue: unknown;
        let schema: SchemaObject | boolean | undefined;

        if (jsonMedia) {
          if (param.in === "query" && rawValues.length > 1) {
            issues.push({
              code: "invalid_parameter",
              location: "query",
              name: param.name,
              message: `Duplicate values are not allowed for JSON query parameter '${param.name}'`,
            });
            continue;
          }
          const rawJson = param.in === "header" ? rawValues.join(", ") : rawValues[0]!;
          try {
            coercedValue = JSON.parse(rawJson);
          } catch {
            issues.push({
              code: "invalid_parameter",
              location: param.in,
              name: param.name,
              message: `Invalid JSON in ${param.in} parameter '${param.name}'`,
            });
            continue;
          }
          schema = jsonMedia.schema;
        } else if (param.schema !== undefined) {
          const coerced = coerceParameterValue(rawValues, param, param.schema);
          if (!coerced.ok) {
            issues.push({
              code: "invalid_parameter",
              location: param.in,
              name: param.name,
              message: coerced.message,
            });
            continue;
          }
          coercedValue = coerced.value;
          schema = param.schema;
        } else {
          if (param.in === "query" && rawValues.length > 1) {
            coercedValue = [...rawValues];
          } else {
            coercedValue = param.in === "header" ? rawValues.join(", ") : rawValues[0]!;
          }
        }

        if (schema !== undefined) {
          const schemaIssues = validateSchemaValue(coercedValue, schema);
          if (schemaIssues.length > 0) {
            for (const issue of schemaIssues) {
              issues.push({
                code: "invalid_parameter",
                location: param.in,
                name: param.name,
                ...(issue.path ? { path: issue.path } : {}),
                message: issue.message,
              });
            }
            continue;
          }
        }

        const bucket =
          param.in === "path" ? validatedPath : param.in === "query" ? validatedQuery : validatedHeader;
        setDataProperty(bucket, param.name, coercedValue);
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

      return {
        valid: true,
        matched: compiledOp.matched,
        parameters: {
          path: validatedPath,
          query: validatedQuery,
          header: validatedHeader,
        },
      };
    },
  };
}
