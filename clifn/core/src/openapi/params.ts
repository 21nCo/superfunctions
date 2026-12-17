import { OpenApiGenerationError } from "./problems.js";

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A field the object declares as its own: an inherited member, or one a `__proto__` key put there, never counts. */
export function ownField(value: JsonObject, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

/** Local `$ref`s followed before one is reported as a cycle. */
const MAX_REF_HOPS = 32;

/** An RFC 6901 array index: `0`, or a digit other than zero followed by digits (no `-`, no leading zero). */
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

function pointerStep(target: unknown, key: string): unknown {
  if (Array.isArray(target)) {
    return ARRAY_INDEX.test(key) && Number(key) < target.length ? (target[Number(key)] as unknown) : undefined;
  }
  return isObject(target) && Object.hasOwn(target, key) ? target[key] : undefined;
}

/** Resolves one local `$ref` (`#/...`); an external or missing target is `CLIFN_OPENAPI_INVALID_SPEC`. */
export function resolveRef(spec: JsonObject, ref: unknown, operationId: string | undefined, what: string): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#")) {
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_INVALID_SPEC",
      `${what} has a reference that is not local to the document: ${typeof ref === "string" ? JSON.stringify(ref) : "expected a string"}`,
      operationId
    );
  }
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `${what} has an invalid URI fragment`, operationId);
  }
  if (!pointer.startsWith("/") || /~(?:[^01]|$)/.test(pointer)) {
    throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `${what} has an invalid JSON Pointer`, operationId);
  }
  let target: unknown = spec;
  for (const segment of pointer.slice(1).split("/")) {
    target = pointerStep(target, segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  if (target === undefined) {
    throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `${what} references a missing ${ref}`, operationId);
  }
  return target;
}

/**
 * Follows local `$ref`s (`#/components/...`) until a value without one. An external or broken reference, a cycle or a
 * value that is not an object is `CLIFN_OPENAPI_INVALID_SPEC`.
 */
export function deref(
  spec: JsonObject,
  value: unknown,
  operationId: string,
  what: string,
  visit?: (object: JsonObject) => void
): JsonObject {
  const resolved = derefSchema(spec, value, operationId, what, visit);
  if (typeof resolved === "boolean") {
    throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `${what} is not an object`, operationId);
  }
  return resolved;
}

/** The nearest Reference Object description overrides the referenced object's description. */
export function derefWithDescription(
  spec: JsonObject, input: unknown, operationId: string, what: string
): { value: JsonObject; description: string | undefined } {
  let description: string | undefined;
  const value = deref(spec, input, operationId, what, (object) => {
    if (description !== undefined) {
      return;
    }
    const candidate = ownField(object, "description");
    if (typeof candidate === "string") {
      description = candidate;
    }
  });
  return { value, description };
}

/**
 * `deref` for a JSON Schema (OpenAPI 3.1): a boolean schema (`true` or `false`) is returned as it is, and `visit` sees every object on the
 * reference chain, so a keyword beside a `$ref` (which 3.1 allows) is checked as well as the target's.
 */
export function derefSchema(
  spec: JsonObject,
  value: unknown,
  operationId: string,
  what: string,
  visit?: (schema: JsonObject) => void
): JsonObject | boolean {
  let current = value;
  for (let hops = 0; hops <= MAX_REF_HOPS; hops += 1) {
    if (typeof current === "boolean") {
      return current;
    }
    if (!isObject(current)) {
      throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `${what} is not an object`, operationId);
    }
    visit?.(current);
    const ref = ownField(current, "$ref");
    if (ref === undefined) {
      return current;
    }
    current = resolveRef(spec, ref, operationId, what);
  }
  throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `${what} has a reference cycle`, operationId);
}

export type QueryValue = string | number | boolean;
type ScalarType = "string" | "integer" | "number" | "boolean";

export interface PathParameter {
  name: string;
  description?: string;
}

export interface QueryParameter {
  name: string;
  /** The flag without its dashes, such as `page-size` for `pageSize`. */
  flag: string;
  /** The key commander stores the flag's value under. */
  attribute: string;
  type: ScalarType;
  required: boolean;
  description?: string;
  choices?: readonly string[];
  default?: QueryValue;
}

export interface OperationParameters {
  path: PathParameter[];
  query: QueryParameter[];
}

/** Letters, digits, `_` and single `-` between words: commander splits a flag on each `-` to name its value. */
const PARAMETER_NAME = /^[A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*$/;
/** Flags the generated commands or a cliFn host already use. */
const RESERVED_FLAGS = new Set(["data", "help", "json", "quiet", "verbose", "color", "no-color", "yes", "version"]);

function toFlag(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/**
 * commander's attribute name for a long flag: dash-separated words joined in camel case. Two flags can share one
 * (`--a-1` and `--a1`), which `readParameters` rejects, since commander would merge their values.
 */
function toAttribute(flag: string): string {
  return flag.split("-").reduce((joined, word) => joined + word.charAt(0).toUpperCase() + word.slice(1));
}

function scalarType(type: unknown): ScalarType | undefined {
  return type === "string" || type === "integer" || type === "number" || type === "boolean" ? type : undefined;
}

function matchesType(value: unknown, type: ScalarType): value is QueryValue {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
  }
}

interface QueryKeywords {
  type: ScalarType;
  enumValues?: unknown[];
  defaultValue?: unknown;
}

/**
 * Keywords that apply other schemas to the query value itself. A flag cannot honour them (its type, choices and default
 * come from `type`, `enum`, `const` and `default` alone), so a query schema with one is rejected rather than having it
 * ignored. Plain validation keywords (`minimum`, `pattern`, `format`, ...) are left to the server.
 */
const QUERY_APPLICATORS = [
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependentSchemas",
  "$dynamicRef",
  "$recursiveRef",
] as const;

/**
 * The keywords a query flag takes from its schema, read from every object on the `$ref` chain (3.1 allows keywords
 * beside a `$ref`, and both apply): every `type` given must agree (`integer` with `number` is `integer`), the allowed
 * values are those every `enum` and `const` (a one-value enum) lists, and the nearest `default` wins. An in-place
 * applicator anywhere on the chain is rejected.
 */
function queryKeywords(spec: JsonObject, schema: unknown, name: string, operationId: string): QueryKeywords {
  const unsupported = (reason: string): OpenApiGenerationError =>
    new OpenApiGenerationError("CLIFN_OPENAPI_UNSUPPORTED_PARAMETER", `query parameter ${name} ${reason}`, operationId);
  const types: unknown[] = [];
  let enumValues: unknown[] | undefined;
  let defaultValue: unknown;
  const allow = (listed: readonly unknown[]): void => {
    enumValues = enumValues === undefined ? [...listed] : enumValues.filter((value) => listed.includes(value));
  };
  const resolved = derefSchema(spec, schema, operationId, `query parameter ${name}'s schema`, (object) => {
    const applicator = QUERY_APPLICATORS.find((keyword) => ownField(object, keyword) !== undefined);
    if (applicator !== undefined) {
      throw unsupported(`has ${applicator} in its schema, which a flag cannot apply`);
    }
    const type = ownField(object, "type");
    if (type !== undefined) {
      types.push(type);
    }
    const enumChoices = ownField(object, "enum");
    if (enumChoices !== undefined) {
      if (!Array.isArray(enumChoices)) {
        throw new OpenApiGenerationError(
          "CLIFN_OPENAPI_INVALID_SPEC",
          `query parameter ${name} has an enum that is not an array`,
          operationId
        );
      }
      allow(enumChoices);
    }
    const exactValue = ownField(object, "const");
    if (exactValue !== undefined) {
      allow([exactValue]);
    }
    if (defaultValue === undefined) {
      defaultValue = ownField(object, "default");
    }
  });
  // A `false` schema allows no value; `true` adds no keyword to those beside its `$ref`. Every type given applies, so
  // `integer` beside `number` (either order) is an integer; any other mix has no single flag type.
  const distinct = [...new Set(types)];
  const numeric = distinct.length === 2 && distinct.includes("integer") && distinct.includes("number");
  const type = resolved === false ? undefined : scalarType(numeric ? "integer" : distinct[0]);
  if (type === undefined || (!numeric && distinct.length > 1)) {
    throw unsupported("must have one string, integer, number or boolean type");
  }
  if (enumValues !== undefined && enumValues.length === 0) {
    throw unsupported("has no value that every enum and const on its schema allows");
  }
  return {
    type,
    ...(enumValues === undefined ? {} : { enumValues }),
    ...(defaultValue === undefined ? {} : { defaultValue }),
  };
}

interface ParameterFields {
  name: string;
  location: string;
  schema: unknown;
  content: unknown;
  required: boolean;
  description: string | undefined;
}

function queryParameter(spec: JsonObject, parameter: ParameterFields, operationId: string): QueryParameter {
  const { name } = parameter;
  const { type, enumValues, defaultValue } = queryKeywords(spec, parameter.schema, name, operationId);
  const flag = toFlag(name);
  if (RESERVED_FLAGS.has(flag)) {
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_NAME_CONFLICT",
      `query parameter ${name} would take the reserved flag --${flag}`,
      operationId
    );
  }
  if (flag.startsWith("no-")) {
    // commander reads --no-<name> as the negation of --<name> and stores it under <name>.
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_NAME_CONFLICT",
      `query parameter ${name} would take --${flag}, which commander reads as a negated flag`,
      operationId
    );
  }
  const attribute = toAttribute(flag);
  if (attribute in Object.prototype) {
    // commander keeps option values on a plain object, so an inherited member (constructor, toString, ...) would
    // satisfy a required flag or pass for a value that was never typed.
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_NAME_CONFLICT",
      `query parameter ${name} would be stored under ${attribute}, which every object inherits`,
      operationId
    );
  }
  const result: QueryParameter = {
    name,
    flag,
    attribute,
    type,
    required: parameter.required,
  };
  if (typeof parameter.description === "string") {
    result.description = parameter.description;
  }
  if (enumValues !== undefined) {
    // The type applies beside the enum and const, so only the values of that type are allowed (`{ type: integer }`
    // beside `enum: [1, 1.5]` allows 1).
    const allowed = enumValues.filter((value) => matchesType(value, type));
    if (allowed.length === 0) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
        `query parameter ${name} has no enum value that is a ${type}`,
        operationId
      );
    }
    result.choices = allowed.map(String);
  } else if (type === "boolean") {
    result.choices = ["true", "false"];
  }
  if (defaultValue !== undefined) {
    if (!matchesType(defaultValue, type) || (result.choices && !result.choices.includes(String(defaultValue)))) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_INVALID_SPEC",
        `query parameter ${name} has a default that does not fit its schema`,
        operationId
      );
    }
    result.default = defaultValue;
  }
  return result;
}

/**
 * Reads an operation's parameters, the path item's first and the operation's overriding them by name and location; a
 * list that declares one name and location twice is `CLIFN_OPENAPI_INVALID_SPEC`.
 * Path parameters come in the order the path names them. Header and cookie parameters are
 * `CLIFN_OPENAPI_UNSUPPORTED_PARAMETER`.
 */
export function readParameters(
  spec: JsonObject,
  path: string,
  pathItem: JsonObject,
  operation: JsonObject,
  operationId: string
): OperationParameters {
  const merged = new Map<string, ParameterFields>();
  for (const [level, list] of [
    ["path item", ownField(pathItem, "parameters")],
    ["operation", ownField(operation, "parameters")],
  ] as const) {
    if (list === undefined) {
      continue;
    }
    if (!Array.isArray(list)) {
      throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", "parameters is not an array", operationId);
    }
    // The operation's list overrides the path item's, but one list naming a parameter twice is ambiguous.
    const declared = new Set<string>();
    for (const entry of list) {
      const { value, description } = derefWithDescription(spec, entry, operationId, "a parameter");
      const name = ownField(value, "name");
      const location = ownField(value, "in");
      if (typeof name !== "string" || typeof location !== "string") {
        throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", "a parameter has no name or location", operationId);
      }
      const key = `${location}:${name}`;
      if (declared.has(key)) {
        throw new OpenApiGenerationError(
          "CLIFN_OPENAPI_INVALID_SPEC",
          `the ${level}'s parameters declare ${location} parameter ${name} twice`,
          operationId
        );
      }
      declared.add(key);
      merged.set(key, {
        name,
        location,
        schema: ownField(value, "schema"),
        content: ownField(value, "content"),
        required: ownField(value, "required") === true,
        description,
      });
    }
  }

  const positional: PathParameter[] = [];
  const query: QueryParameter[] = [];
  const flags = new Set<string>();
  const attributes = new Set<string>();
  for (const parameter of merged.values()) {
    const { name, location } = parameter;
    if (location !== "path" && location !== "query") {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
        `${location} parameter ${name} is not supported (only path and query parameters are)`,
        operationId
      );
    }
    if (!PARAMETER_NAME.test(name)) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
        `${location} parameter ${JSON.stringify(name)} is not a usable name`,
        operationId
      );
    }
    if (parameter.content !== undefined || parameter.schema === undefined) {
      // A `content` parameter is serialized as its media type says, which a positional or flag cannot do.
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
        `${location} parameter ${name} ${parameter.content === undefined ? "has no schema" : "is described by content, not a schema"}`,
        operationId
      );
    }
    if (location === "query") {
      const read = queryParameter(spec, parameter, operationId);
      if (flags.has(read.flag) || attributes.has(read.attribute)) {
        throw new OpenApiGenerationError(
          "CLIFN_OPENAPI_NAME_CONFLICT",
          `query parameter ${name} takes the same flag as another, --${read.flag}`,
          operationId
        );
      }
      flags.add(read.flag);
      attributes.add(read.attribute);
      query.push(read);
    }
  }

  const placeholders = new Set<string>();
  for (const [, name] of path.matchAll(/\{([^{}]*)\}|[{}]/g)) {
    if (name === undefined) {
      throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", "the path has an invalid parameter template", operationId);
    }
    if (placeholders.has(name)) {
      throw new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `the path names {${name}} twice`, operationId);
    }
    placeholders.add(name);
    const parameter = merged.get(`path:${name}`);
    if (parameter === undefined) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_INVALID_SPEC",
        `path parameter ${name} is not declared`,
        operationId
      );
    }
    if (!parameter.required) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_INVALID_SPEC", `path parameter ${name} must declare required: true`, operationId
      );
    }
    derefSchema(spec, parameter.schema, operationId, `path parameter ${name} schema`);
    positional.push({
      name,
      ...(typeof parameter.description === "string" ? { description: parameter.description } : {}),
    });
  }
  if (positional.length !== [...merged.keys()].filter((key) => key.startsWith("path:")).length) {
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_INVALID_SPEC",
      "a declared path parameter is not in the path",
      operationId
    );
  }
  return { path: positional, query };
}

function invalidValue(message: string): Error {
  // commander reports a parser error with this code as a usage error, naming the flag.
  return Object.assign(new Error(message), { code: "commander.invalidArgument", exitCode: 1 });
}

/** Turns a flag's text into the query value of its type; a value of the wrong type is a usage error. */
export function parseQueryValue(parameter: QueryParameter, text: string): QueryValue {
  if (parameter.choices !== undefined && !parameter.choices.includes(text)) {
    throw invalidValue(`Allowed choices are ${parameter.choices.join(", ")}.`);
  }
  switch (parameter.type) {
    case "string":
      return text;
    case "boolean":
      return text === "true";
    case "integer": {
      const value = Number(text);
      if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(value)) {
        throw invalidValue(`Expected an integer, got ${JSON.stringify(text)}.`);
      }
      return value;
    }
    case "number": {
      const value = Number(text);
      if (text.trim() === "" || !Number.isFinite(value)) {
        throw invalidValue(`Expected a number, got ${JSON.stringify(text)}.`);
      }
      return value;
    }
  }
}
