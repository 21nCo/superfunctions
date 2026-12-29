import { optionOverwritesCommandMember, type OpenApiProgram } from "../openapi/generate.js";
import { isObject, ownField, parseQueryValue, type QueryParameter } from "../openapi/params.js";
import { terminalSafe } from "../openapi/problems.js";
import type { McpProgram } from "./generate.js";

type ScalarKind = "string" | "integer" | "number" | "boolean";

/** One top-level input property that has a flag of its own. */
export interface ToolOption {
  /** The property's name in the tool's arguments. */
  property: string;
  /** The flag without its dashes, such as `page-size` for `pageSize` or `page_size`. */
  flag: string;
  /** The key commander stores the flag's value under. */
  attribute: string;
  /** `json` is any value given as JSON text: an object, an array of objects, or a property with no single type. */
  kind: ScalarKind | "json";
  /** An array of scalars: the flag may be given several times, once per item. */
  repeatable: boolean;
  required: boolean;
  description: string;
  choices?: readonly string[];
}

export interface ToolOptions {
  options: ToolOption[];
  /** Properties with no flag of their own (a reserved or unusable name); `--input` still sets them. */
  inputOnly: string[];
  /** Required properties that are `inputOnly`. */
  requiredInputOnly: string[];
}

/** Flags a cliFn host or a generated command already uses. */
const RESERVED_FLAGS = ["input", "help", "version", "json", "quiet", "verbose", "color", "yes"];
/** Lowercase words joined by single dashes: commander splits a flag on each `-` to name its value. */
const FLAG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** `pageSize`, `page_size` and `page.size` all become `page-size`. */
export function kebabCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function toAttribute(flag: string): string {
  return flag.replace(/-([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function scalarKind(type: unknown): ScalarKind | undefined {
  return type === "string" || type === "integer" || type === "number" || type === "boolean" ? type : undefined;
}

/** The one type a schema allows, ignoring `null` in a type list such as `["string", "null"]`. */
function singleType(schema: Record<string, unknown>): unknown {
  const type = ownField(schema, "type");
  if (!Array.isArray(type)) {
    return type;
  }
  const named = type.filter((entry) => entry !== "null");
  return named.length === 1 ? named[0] : undefined;
}

function matchesKind(value: unknown, kind: ScalarKind): boolean {
  if (kind === "string" || kind === "boolean") {
    return typeof value === kind;
  }
  return typeof value === "number" && (kind === "number" ? Number.isFinite(value) : Number.isSafeInteger(value));
}

/** The enum as flag text, when every allowed value (other than null) is a scalar of the option's kind. */
function choicesOf(schema: Record<string, unknown>, kind: ScalarKind): string[] | undefined {
  const allowed = ownField(schema, "enum");
  if (!Array.isArray(allowed) || kind === "boolean") {
    return undefined;
  }
  const values = allowed.filter((value) => value !== null);
  return values.length > 0 && values.every((value) => matchesKind(value, kind)) ? values.map(String) : undefined;
}

function shape(schema: Record<string, unknown>): Pick<ToolOption, "kind" | "repeatable" | "choices"> {
  const type = singleType(schema);
  const kind = scalarKind(type);
  if (kind !== undefined) {
    return { kind, repeatable: false, choices: choicesOf(schema, kind) };
  }
  const items = ownField(schema, "items");
  if (type === "array" && isObject(items)) {
    const itemKind = scalarKind(singleType(items));
    if (itemKind !== undefined && itemKind !== "boolean") {
      return { kind: itemKind, repeatable: true, choices: choicesOf(items, itemKind) };
    }
  }
  return { kind: "json", repeatable: false };
}

function optionDescription(schema: Record<string, unknown>, option: Pick<ToolOption, "repeatable" | "required">): string {
  const description = ownField(schema, "description");
  const fallback = ownField(schema, "default");
  const scalarDefault = ["string", "number", "boolean"].includes(typeof fallback);
  const parts = [
    typeof description === "string" ? description.replace(/\s+/g, " ").trim() : "",
    option.repeatable ? "(repeatable)" : "",
    option.required ? "(required)" : "",
    scalarDefault ? `(default: ${JSON.stringify(fallback)})` : "",
  ];
  return terminalSafe(parts.filter((part) => part !== "").join(" "));
}

/** Plans one flag per top-level property of the tool's input schema. `claimed` holds the flags already taken. */
export function planOptions(inputSchema: Record<string, unknown>, claimed: ReadonlySet<string>, program: OpenApiProgram): ToolOptions {
  const properties = ownField(inputSchema, "properties");
  const requiredList = ownField(inputSchema, "required");
  const required = new Set(Array.isArray(requiredList) ? requiredList.filter((name) => typeof name === "string") : []);
  const plan: ToolOptions = { options: [], inputOnly: [], requiredInputOnly: [] };
  const flags = new Set([...RESERVED_FLAGS, ...claimed]);
  const attributes = new Set<string>();

  for (const [property, value] of Object.entries(isObject(properties) ? properties : {})) {
    const flag = kebabCase(property);
    const attribute = toAttribute(flag);
    // commander reads `--no-x` as the negation of `--x`, so such a name cannot be a flag of its own.
    const usable = FLAG.test(flag) && !flag.startsWith("no-") && !flags.has(flag) && !attributes.has(attribute) &&
      !optionOverwritesCommandMember(program, attribute);
    if (!usable) {
      plan.inputOnly.push(property);
      if (required.has(property)) {
        plan.requiredInputOnly.push(property);
      }
      continue;
    }
    flags.add(flag);
    attributes.add(attribute);
    const schema = isObject(value) ? value : {};
    const base = { ...shape(schema), required: required.has(property) };
    plan.options.push({ property, flag, attribute, ...base, description: optionDescription(schema, base) });
  }
  return plan;
}

function invalidValue(message: string): Error {
  // commander reports a parser error with this code as a usage error that names the flag.
  return Object.assign(new Error(message), { code: "commander.invalidArgument", exitCode: 1 });
}

// Passing the raw value to Commander's parser error path would print it.
export const invalidJsonValue = Symbol("invalid JSON option");

function parseValue(option: ToolOption, text: string, previous: unknown): unknown {
  if (option.kind === "json") {
    try {
      JSON.parse(text);
      return previous === invalidJsonValue ? invalidJsonValue : text;
    } catch {
      return invalidJsonValue;
    }
  }
  if (option.kind === "boolean" && text !== "true" && text !== "false") {
    throw invalidValue(`Expected true or false, got ${JSON.stringify(text)}.`);
  }
  const parameter: QueryParameter = {
    name: option.property,
    flag: option.flag,
    attribute: option.attribute,
    type: option.kind,
    required: option.required,
  };
  const value = parseQueryValue(parameter, text);
  if (option.choices !== undefined && !option.choices.includes(String(value))) {
    throw invalidValue(`Allowed choices are ${option.choices.map(terminalSafe).join(", ")}.`);
  }
  return value;
}

function placeholder(option: ToolOption): string {
  // A bare boolean flag means true; `--flag false` turns it off.
  return option.kind === "boolean" ? "[boolean]" : `<${option.kind}>`;
}

/** Adds the planned flags and `--input` to a generated command. */
export function addOptions(command: McpProgram, plan: ToolOptions): void {
  const reportError = command.error;
  if (reportError !== undefined) {
    // Escape the complete usage error after Commander adds the flag and raw argument.
    const error: NonNullable<McpProgram["error"]> = function (this: McpProgram, message, options) {
      reportError.call(this, options?.code === "commander.invalidArgument" ? terminalSafe(message) : message, options);
    };
    Object.defineProperty(command, "error", { configurable: true, writable: true, value: error });
  }
  for (const option of plan.options) {
    const added = command.createOption(`--${option.flag} ${placeholder(option)}`, option.description);
    if (option.choices !== undefined) {
      // For the help text; the parser below checks the value itself.
      added.choices(option.choices.map(terminalSafe));
    }
    // commander passes the value kept so far as a second argument, which a repeatable flag appends to.
    added.argParser((text: string, ...rest: unknown[]) => {
      const value = parseValue(option, text, rest[0]);
      if (!option.repeatable) {
        return value;
      }
      return [...(Array.isArray(rest[0]) ? (rest[0] as unknown[]) : []), value];
    });
    command.addOption(added);
  }
  const only = plan.inputOnly.length > 0 ? ` The only way to set: ${terminalSafe(plan.inputOnly.join(", "))}.` : "";
  command.addOption(
    command.createOption(
      "--input <source>",
      `All arguments as one JSON object, instead of the other options: inline JSON, @file, or - for stdin.${only}`
    )
  );
}

/** What one run gave: the arguments its flags set, by property name, and `--input` when given. */
export interface GivenOptions {
  flags: Record<string, unknown>;
  input: string | undefined;
}

export function readOptions(plan: ToolOptions, values: Record<string, unknown>): GivenOptions {
  const given = plan.options
    .filter(({ attribute }) => Object.hasOwn(values, attribute) && values[attribute] !== undefined)
    .map(({ property, attribute }) => [property, values[attribute]] as const);
  const input = Object.hasOwn(values, "input") ? values.input : undefined;
  // fromEntries defines own properties, so a property named `__proto__` stays an argument.
  return { flags: Object.fromEntries(given), input: typeof input === "string" ? input : undefined };
}

/** Clear the generated flags after a run or before an attempt that may fail without reaching the action. */
export function resetOptions(command: OpenApiProgram, plan: ToolOptions): void {
  const set = (command as { setOptionValueWithSource?: unknown }).setOptionValueWithSource;
  if (typeof set !== "function") {
    return;
  }
  for (const attribute of [...plan.options.map((option) => option.attribute), "input"]) {
    (set as (key: string, value: unknown, source: string | undefined) => unknown).call(command, attribute, undefined, undefined);
  }
}

/** Read host defaults once, before clearing values for the first parse. */
export function resetOptionsBeforeParse(command: OpenApiProgram, plan: ToolOptions): () => GivenOptions {
  const leaf = command as OpenApiProgram & { parseOptions?: (argv: string[]) => unknown; opts?: () => Record<string, unknown> };
  let defaults: GivenOptions | undefined;
  const parseOptions = leaf.parseOptions;
  if (typeof parseOptions === "function") {
    leaf.parseOptions = function (argv) {
      defaults ??= readOptions(plan, leaf.opts?.() ?? {});
      resetOptions(this, plan);
      return parseOptions.call(this, argv);
    };
  }
  return () => defaults ?? { flags: {}, input: undefined };
}
