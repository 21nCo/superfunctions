import { AsyncLocalStorage } from "node:async_hooks";
import { write, writeSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { classifyRunnerError } from "../errors.js";
import { serializeJson } from "../output-json.js";
import { runAction, type RunnerOptions } from "../runner.js";
import { resolveRunnerOptions } from "../terminal.js";
import { checkResponses, isExtension, readBody, readRequestBody, type BodyInput, type RequestBody } from "./body.js";
import { collectPages, pageLimit, pageQuery, pagingControls, readPaging, type CallResult, type Paging } from "./paging.js";
import {
  isObject,
  ownField,
  parseQueryValue,
  readParameters,
  resolveRef,
  type JsonObject,
  type PathParameter,
  type QueryParameter,
  type QueryValue,
} from "./params.js";
import {
  mapProblem,
  OpenApiCommandError,
  OpenApiGenerationError,
  problemDocument,
  problemText,
} from "./problems.js";
import { writeTextResult } from "./text-output.js";

/** The commander option methods the generator uses (commander 12 and later), so the library is never imported. */
export interface OpenApiCommanderOption {
  choices(values: readonly string[]): unknown;
  default(value: unknown): unknown;
  argParser(parse: (value: string) => unknown): unknown;
}

/**
 * A command the generated commands are nested under, as far as its options go: commander lets a command claim its own
 * options after a subcommand's name, so a generated flag may take none of their spellings.
 */
export interface OpenApiProgramAncestor {
  /**
   * The command's options (commander's `options`) with their spellings: commander keeps the first of two long ones
   * (`--limit, --max <n>`) in `short`.
   */
  readonly options?: readonly { readonly short?: string; readonly long?: string }[];
  /** The command this one is nested under (commander's `parent`), checked the same way. */
  readonly parent?: OpenApiProgramAncestor | null;
}

/**
 * The commander command methods the generator uses. Pass your commander `Command` (the program, or a subcommand to
 * nest the generated commands under); cliFn keeps commander out of its dependencies (D6).
 */
export interface OpenApiProgram extends OpenApiProgramAncestor {
  /** The program's commands; a generated group may take neither a command's name nor one of its aliases. */
  readonly commands: readonly { name(): string; aliases?(): readonly string[] }[];
  command(name: string): OpenApiProgram;
  description(text: string): unknown;
  argument(name: string, description?: string): unknown;
  createOption(flags: string, description?: string): OpenApiCommanderOption;
  addOption(option: OpenApiCommanderOption): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- commander types the handler's arguments as any.
  action(handler: (...args: any[]) => void | Promise<void>): unknown;
  optsWithGlobals(): Record<string, unknown>;
  /** The operands of the run (commander's `args`), so a generated command can refuse those beyond its path parameters. */
  readonly args?: readonly string[];
  /**
   * Commander's `allowExcessArguments`: each generated command allows them, whatever it inherited from the host, so its
   * own check refuses extra operands as a usage error (exit 2, a CLI-22 document in `--json`).
   */
  allowExcessArguments?(allow?: boolean): unknown;
}

/** What a generated command passes to `call`: path parameters by name, the query flags given or defaulted, the body. */
export interface OpenApiCallInput {
  params: Record<string, string>;
  query: Record<string, QueryValue>;
  /** The parsed JSON body; `undefined` when the operation has none or an optional one was not given. */
  body: unknown;
}

/** The host's response: its HTTP status and parsed JSON body (`data`). A status of 400 or more is a problem. */
export interface OpenApiCallResponse {
  status: number;
  data?: unknown;
}

export type OpenApiCall = (
  operationId: string,
  input: OpenApiCallInput
) => OpenApiCallResponse | Promise<OpenApiCallResponse>;

export interface CommandsFromOpenApiOptions<TProgram extends OpenApiProgram = OpenApiProgram> {
  /** The commander command the `<tag>` groups are added to. */
  program: TProgram;
  /** Operation IDs or tags to expose; nothing is exposed by default. */
  include: readonly string[];
  /** Calls one operation; authentication, base URL and retries stay in the host. */
  call: OpenApiCall;
  /** Verb names by operation ID, replacing the derived `list`, `get`, `create`, `update`, `delete` or `search`. */
  naming?: Readonly<Record<string, string>>;
  /**
   * Cursor paging by operation ID. `--cursor` sets the initial query value at `cursorParam`.
   * With `--all`, collect each response's `items` array and follow its `nextField` until the page limit
   * or an absent, null or empty cursor. Without `--all`, return the original response body.
   */
  paging?: Readonly<Record<string, Readonly<Paging>>>;
  /**
   * Runner options laid over those the global `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes` give. A flag
   * typed on the command line still wins over them (so `--json` always selects JSON mode), while one set by its default
   * or the environment does not, and a run in JSON mode always prints one CLI-22 result document, whatever `jsonStyle`
   * says.
   */
  runnerOptions?: RunnerOptions;
  /** Where a body without `--data` is read from; defaults to `process.stdin`. */
  stdin?: BodyInput;
}

const HTTP_METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"] as const;
const COMMAND_NAME = /^[a-z0-9][a-z0-9-]*$/;

interface OperationPlan {
  operationId: string;
  tag: string;
  verb: string;
  description: string;
  path: PathParameter[];
  query: QueryParameter[];
  body: RequestBody | undefined;
  paging: Paging | undefined;
}

function generatedOptions(plan: OperationPlan): readonly { flag: string; attribute: string }[] {
  return [
    ...plan.query,
    ...(plan.body ? [{ flag: "data", attribute: "data" }] : []),
    ...(plan.paging ? pagingControls : []),
  ];
}

interface SpecOperation {
  operationId: string | undefined;
  method: string;
  path: string;
  pathItem: JsonObject;
  operation: JsonObject;
}

function invalid(message: string, operationId?: string): OpenApiGenerationError {
  return new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", message, operationId);
}

function commandName(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function firstLine(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim().split(/\r\n|[\n\r\u2028\u2029]/, 1)[0]?.trimEnd()
    : undefined;
}

/** Local `$ref`s followed on a path item before one is reported as a cycle. */
const MAX_PATH_ITEM_HOPS = 32;

/**
 * A path item with its local `$ref`s followed. A field beside a `$ref` is kept with those of the item it references; one
 * both give is `CLIFN_OPENAPI_INVALID_SPEC` (OpenAPI leaves it undefined), except `summary`, `description` and
 * extensions, where the nearest wins. The merge has no prototype, so a `__proto__` key is only an unknown field: it cannot
 * lend the item an operation or parameters it does not declare.
 */
function resolvePathItem(spec: JsonObject, value: unknown, path: string): JsonObject {
  const merged = Object.create(null) as JsonObject;
  let current = value;
  for (let hops = 0; hops <= MAX_PATH_ITEM_HOPS; hops += 1) {
    if (!isObject(current)) {
      throw invalid(`the path item ${path} is not an object`);
    }
    for (const [key, field] of Object.entries(current)) {
      if (key === "$ref") {
        continue;
      }
      if (Object.hasOwn(merged, key)) {
        if (key === "summary" || key === "description" || isExtension(key)) {
          continue;
        }
        throw invalid(`the path item ${path} has ${key} both beside its $ref and in the path item it references`);
      }
      merged[key] = field;
    }
    const ref = ownField(current, "$ref");
    if (ref === undefined) {
      return merged;
    }
    current = resolveRef(spec, ref, undefined, `the path item ${path}`);
  }
  throw invalid(`the path item ${path} has a reference cycle`);
}

interface OperationListing {
  operations: SpecOperation[];
  /** Path items that could not be read, with why: they fail generation only when they could hold a selection. */
  unreadable: OpenApiGenerationError[];
  /** Every operation ID visible in the paths, read or not, by `METHOD path`: call() is keyed by it. */
  idLocations: Map<string, Set<string>>;
}

function location(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

/**
 * Records the operation ID of each method object on a path item and on each local path item it references, as far as
 * the chain can be followed: a malformed sibling, an overlap or a broken $ref that makes the item unreadable does not
 * hide an ID the item does show.
 */
function recordIds(spec: JsonObject, value: unknown, path: string, idLocations: Map<string, Set<string>>): void {
  const seen = new Set<unknown>();
  let current = value;
  while (isObject(current) && !seen.has(current)) {
    seen.add(current);
    for (const method of HTTP_METHODS) {
      const operation = ownField(current, method);
      const id = isObject(operation) ? ownField(operation, "operationId") : undefined;
      if (typeof id === "string" && id !== "") {
        const locations = idLocations.get(id) ?? new Set<string>();
        locations.add(location(method, path));
        idLocations.set(id, locations);
      }
    }
    const ref = ownField(current, "$ref");
    if (ref === undefined) {
      return;
    }
    try {
      current = resolveRef(spec, ref, undefined, `the path item ${path}`);
    } catch (error) {
      if (!(error instanceof OpenApiGenerationError)) {
        throw error;
      }
      return;
    }
  }
}

function listOperations(spec: JsonObject): OperationListing {
  const paths = ownField(spec, "paths");
  if (!isObject(paths)) {
    throw invalid("the document has no paths object");
  }
  const listing: OperationListing = { operations: [], unreadable: [], idLocations: new Map() };
  for (const [path, value] of Object.entries(paths)) {
    if (isExtension(path)) {
      continue;
    }
    recordIds(spec, value, path, listing.idLocations);
    try {
      const pathItem = resolvePathItem(spec, value, path);
      const operations: SpecOperation[] = [];
      for (const method of HTTP_METHODS) {
        const operation = ownField(pathItem, method);
        if (operation === undefined) {
          continue;
        }
        if (!isObject(operation)) {
          throw invalid(`${method.toUpperCase()} ${path} is not an object`);
        }
        // Own fields only, as for the methods: an inherited operationId or tag never exposes or dispatches an operation.
        const id = ownField(operation, "operationId");
        operations.push({ operationId: typeof id === "string" && id !== "" ? id : undefined, method, path, pathItem, operation });
      }
      listing.operations.push(...operations);
    } catch (error) {
      if (!(error instanceof OpenApiGenerationError)) {
        throw error;
      }
      listing.unreadable.push(error);
    }
  }
  return listing;
}

function select({ operations, unreadable, idLocations }: OperationListing, include: unknown): SpecOperation[] {
  if (!Array.isArray(include)) {
    throw new OpenApiGenerationError("CLIFN_OPENAPI_UNKNOWN_INCLUDE", "include must be a list of operation IDs or tags");
  }
  const selected = new Set<SpecOperation>();
  // An entry that may name an operation in a path item that could not be read; it fails after the shared-ID check.
  let unreadableEntry: string | undefined;
  for (const entry of include) {
    if (typeof entry !== "string") {
      throw new OpenApiGenerationError("CLIFN_OPENAPI_UNKNOWN_INCLUDE", "include entries must be strings");
    }
    const byId = operations.filter((op) => op.operationId === entry);
    const matches = byId.length > 0 ? byId : operations.filter((op) => tagsOf(op.operation).includes(entry));
    // An operation ID found among readable path items is all there is (a shared one fails below); a tag may have members
    // in a path item that could not be read, and an ID not found may be there, so either fails with that path item's
    // error rather than missing them.
    if (byId.length === 0 && unreadable.length > 0) {
      unreadableEntry ??= entry;
    } else if (matches.length === 0) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_UNKNOWN_INCLUDE",
        `${JSON.stringify(entry)} names no operation ID or tag in the document`
      );
    }
    for (const match of matches) {
      selected.add(match);
    }
  }
  // Spec order, whatever the order of the include list.
  const chosen = operations.filter((op) => selected.has(op));
  // call() is keyed by operation ID, so two operations sharing one would reach the same host route with different
  // parameter contracts: a selected operation whose ID the document shows anywhere else, in a path item that could be
  // read or not, fails generation.
  for (const op of chosen) {
    const own = location(op.method, op.path);
    const twin = op.operationId === undefined ? undefined : [...(idLocations.get(op.operationId) ?? [])].find((at) => at !== own);
    if (twin !== undefined) {
      throw invalid(`operation ID ${JSON.stringify(op.operationId)} is used by both ${own} and ${twin}`, op.operationId);
    }
  }
  if (unreadableEntry !== undefined) {
    const [first] = unreadable;
    throw new OpenApiGenerationError(first.code, `${first.message}, and it may hold this operation or tag member`, unreadableEntry);
  }
  return chosen;
}

function tagsOf(operation: JsonObject): string[] {
  const tags = ownField(operation, "tags");
  return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [];
}

function deriveVerb({ method, path }: SpecOperation): string | undefined {
  const segments = path.split("/").filter((segment) => segment !== "");
  const last = segments.at(-1) ?? "";
  if (last === "search" && (method === "get" || method === "post")) {
    return "search";
  }
  switch (method) {
    case "get":
      // A last segment ending in a template (`{itemId}`, `item-{itemId}`) names one item; readParameters checks each
      // template is a declared path parameter.
      return /\{[^{}]+\}$/.test(last) ? "get" : "list";
    case "post":
      return "create";
    case "put":
    case "patch":
      return "update";
    case "delete":
      return "delete";
    default:
      return undefined;
  }
}

function plan(spec: JsonObject, op: SpecOperation, naming: Readonly<Record<string, string>>, pagingConfig: unknown): OperationPlan {
  const { operationId, operation } = op;
  if (operationId === undefined) {
    throw invalid(`${op.method.toUpperCase()} ${op.path} has no operationId`);
  }
  const callbacks = ownField(operation, "callbacks");
  if (callbacks !== undefined && (!isObject(callbacks) || Object.keys(callbacks).length > 0)) {
    throw new OpenApiGenerationError("CLIFN_OPENAPI_UNSUPPORTED_CALLBACK", "callbacks are not supported", operationId);
  }
  const tagName = tagsOf(operation)[0];
  if (tagName === undefined) {
    throw new OpenApiGenerationError("CLIFN_OPENAPI_UNSUPPORTED_OPERATION", "the operation has no tag", operationId);
  }
  const named = Object.hasOwn(naming, operationId) ? naming[operationId] : undefined;
  const verb = named ?? deriveVerb(op);
  if (verb === undefined) {
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_UNSUPPORTED_OPERATION",
      `no verb for ${op.method.toUpperCase()}; name it in naming`,
      operationId
    );
  }
  const tag = commandName(tagName);
  for (const [kind, name] of [
    ["tag", tag],
    ["verb", verb],
  ] as const) {
    if (!COMMAND_NAME.test(name) || name === "help") {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `${kind} ${JSON.stringify(name)} is not a usable command name`,
        operationId
      );
    }
  }
  const parameters = readParameters(spec, op.path, op.pathItem, operation, operationId);
  const body = readRequestBody(spec, operation, operationId);
  checkResponses(spec, operation, operationId);
  const paging = readPaging(pagingConfig, operationId);
  return {
    operationId,
    tag,
    verb,
    description: firstLine(ownField(operation, "summary")) ?? firstLine(ownField(operation, "description")) ?? operationId,
    path: parameters.path,
    query: paging ? pageQuery(parameters.query, paging, operationId) : parameters.query,
    body,
    paging,
  };
}

function tagDescriptions(spec: JsonObject): Map<string, string> {
  const descriptions = new Map<string, string>();
  const tags = ownField(spec, "tags");
  for (const tag of Array.isArray(tags) ? tags : []) {
    if (!isObject(tag)) {
      continue;
    }
    const name = ownField(tag, "name");
    const description = firstLine(ownField(tag, "description"));
    if (typeof name === "string" && description !== undefined) {
      descriptions.set(commandName(name), description);
    }
  }
  return descriptions;
}

type Outcome = CallResult | { kind: "error"; error: unknown };

function readCallResponse(operationId: string, response: unknown): CallResult {
  const status = isObject(response) ? response.status : undefined;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
    throw new OpenApiCommandError(
      "CLIFN_OPENAPI_INVALID_RESPONSE",
      `call("${operationId}") must return { status, data } with an HTTP status`
    );
  }
  const data = (response as OpenApiCallResponse).data;
  return status >= 400 ? { kind: "problem", problem: mapProblem(status, data) } : { kind: "data", data };
}

async function callOperation(
  plan: OperationPlan,
  positionals: readonly unknown[],
  flags: Record<string, unknown>,
  options: CommandsFromOpenApiOptions,
  cwd: string
): Promise<Outcome> {
  try {
    const params: Record<string, string> = {};
    plan.path.forEach((parameter, index) => {
      params[parameter.name] = String(positionals[index]);
    });
    const query = Object.fromEntries(plan.query.flatMap(({ name, attribute }) =>
      flags[attribute] === undefined ? [] : [[name, flags[attribute] as QueryValue] as const]
    ));
    const limit = plan.paging ? pageLimit(flags.maxPages) : undefined;
    const body =
      plan.body === undefined
        ? undefined
        : await readBody({
            data: Object.hasOwn(flags, "data") && typeof flags.data === "string" ? flags.data : undefined,
            body: plan.body,
            cwd,
            stdin: options.stdin ?? process.stdin,
          });
    const request = async (query: Record<string, QueryValue>) =>
      readCallResponse(plan.operationId, await options.call(plan.operationId, { params, query, body }));
    return plan.paging && flags.all === true && limit !== undefined
      ? await collectPages(request, query, plan.paging, limit)
      : await request(query);
  } catch (error) {
    return { kind: "error", error };
  }
}

/**
 * An operand beyond the path parameters, which commander 12 would drop by default: often a body typed without `--data`,
 * so the operand is not quoted.
 */
function unexpectedArgument(plan: OperationPlan): OpenApiCommandError {
  const takes =
    plan.path.length === 0
      ? "takes no arguments"
      : `takes ${plan.path.length} argument${plan.path.length === 1 ? "" : "s"} (${plan.path.map((p) => p.name).join(", ")})`;
  const hint = plan.body === undefined ? "" : "; pass the request body with --data";
  return new OpenApiCommandError(
    "CLIFN_OPENAPI_UNEXPECTED_ARGUMENT",
    `${plan.tag} ${plan.verb} ${takes}, and more were given${hint}.`
  );
}

/**
 * The usage errors the generated action decides from this invocation before it reads a body or calls, in this order: an
 * operand beyond the path parameters, a required query flag neither given nor defaulted, and `--data` without a value.
 * commander checks none of them, so each is one named error (exit 2) in both modes.
 */
function usageError(plan: OperationPlan, invocation: Invocation): OpenApiCommandError | undefined {
  const { flags } = invocation;
  if (invocation.operandCount > plan.path.length) {
    return unexpectedArgument(plan);
  }
  // Only the command's own values: an inherited member such as `constructor` is no flag.
  const missing = plan.query.find(
    (parameter) => parameter.required && (!Object.hasOwn(flags, parameter.attribute) || flags[parameter.attribute] === undefined)
  );
  if (missing !== undefined) {
    return new OpenApiCommandError(
      "CLIFN_OPENAPI_MISSING_QUERY",
      `${plan.tag} ${plan.verb} needs --${missing.flag} <${missing.type}>.`
    );
  }
  // `--data` takes an optional value so that a bare one reaches this check: commander stores it as true.
  if (plan.body !== undefined && Object.hasOwn(flags, "data") && flags.data === true) {
    return new OpenApiCommandError(
      "CLIFN_OPENAPI_MISSING_DATA",
      "--data needs a value: <json>, @file or - for stdin (a value starting with - goes as --data=<value>)."
    );
  }
  return undefined;
}

type UpdateCheckOption = RunnerOptions["updateCheck"];

/** The runner's update-check lifecycle for a problem, which is printed outside it: tell the check its notice is unread. */
function discardUpdateCheck(updateCheck: UpdateCheckOption): void {
  try {
    const pending: unknown = updateCheck?.discard?.();
    if (typeof (pending as PromiseLike<unknown> | null)?.then === "function") {
      (pending as PromiseLike<unknown>).then(undefined, () => undefined);
    }
  } catch {
    // Advisory, as in the runner.
  }
}

/** Writes the check's notice after a text-mode problem, as the runner does after an action; advisory. */
async function writeUpdateNotice(updateCheck: UpdateCheckOption, stderr: (text: string) => void): Promise<void> {
  try {
    const notice: unknown = await updateCheck?.notice();
    if (typeof notice === "string" && notice !== "") {
      stderr(`${notice}\n`);
    }
  } catch {
    // The notice is lost; the problem's output and exit code stand.
  }
}

function hasQueuedStderr(stderr: typeof process.stderr): boolean {
  return stderr.writableLength > 0 && !stderr.destroyed && !stderr.errored;
}

function waitForStderrQueue(stderr: typeof process.stderr, retry: () => void): void {
  let waiting = true;
  let idleRecheck: NodeJS.Immediate | undefined;
  const cleanup = () => {
    waiting = false;
    clearInterval(timer);
    if (idleRecheck !== undefined) clearImmediate(idleRecheck);
    process.off("beforeExit", onIdle);
    process.off("exit", cleanup);
  };
  const resume = () => {
    if (!waiting || hasQueuedStderr(stderr)) return;
    cleanup();
    retry();
  };
  const onIdle = () => {
    // Let other beforeExit listeners uncork or schedule a flush first.
    // Give an abandoned queue only one extra turn.
    queueMicrotask(resume);
    idleRecheck ??= setImmediate(resume);
  };
  const timer = setInterval(resume, 10).unref();
  process.on("beforeExit", onIdle);
  process.once("exit", cleanup);
}

function writeStderrRecord(text: string, done: () => void): void {
  const buffer = Buffer.from(text);
  // Workers forward stream writes through a message channel. Hosts with queued records supply a shared writer.
  const stderr = isMainThread ? process.stderr : undefined;
  let offset = 0;
  const writeRemaining = () => {
    if (offset === 0 && stderr !== undefined && stderr.writableLength > 0) {
      if (hasQueuedStderr(stderr)) waitForStderrQueue(stderr, writeRemaining);
      else done();
      return;
    }
    const completeWrite = (error: NodeJS.ErrnoException | null, bytesWritten: number) => {
      if (error) {
        if (error.code === "EAGAIN" || error.code === "EWOULDBLOCK" || error.code === "EINTR") {
          setTimeout(writeRemaining, 10);
          return;
        }
      } else if (bytesWritten > 0) {
        offset += bytesWritten;
        if (offset < buffer.length) {
          writeRemaining();
          return;
        }
      }
      done();
    };
    if (stderr === undefined) {
      write(2, buffer, offset, buffer.length - offset, null, completeWrite);
      return;
    }
    // Start the descriptor write in the same turn as the queue check.
    let bytesWritten: number;
    try {
      bytesWritten = writeSync(2, buffer, offset, buffer.length - offset, null);
    } catch (error) {
      completeWrite(error as NodeJS.ErrnoException, 0);
      return;
    }
    completeWrite(null, bytesWritten);
  };
  writeRemaining();
}

let inheritedStderrDelivery = Promise.resolve();

function writeInheritedStderr(text: string): void {
  // Keep another capped run from writing into a notice that is still being retried.
  inheritedStderrDelivery = inheritedStderrDelivery
    .then(() => new Promise<void>((done) => writeStderrRecord(text, done)))
    .catch(() => undefined);
}

function writePageLimitWarning(maxPages: number, json: boolean, stderr?: (text: string) => void | PromiseLike<void>): void {
  try {
    const message = `Reached --max-pages (${maxPages}) with more pages available.`;
    const line = json
      ? serializeJson({ level: "warn", message, details: { maxPages } })
      : `Warning: ${message}`;
    const text = `${line}\n`;
    if (stderr !== undefined) {
      // Custom writers own their stream events and can report a delivery failure by rejecting.
      void Promise.resolve(stderr(text)).catch(() => undefined);
    } else {
      // Use the inherited descriptor even in Workers so only this callback receives the write error.
      writeInheritedStderr(text);
    }
  } catch {
    // Formatting and synchronous delivery failures are advisory too.
  }
}

/** The output-mode globals of one run. */
interface Globals {
  json: boolean;
  quiet: boolean;
  verbose: boolean;
  noColor: boolean;
  yes: boolean;
}

/** The output-mode globals typed on a run's command line, with the value typed (`--json` or `--no-json`); unset when not typed. */
type TypedGlobals = { [K in keyof Globals]?: boolean };

/** What one run of a generated command gave, read when its action runs. */
interface Invocation {
  /** The path parameters' operands, in order. */
  operands: readonly unknown[];
  /** How many operands the run gave, so the action can refuse those beyond the path parameters. */
  operandCount: number;
  /** The command's own query and `--data` values (own fields only, on an object without a prototype). */
  flags: Record<string, unknown>;
  /** The globals set for the run, from any source. */
  set: Globals;
  /** The globals typed on the run's command line, true or false, which outrank the `runnerOptions` overlay. */
  given: TypedGlobals;
}

/**
 * Reads a run's values: its path operands, its own query and `--data` values, and the output-mode globals with their
 * sources, which commander keeps in fields of the commands themselves.
 */
function captureInvocation(
  command: OpenApiProgram,
  plan: OperationPlan,
  operands: readonly unknown[],
  values: Record<string, unknown>
): Invocation {
  const flags: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  // Only the command's own values: an inherited member such as `constructor` is no flag.
  for (const { attribute } of generatedOptions(plan)) {
    if (Object.hasOwn(values, attribute)) {
      flags[attribute] = values[attribute];
    }
  }
  return {
    operands: operands.slice(0, plan.path.length),
    operandCount: command.args?.length ?? 0,
    flags,
    ...parsedGlobals(command),
  };
}

/** The output-mode globals commander has parsed for `command` and the commands above it, with whether each was typed. */
export function parsedGlobals(command: Pick<OpenApiProgram, "optsWithGlobals">): Pick<Invocation, "set" | "given"> {
  const globals = command.optsWithGlobals();
  const set: Globals = {
    json: globals.json === true,
    quiet: globals.quiet === true,
    verbose: globals.verbose === true,
    noColor: globals.color === false,
    yes: globals.yes === true,
  };
  // commander's value source (10 and later), read structurally (D6). Only a flag typed on this command line, `--x` or
  // `--no-x`, outranks the overlay; a value from a default, the environment or another source ranks below it. Without
  // sources, every set value counts as typed.
  const sourceOf = (command as { getOptionValueSourceWithGlobals?: unknown }).getOptionValueSourceWithGlobals;
  const typed = (key: string, value: boolean): boolean | undefined =>
    (typeof sourceOf === "function" ? (sourceOf as (key: string) => unknown).call(command, key) === "cli" : value)
      ? value
      : undefined;
  return {
    set,
    given: {
      json: typed("json", set.json),
      quiet: typed("quiet", set.quiet),
      verbose: typed("verbose", set.verbose),
      noColor: typed("color", set.noColor),
      yes: typed("yes", set.yes),
    },
  };
}

/** The runner options of a run: those its globals give, the host's overlay on them, then the globals typed for it. */
export function runnerOptionsFor(
  { set, given }: Pick<Invocation, "set" | "given">,
  overlay: RunnerOptions | undefined
): RunnerOptions {
  const resolved = resolveRunnerOptions({
    json: set.json,
    quiet: set.quiet,
    verbose: set.verbose,
    // A typed --color forces colour on, as a typed --no-color forces it off; otherwise the terminal rules decide.
    color: given.noColor === undefined ? (set.noColor ? false : "auto") : !given.noColor,
    yes: set.yes,
  });
  const runnerOptions: RunnerOptions = { ...resolved, ...overlay };
  // The overlay is fixed when the commands are generated; a flag typed for this run, true or false, wins over it.
  if (given.json !== undefined) {
    runnerOptions.mode = resolved.mode;
  }
  if (given.quiet !== undefined) {
    runnerOptions.quiet = resolved.quiet;
  }
  if (given.verbose !== undefined) {
    runnerOptions.verbose = resolved.verbose;
  }
  if (given.noColor !== undefined) {
    runnerOptions.color = resolved.color;
    runnerOptions.stderrColor = resolved.stderrColor;
  }
  if (given.yes !== undefined) {
    runnerOptions.nonInteractive = resolved.nonInteractive;
  }
  if (runnerOptions.mode === "json") {
    // CLI-22: a JSON-mode run prints one result document, success and problem alike.
    runnerOptions.jsonStyle = "document";
  }
  return runnerOptions;
}

async function runOperation(
  plan: OperationPlan,
  invocation: Invocation,
  options: CommandsFromOpenApiOptions,
  refused?: OpenApiCommandError
): Promise<void> {
  const runnerOptions = runnerOptionsFor(invocation, options.runnerOptions);
  const json = runnerOptions.mode === "json";
  const { updateCheck } = runnerOptions;
  const quiet = runnerOptions.quiet === true;
  const stderr = runnerOptions.stderr ?? ((text: string) => process.stderr.write(text));
  // As the runner does at its start: a run that will not read the notice says so before the call, so it claims none.
  if (json || quiet) {
    discardUpdateCheck(updateCheck);
  }
  const usage = refused ?? usageError(plan, invocation);
  const outcome: Outcome =
    usage === undefined
      ? await callOperation(plan, invocation.operands, invocation.flags, options, runnerOptions.cwd ?? process.cwd())
      : { kind: "error", error: usage };

  if (outcome.kind === "problem") {
    const { problem } = outcome;
    if (json) {
      (runnerOptions.stdout ?? ((text: string) => process.stdout.write(text)))(problemDocument(problem));
    } else {
      stderr(problemText(problem));
      if (!quiet) {
        await writeUpdateNotice(updateCheck, stderr);
      }
    }
    writeExitCode(problem.exitCode);
    return;
  }

  // The check was discarded above or is left to the runner, which writes the notice after a text-mode run.
  const exitCode = await runAction(
    (_input: undefined) => {
      if (outcome.kind === "error") {
        throw outcome.error;
      }
      if (!json) {
        writeTextResult(outcome.data, runnerOptions.stdout);
      }
      return { data: outcome.data ?? null };
    },
    undefined,
    json || quiet ? { ...runnerOptions, updateCheck: undefined } : runnerOptions
  );
  // The runner's text mode exits 1 on any throw; the error's own exit code (2 for bad --data) applies, as in JSON mode.
  writeExitCode(outcome.kind === "error" && !json ? classifyRunnerError(outcome.error).exitCode : exitCode);
  if (exitCode === 0 && !quiet && outcome.kind === "data" && outcome.truncatedAt !== undefined) {
    writePageLimitWarning(outcome.truncatedAt, json, runnerOptions.stderr);
  }
}

/** Order of exit-code writes so a failed conflict report can only replace its own write. */
let exitWrites = 0;

/** Writes `process.exitCode` and returns the number of that write. */
function writeExitCode(exitCode: typeof process.exitCode): number {
  process.exitCode = exitCode;
  exitWrites += 1;
  return exitWrites;
}

function addCommand(group: OpenApiProgram, plan: OperationPlan, options: CommandsFromOpenApiOptions): void {
  const command = group.command(plan.verb);
  command.description(plan.description);
  // commander copies a host's allowExcessArguments(false) to subcommands and would exit 1 before the action runs.
  command.allowExcessArguments?.(true);
  for (const parameter of plan.path) {
    command.argument(`<${parameter.name}>`, parameter.description ?? "");
  }
  for (const parameter of plan.query) {
    const description = [parameter.description, parameter.required ? "(required)" : undefined].filter(Boolean).join(" ");
    const value = plan.paging && parameter.flag === "cursor" ? "value" : parameter.type;
    const option = command.createOption(`--${parameter.flag} <${value}>`, description);
    if (parameter.choices !== undefined) {
      option.choices(parameter.choices);
    }
    // After choices(), whose own parser this replaces: parseQueryValue checks the choices itself.
    option.argParser((text) => parseQueryValue(parameter, text));
    if (parameter.default !== undefined) {
      option.default(parameter.default);
    }
    // A required flag is checked by the action (usageError), not commander, so it is a named usage error.
    command.addOption(option);
  }
  if (plan.body !== undefined) {
    const source = plan.body.required ? "required; read from stdin when not given" : "optional";
    const description = `${plan.body.description ?? "JSON request body"}: <json>, @file or - for stdin (${source})`;
    // An optional value, so a bare --data is the action's CLIFN_OPENAPI_MISSING_DATA rather than commander's exit 1.
    command.addOption(command.createOption("--data [json]", description));
  }
  if (plan.paging) {
    for (const { syntax, description } of pagingControls) {
      command.addOption(command.createOption(syntax, description));
    }
  }
  command.action((...args: unknown[]) =>
    // commander passes the declared arguments, then the command's own option values, then the command. No other parse
    // of the program runs until this one settles (cover), so they are this run's.
    runOperation(
      plan,
      captureInvocation(command, plan, args.slice(0, plan.path.length), (args.at(-2) ?? {}) as Record<string, unknown>),
      options
    )
  );
  leafPlans.set(command, plan);
  generatedBy.set(options, [...(generatedBy.get(options) ?? []), command]);
  cover(command, [options]);
}

/**
 * Restores every generated option of `command` to its declared default (unset when it has none), with its value source.
 * commander (12 to 14) keeps a command's option values from one parse to the next and applies defaults only when the
 * option is added, so without this a run would reuse the flags and `--data` of an earlier one.
 */
function resetOptions(command: OpenApiProgram, plan: OperationPlan): void {
  const set = (command as { setOptionValueWithSource?: unknown }).setOptionValueWithSource;
  if (typeof set !== "function") {
    return;
  }
  const write = set as (key: string, value: unknown, source: string | undefined) => unknown;
  for (const parameter of plan.query) {
    write.call(command, parameter.attribute, parameter.default, parameter.default === undefined ? undefined : "default");
  }
  for (const { attribute } of generatedOptions(plan).slice(plan.query.length)) {
    write.call(command, attribute, undefined, undefined);
  }
}

/** The parse entry points of a command, read structurally (D6). */
type ParseEntry = (this: unknown, argv?: unknown, parseOptions?: unknown) => unknown;

/** commander's option fields the refusal reads to pick its output mode, structurally (D6). */
interface GlobalOption {
  long?: unknown;
  short?: unknown;
  negate?: unknown;
  envVar?: unknown;
  defaultValue?: unknown;
  attributeName?: unknown;
  required?: boolean;
  optional?: boolean;
  variadic?: boolean;
}

/** An invocation can start before the generated mount that will claim its root is attached. */
interface ParseState {
  root: object;
  entry: object;
  pending?: unknown;
  words?: readonly string[];
  sharedEntry?: boolean;
}

const currentParse = new AsyncLocalStorage<ParseState>();
const admittedParses = new WeakMap<object, ParseState>();
const observedParses = new WeakMap<object, Set<ParseState>>();
const observerMethods = new WeakSet<object>();

/** The commands whose parse entries, dispatch and `parent` the boundary has taken over. */
const covered = new WeakSet<object>();
/** For each covered command, the `commandsFromOpenApi` calls mounted on it or below it, in the order they ran. */
const mountsBelow = new WeakMap<object, CommandsFromOpenApiOptions[]>();
/** Each generated command's plan, whose options an admitted parse resets. */
const leafPlans = new WeakMap<object, OperationPlan>();
/** The generated commands of each `commandsFromOpenApi` call. */
const generatedBy = new WeakMap<CommandsFromOpenApiOptions, object[]>();

function busyError(): OpenApiCommandError {
  return new OpenApiCommandError("CLIFN_OPENAPI_BUSY", "This program is already running a command; run one command at a time.");
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | null)?.then === "function";
}

/** The commands from `program` up to its current root, the root last. */
function lineage(program: OpenApiProgramAncestor): OpenApiProgramAncestor[] {
  const chain: OpenApiProgramAncestor[] = [];
  for (let command: OpenApiProgramAncestor | null | undefined = program; command && !chain.includes(command); command = command.parent) {
    chain.push(command);
  }
  return chain;
}

/** The command that is the root of `command` now. */
function rootOf(command: unknown): object {
  return lineage(command as OpenApiProgramAncestor).at(-1) as object;
}

/** The generated commands of every call mounted under `root` that are under `root` now. */
function leavesUnder(root: object): object[] {
  const leaves = new Set<object>();
  for (const mount of mountsBelow.get(root) ?? []) {
    for (const leaf of generatedBy.get(mount) ?? []) {
      if (rootOf(leaf) === root) {
        leaves.add(leaf);
      }
    }
  }
  return [...leaves];
}

/** Restores every one of `leaves` to its defaults (see resetOptions). */
function resetLeaves(leaves: readonly object[]): void {
  for (const leaf of leaves) {
    resetOptions(leaf as OpenApiProgram, leafPlans.get(leaf) as OperationPlan);
  }
}

/**
 * `CLIFN_OPENAPI_NAME_CONFLICT` for a generated command whose query flag or `--data` a command that parses on this route
 * claims now, checked as a parse reaches `command` (its entry, or commander's dispatch to it), before `command` parses:
 * the check `commandsFromOpenApi` makes at generation, repeated for a command nested under a root, or an option added
 * above the mount, after generation. commander would hand that flag to the claiming command. `command` and every
 * command above it parse on this route, so a generated command at or below `command` whose flag one of them claims is
 * refused; one claimed only by a command below `command` is checked when the parse reaches that command, and a line
 * whose route never reaches the claimer is left alone. `command` itself, when generated, is checked against the
 * commands above it.
 */
function shadowedAt(command: object): { leaf: object; error: OpenApiCommandError } | undefined {
  const self = command as OpenApiProgramAncestor;
  const conflict = (leaf: object, claimed: ReadonlySet<string>): { leaf: object; error: OpenApiCommandError } | undefined => {
    const plan = leafPlans.get(leaf) as OperationPlan;
    const flags = generatedOptions(plan).map(({ flag }) => flag);
    const taken = flags.find((flag) => claimed.has(flag));
    if (taken === undefined) {
      return undefined;
    }
    return {
      leaf,
      error: new OpenApiCommandError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `${plan.operationId}: --${taken} is an option of a command the generated commands are nested under; nothing ran.`
      ),
    };
  };
  if (leafPlans.has(command)) {
    const own = conflict(command, self.parent ? ancestorFlags(self.parent) : new Set());
    if (own !== undefined) {
      return own;
    }
  }
  const claimed = ancestorFlags(self);
  for (const leaf of leavesUnder(rootOf(command))) {
    if (leaf !== command && lineage(leaf as OpenApiProgramAncestor).includes(self)) {
      const found = conflict(leaf, claimed);
      if (found !== undefined) {
        return found;
      }
    }
  }
  return undefined;
}

/** The command metadata used to choose a writer without invoking Commander's parser. */
interface RefusalCommand extends OpenApiProgramAncestor {
  readonly commands?: readonly RefusalCommand[];
  readonly _defaultCommandName?: string;
  readonly _combineFlagAndOptionalValue?: boolean;
  readonly _enablePositionalOptions?: boolean;
  readonly _passThroughOptions?: boolean;
  readonly optionsGroup?: unknown;
  name?(): string;
  aliases?(): readonly string[];
}

function refusalWords(argv: unknown, parseOptions: unknown): string[] {
  let from = (parseOptions as { from?: string } | undefined)?.from;
  if (argv === undefined && from === undefined) {
    if (process.versions.electron !== undefined) {
      from = "electron";
    }
    if (process.execArgv.some((arg) => ["-e", "--eval", "-p", "--print"].includes(arg))) {
      from = "eval";
    }
  }
  const words: unknown[] = Array.isArray(argv) ? argv : process.argv;
  const packagedElectron = from === "electron" && !(process as NodeJS.Process & { defaultApp?: boolean }).defaultApp;
  const offset = from === "user" ? 0 : from === "eval" || packagedElectron ? 1 : 2;
  return words.slice(offset).filter((word): word is string => typeof word === "string");
}

function refusalChild(owner: RefusalCommand, name: string | undefined): RefusalCommand | undefined {
  return name === undefined
    ? undefined
    : owner.commands?.find((child) => child.name?.() === name || child.aliases?.().includes(name));
}

function refusalOptions(command: RefusalCommand): readonly GlobalOption[] {
  return command.options ?? [];
}

/** Read option tokens without emitting events that assign values or call host parsers. */
function scanRefusalOptions(command: RefusalCommand, words: readonly string[], joinNegativePageLimits = false) {
  const options = refusalOptions(command);
  const typed: GlobalOption[] = [];
  const operands: string[] = [];
  const unknown: string[] = [];
  const tokens = [...words];
  let rewritten: (string | undefined)[] | undefined;
  let dest = operands;
  const isOption = (word: string | undefined): boolean => word !== undefined && word.length > 1 && word.startsWith("-");
  // Commander 14 introduces optionsGroup and accepts negative number values unless an ancestor owns a numeric flag.
  const numericValues = typeof command.optionsGroup === "function" && lineage(command).every(
    (member) => !refusalOptions(member).some(({ short }) => typeof short === "string" && /^-\d$/.test(short))
  );
  const isNegative = (word: string): boolean => numericValues && /^-(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/.test(word);
  const isValue = (word: string | undefined): boolean => word !== undefined && (!isOption(word) || isNegative(word));
  const findOption = (spelling: string) => options.find(({ short, long }) => short === spelling || long === spelling);
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (arg === "--") {
      dest.push(...tokens.slice(dest === unknown ? i : i + 1));
      break;
    }
    if (isOption(arg)) {
      let option = findOption(arg);
      let attachedValue = false;
      if (option === undefined && arg.startsWith("--") && arg.includes("=")) {
        const long = findOption(arg.slice(0, arg.indexOf("=")));
        if (long?.required || long?.optional) {
          option = long;
          attachedValue = true;
        }
      }
      if (option === undefined && arg[1] !== "-" && arg.length > 2) {
        option = findOption(arg.slice(0, 2));
        if (option !== undefined) {
          if (option.required || (option.optional && command._combineFlagAndOptionalValue !== false)) {
            attachedValue = true;
          } else {
            typed.push(option);
            tokens[i] = `-${arg.slice(2)}`;
            i -= 1;
            continue;
          }
        }
      }
      if (option !== undefined) {
        typed.push(option);
        const next = tokens[i + 1];
        // Commander 12 and 13 treat a negative count as an option. Join it so the action can report a usage error.
        if (
          joinNegativePageLimits && arg === "--max-pages" && next !== undefined && /^-(?:\d|\.\d)/.test(next) &&
          findOption(next) === undefined && findOption(next.slice(0, 2)) === undefined
        ) {
          rewritten ??= [...words];
          rewritten[i] = `${arg}=${next}`;
          rewritten[i + 1] = undefined;
          i += 1;
        } else if (!attachedValue && (option.required || (option.optional && isValue(next)))) {
          i += 1;
        }
        // An attached value does not activate Commander's variadic collection of following tokens.
        if (option.variadic && !attachedValue) {
          while (isValue(tokens[i + 1])) {
            i += 1;
          }
        }
        continue;
      }
      // Commander forwards an unknown option and subsequent operands to the selected subcommand.
      if (command.commands?.length || !isNegative(arg)) {
        dest = unknown;
      }
    }
    if ((command._enablePositionalOptions || command._passThroughOptions) && operands.length === 0 && unknown.length === 0) {
      if (refusalChild(command, arg)) {
        operands.push(arg);
        unknown.push(...tokens.slice(i + 1));
        break;
      }
      if (command._defaultCommandName) {
        unknown.push(...tokens.slice(i));
        break;
      }
    }
    if (command._passThroughOptions) {
      dest.push(...tokens.slice(i));
      break;
    }
    dest.push(arg);
  }
  return { operands, unknown, typed, words: rewritten?.filter((word) => word !== undefined) ?? words };
}

/** Follow the command's operands and forwarded options to find the refused invocation's mount. */
function refusalRoute(entered: RefusalCommand, words: readonly string[]): {
  command: RefusalCommand;
  flags: readonly GlobalOption[];
} {
  let command = entered;
  let options = [...words];
  let operands: string[] = [];
  const flags: GlobalOption[] = [];
  const seen = new Set<RefusalCommand>();
  for (;;) {
    seen.add(command);
    const scanned = scanRefusalOptions(command, options);
    flags.push(...scanned.typed);
    operands.push(...scanned.operands);
    options = scanned.unknown;
    const explicit = refusalChild(command, operands[0]);
    const child = explicit ?? refusalChild(command, command._defaultCommandName);
    if (child === undefined || seen.has(child)) {
      break;
    }
    if (explicit !== undefined) {
      operands = operands.slice(1);
    }
    command = child;
  }
  // A refusal entered directly through a child still accepts the output switches declared above it.
  for (const ancestor of lineage(entered).slice(1).reverse()) {
    const scanned = scanRefusalOptions(ancestor as RefusalCommand, options);
    flags.push(...scanned.typed);
    options = scanned.unknown;
  }
  return { command, flags };
}

/**
 * The output options of a refused line come from its route. Read explicit flags, environment values and defaults from
 * option definitions, without consulting the admitted invocation's mutable option values.
 */
function refusedGlobals(
  holders: readonly OpenApiProgramAncestor[],
  flags: readonly GlobalOption[]
): { set: Globals; given: TypedGlobals } {
  const newestFirst = [...flags].reverse();
  const read = (attribute: string): { value: boolean; typed: boolean } => {
    // optsWithGlobals gives the first ancestor that has a value precedence over descendants with the same attribute.
    for (const holder of holders) {
      const options = ((holder.options ?? []) as readonly GlobalOption[]).filter((option) =>
        (typeof option.attributeName === "function" ? (option.attributeName as () => unknown).call(option) : undefined) ===
        attribute
      );
      const typed = newestFirst.find((flag) => options.includes(flag));
      if (typed !== undefined) {
        return { value: typed.negate !== true, typed: true };
      }
      const environment = [...options].reverse().find(
        ({ envVar }) => typeof envVar === "string" && process.env[envVar] !== undefined
      );
      if (environment !== undefined) {
        return { value: environment.negate !== true, typed: false };
      }
      const registered = new Set<unknown>();
      let fallback: unknown;
      for (const option of options) {
        if (option.negate === true && typeof option.long === "string") {
          if (!registered.has(option.long.replace(/^--no-/, "--"))) {
            fallback = option.defaultValue === undefined ? true : option.defaultValue;
          }
        } else if (option.defaultValue !== undefined) {
          fallback = option.defaultValue;
        }
        registered.add(option.long);
        registered.add(option.short);
      }
      if (fallback !== undefined) {
        return { value: fallback === true, typed: false };
      }
    }
    return { value: attribute === "color", typed: false };
  };
  const json = read("json");
  const quiet = read("quiet");
  const verbose = read("verbose");
  const color = read("color");
  const yes = read("yes");
  const typed = (global: { value: boolean; typed: boolean }, value = global.value): boolean | undefined =>
    global.typed ? value : undefined;
  return {
    set: { json: json.value, quiet: quiet.value, verbose: verbose.value, noColor: !color.value, yes: yes.value },
    given: {
      json: typed(json),
      quiet: typed(quiet),
      verbose: typed(verbose),
      noColor: typed(color, !color.value),
      yes: typed(yes),
    },
  };
}

/** Read only the output settings of a mount whose invocation will not run. */
function busyOutputOptions(overlay: RunnerOptions | undefined): RunnerOptions | undefined {
  if (overlay === undefined) {
    return undefined;
  }
  const outputKeys = ["quiet", "verbose", "mode", "color", "stderrColor", "stdout", "stderr", "onDiagnostics"] as const;
  return Object.fromEntries(
    outputKeys
      .filter((key) => Object.prototype.propertyIsEnumerable.call(overlay, key))
      .map((key) => [key, overlay[key]])
  );
}

/** Print a refused command line without taking over the running command's update check. */
async function reportRefusal(
  root: object, entered: unknown, argv: unknown, parseOptions: unknown, error: OpenApiCommandError
): Promise<number> {
  const route = refusalRoute(entered as RefusalCommand, refusalWords(argv, parseOptions));
  const belongsToRoot = (mount: CommandsFromOpenApiOptions): boolean => rootOf(mount.program) === root;
  const overlay = lineage(route.command)
    .map((member) => mountsBelow.get(member)?.find(belongsToRoot))
    .find((mount) => mount !== undefined)?.runnerOptions;
  const busy = error.code === "CLIFN_OPENAPI_BUSY";
  const runnerOptions = runnerOptionsFor(
    refusedGlobals(lineage(route.command).reverse(), route.flags),
    busy ? busyOutputOptions(overlay) : overlay
  );
  runnerOptions.updateCheck = undefined;
  const onDiagnostics = runnerOptions.onDiagnostics;
  if (busy && onDiagnostics !== undefined) {
    runnerOptions.onDiagnostics = (diagnostics) => {
      try {
        const pending: unknown = onDiagnostics.call(runnerOptions, diagnostics);
        if (isThenable(pending)) {
          void Promise.resolve(pending).catch(() => undefined);
        }
      } catch {
        // The attempted invocation still reports its busy message through the mount.
      }
    };
  }
  const exitCode = await runAction(
    () => {
      throw error;
    },
    undefined,
    runnerOptions
  );
  return runnerOptions.mode === "json" ? exitCode : error.exitCode;
}

/** Keep an invocation alive until the native parse and its descendant dispatches finish. */
function invokeParse(state: ParseState, isAsync: boolean, invoke: () => unknown): unknown {
  const observed = observedParses.get(state.root) ?? new Set<ParseState>();
  const entryLineage = lineage(state.entry);
  for (const other of observed) {
    if (entryLineage.includes(other.entry) || lineage(other.entry).includes(state.entry)) {
      other.sharedEntry = true;
      state.sharedEntry = true;
    }
  }
  observed.add(state);
  observedParses.set(state.root, observed);
  const finish = (): void => {
    if (admittedParses.get(state.root) === state) {
      admittedParses.delete(state.root);
    }
    observed.delete(state);
    if (observed.size === 0) {
      observedParses.delete(state.root);
    }
  };
  let result: unknown;
  try {
    result = currentParse.run(state, invoke);
  } catch (error) {
    finish();
    throw error;
  }
  const pending = isAsync ? result : state.pending;
  if (!isThenable(pending)) {
    finish();
    return result;
  }
  const settled = Promise.resolve(pending).finally(finish);
  // The synchronous Commander entry discards the dispatch promise, including any rejection.
  return isAsync ? settled : result;
}

function baseMethod(program: object, key: string): { owner: object; original: PropertyDescriptor } | undefined {
  let base: { owner: object; original: PropertyDescriptor } | undefined;
  for (let proto = Object.getPrototypeOf(program); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    const member = Object.getOwnPropertyDescriptor(proto, key);
    if (typeof member?.value === "function") {
      base = { owner: proto, original: member };
    }
  }
  return base;
}

/** Observe native entries before a host has a generated mount and can be guarded per instance. */
function observeParses(program: OpenApiProgram): void {
  for (const key of ["parse", "parseAsync", "_parseCommand", "addCommand"] as const) {
    const base = baseMethod(program, key);
    if (base === undefined) {
      continue;
    }
    const { owner, original } = base;
    if (!original.configurable) {
      continue;
    }
    const method = original.value as ParseEntry;
    if (observerMethods.has(method)) {
      continue;
    }
    const wrapper = function (this: object, ...args: [unknown?, unknown?]): unknown {
      if (key === "addCommand") {
        const child = args[0] as OpenApiProgramAncestor | undefined;
        if (child && covered.has(child)) {
          const error = attachmentError(child, this as OpenApiProgramAncestor, child.parent);
          if (error !== undefined) {
            throw error;
          }
        }
        return method.apply(this, args);
      }
      const active = currentParse.getStore();
      if (key === "_parseCommand") {
        if (active?.entry === this && active.words === undefined && Array.isArray(args[1])) {
          // Commander already interpreted argv and the parse options for this entry.
          active.words = args[1].filter((word): word is string => typeof word === "string");
        }
        const result = method.apply(this, args);
        if (active?.entry === this) {
          active.pending = result;
        }
        return result;
      }
      // A per-instance guard may have admitted the entry before calling Commander's implementation.
      if (active?.entry === this && admittedParses.get(active.root) === active) {
        return method.apply(this, args);
      }
      const root = rootOf(this);
      const state: ParseState = { root, entry: this };
      return invokeParse(state, key === "parseAsync", () => method.apply(this, args));
    };
    Object.defineProperty(owner, key, { ...original, value: wrapper });
    observerMethods.add(wrapper);
  }
}

function busyRefusal(root: object, entered: object, argv: unknown, parseOptions: unknown) {
  const error = busyError();
  // A failing writer or diagnostics callback must not mask the per-invocation busy error.
  const output = reportRefusal(root, entered, argv, parseOptions, error).catch(() => undefined);
  return { error, output };
}

/** Wraps `parse` or `parseAsync` of `command` so a call passes the boundary of the root the command has. */
function guardEntry(command: Record<string, unknown>, key: "parse" | "parseAsync"): void {
  const entry = command[key];
  if (typeof entry !== "function") {
    return;
  }
  const isAsync = key === "parseAsync";
  Object.defineProperty(command, key, {
    configurable: true,
    writable: true,
    value: function guardedParse(this: object, argv?: unknown, parseOptions?: unknown): unknown {
      const root = rootOf(this);
      if (admittedParses.has(root)) {
        const { error, output } = busyRefusal(root, this, argv, parseOptions);
        if (isAsync) {
          return output.then(() => {
            throw error;
          });
        }
        throw error;
      }
      const conflict = shadowedAt(this as object)?.error;
      if (conflict !== undefined) {
        const provisional = conflict.exitCode;
        const write = writeExitCode(provisional);
        const output = reportRefusal(root, this, argv, parseOptions, conflict).then((code) => {
          if (code !== provisional && exitWrites === write && process.exitCode === provisional) {
            writeExitCode(code);
          }
          return this;
        });
        return isAsync ? output : this;
      }
      const state: ParseState = { root, entry: this };
      admittedParses.set(root, state);
      return invokeParse(state, isAsync, () => {
        // Reset before Commander parses or runs a hook, since every hook sees the generated command's values.
        resetLeaves(leavesUnder(root));
        return (entry as ParseEntry).call(this, argv, parseOptions);
      });
    },
  });
}

/**
 * Wraps the dispatch (commander's `_parseCommand`) of `command`. Before a covered command parses anything, the generated
 * commands at or below it are checked again (shadowedAt): a query flag or `--data` that this command or one above it
 * claims now (given the option by a hook of this parse, after the entry check) means this command is not parsed, so no
 * `argParser`, option listener, hook, action or `call` of it or below runs, and the run fails with
 * `CLIFN_OPENAPI_NAME_CONFLICT` in the output mode the commands above it already parsed. The entry of the admitted parse
 * also records what its dispatch returned, which `parse()` drops.
 */
function trackDispatch(command: Record<string, unknown>): void {
  const parseCommand = command._parseCommand;
  if (typeof parseCommand !== "function") {
    return;
  }
  Object.defineProperty(command, "_parseCommand", {
    configurable: true,
    writable: true,
    value: function trackedParseCommand(this: object, ...rest: unknown[]): unknown {
      const root = rootOf(this);
      const admitted = admittedParses.get(root);
      const observed = currentParse.getStore();
      if (admitted !== undefined && admitted !== observed) {
        // This entry started on an uncovered tree, before another invocation attached the mount.
        throw busyRefusal(root, observed?.entry ?? this, observed?.words ?? rest.flat(), { from: "user" }).error;
      }
      const dispatch = (): unknown => {
        const shadowed = shadowedAt(this);
        if (shadowed === undefined) {
          const forwarded = rest[1];
          if (leafPlans.get(this)?.paging && Array.isArray(forwarded) && forwarded.includes("--max-pages")) {
            rest[1] = scanRefusalOptions(this as RefusalCommand, forwarded, true).words;
          }
          return (parseCommand as (...rest: unknown[]) => unknown).apply(this, rest);
        }
        // Use the output options already parsed by the commands above the conflict.
        const leaf = shadowed.leaf as OpenApiProgram;
        const plan = leafPlans.get(leaf) as OperationPlan;
        const parent = (this as OpenApiProgramAncestor).parent as OpenApiProgram | null | undefined;
        const invocation = {
          ...captureInvocation(leaf, plan, [], {}),
          ...parsedGlobals(parent ?? (this as OpenApiProgram)),
        };
        return runOperation(plan, invocation, (mountsBelow.get(leaf) ?? [])[0] as CommandsFromOpenApiOptions, shadowed.error);
      };
      if (admitted !== undefined) {
        const result = dispatch();
        if (admitted.entry === this) {
          admitted.pending = result;
        }
        return result;
      }

      // Fallback when the original entry started before observation was installed.
      const state: ParseState = { root, entry: this };
      admittedParses.set(root, state);
      return invokeParse(state, true, () => {
        resetLeaves(leavesUnder(root));
        return dispatch();
      });
    },
  });
}

/** The keys of a command the boundary redefines. */
const GUARDED_KEYS = ["parent", "parse", "parseAsync", "_parseCommand"] as const;

/** Whether the boundary can take over `command`: covered already, or extensible with redefinable data members. */
function coverable(command: object): boolean {
  if (covered.has(command)) {
    return true;
  }
  if (!Object.isExtensible(command)) {
    return false;
  }
  return GUARDED_KEYS.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(command, key);
    return descriptor === undefined || (descriptor.configurable === true && (key !== "parent" || "value" in descriptor));
  });
}

function sealedError(): OpenApiCommandError {
  return new OpenApiCommandError(
    "CLIFN_OPENAPI_SEALED_COMMAND",
    "A command the generated commands would be under is frozen, sealed or has a fixed parent, so their runs cannot be kept apart."
  );
}

function observedFor(target: OpenApiProgramAncestor): ParseState[] {
  const ancestors = lineage(target);
  const root = ancestors.at(-1) as object;
  return [...(observedParses.get(root) ?? [])].filter(({ entry }) => ancestors.includes(entry));
}

function attachmentError(command: object, target: OpenApiProgramAncestor | undefined, previous: unknown): OpenApiCommandError | undefined {
  if (target === previous) {
    return;
  }
  if (previous != null || target === undefined) {
    return new OpenApiCommandError(
      "CLIFN_OPENAPI_REPARENT",
      "A command that holds generated commands already has a parent; nest it under one command only, once."
    );
  }
  if (admittedParses.has(command) || observedFor(target).some(({ sharedEntry }) => sharedEntry)) {
    return busyError();
  }
  if (!lineage(target).every(coverable)) {
    return sealedError();
  }
  const root = rootOf(target);
  const base = baseMethod(root, "parseAsync");
  if (!covered.has(root) && base !== undefined && !observerMethods.has(base.original.value)) {
    return new OpenApiCommandError("CLIFN_OPENAPI_SEALED_COMMAND", "Generate the mount with the receiving program's Commander installation before nesting it.");
  }
}

/**
 * Takes over `parent` of `command` (commander sets it in `addCommand` and `command`, after listing the command under
 * the new parent). A command with no parent may be given one; the same parent again changes nothing. Any other change
 * throws `CLIFN_OPENAPI_REPARENT`; giving a parent to a command whose parse is in flight throws `CLIFN_OPENAPI_BUSY`; and
 * a parent above which a command cannot be covered throws `CLIFN_OPENAPI_SEALED_COMMAND`. A refused change first takes
 * the command off the new parent's list, so the host's tree is as it was. An allowed one covers the new parent and every
 * command above it and restores the generated commands it brings to their defaults.
 */
function watchParent(command: Record<string, unknown>): void {
  const descriptor = Object.getOwnPropertyDescriptor(command, "parent");
  let parent: unknown = command.parent;
  Object.defineProperty(command, "parent", {
    configurable: true,
    enumerable: descriptor?.enumerable ?? true,
    get: () => parent,
    set: (value: unknown) => {
      const none = (candidate: unknown): boolean => candidate === null || candidate === undefined;
      if (value === parent || (none(value) && none(parent))) {
        return;
      }
      const target = typeof value === "object" && value !== null ? (value as OpenApiProgramAncestor) : undefined;
      const error = attachmentError(command, target, parent);
      if (error !== undefined) {
        // commander listed the command under the new parent before setting it (12 to 14): undo that, structurally (D6).
        const listed = (target as { commands?: unknown } | undefined)?.commands;
        if (Array.isArray(listed) && listed.lastIndexOf(command) !== -1) {
          listed.splice(listed.lastIndexOf(command), 1);
        }
        throw error;
      }
      // The command is a root with no parse in flight: what its generated commands hold is no run's.
      const leaves = leavesUnder(command);
      parent = value;
      cover(target as OpenApiProgramAncestor, mountsBelow.get(command) ?? []);
      resetLeaves(leaves);
    },
  });
}

/**
 * The parse boundary of the generated commands. commander (12 to 14) keeps every parse's option values and sources in
 * the commands themselves, and before it reaches a subcommand it prepares (13 and later: restores), parses and runs the
 * hooks of the command the parse entered and of every group between it and the subcommand. So the boundary is the
 * public `parse` and `parseAsync` of every command a parse can enter to reach a generated command, structurally (D6):
 * each generated command, its group, the mount and every command above it, including one it is nested under after
 * generation (`root.addCommand(program)`: `parent` is watched). Every entry under one root shares that root's state:
 *
 * - The tree above a generated command is fixed while it can run: a covered command keeps the one parent it is given
 *   (`CLIFN_OPENAPI_REPARENT` for a second `addCommand` under another command), and a command whose parse is in flight
 *   cannot be nested anywhere (`CLIFN_OPENAPI_BUSY`), whoever asks: a hook of that parse, the host or another program.
 *   Both are thrown by the `addCommand` that asked, which leaves the host's tree unchanged. So a parse's root, and the
 *   commands it can reach, never change until it settles. An idle tree may be nested under a busy root; its generated
 *   commands start from their defaults. A command above which the boundary cannot take over `parent` and the parse
 *   entries (frozen, sealed, fixed `parent`) is `CLIFN_OPENAPI_SEALED_COMMAND`, at generation or at that nesting.
 * - While a parse under the root is in flight, from its entry until it and everything it dispatched (hooks, the action)
 *   settle, another parse entered through any of those commands is refused before commander reads anything:
 *   `CLIFN_OPENAPI_BUSY`. That includes a host command of the program reached from the root, whose options and hooks
 *   share the root's. The refused line is never parsed: no option value or source changes, and no `argParser`, hook,
 *   action or `call` runs.
 * - An admitted parse first restores every generated command under the root to its defaults, before commander parses
 *   anything or runs a hook, so a run, and every hook it runs, sees only its own operands, query flags and `--data` (a
 *   failed earlier parse included), whatever command the parse entered.
 * - Each time a parse reaches a covered command (its entry, before admission, and each dispatch), it repeats the
 *   generation's conflict check on that route (see shadowedAt): a query flag or `--data` of a generated command at or
 *   below it that it or a command above it claims now (nested under a root, or given the option, after generation,
 *   including by a hook of this parse) means that command is not parsed, so no `argParser`, listener, hook, action or
 *   `call` of it or below it runs. At the entry the line is refused with `CLIFN_OPENAPI_NAME_CONFLICT`, exit 2, before
 *   commander reads anything; at a dispatch the run fails with the same error in the output mode the commands above it
 *   already parsed. A claimer below the command is checked when the parse reaches it, so a line whose route never
 *   reaches the claimer (a host command, `--help`, another mount or group) runs as usual.
 * - A sync `parse()` holds the root busy until what it dispatched settles.
 *
 * An observed invocation already underway when a host attaches the mount is admitted at attachment and keeps its
 * host options while the attaching hook is paused.
 */
function cover(command: OpenApiProgramAncestor, mounts: readonly CommandsFromOpenApiOptions[]): void {
  const root = rootOf(command);
  if (!admittedParses.has(root)) {
    const observer = currentParse.getStore();
    const active = observedFor(command);
    const admitted = observer !== undefined && active.includes(observer) ? observer : active[0];
    if (admitted !== undefined) {
      admittedParses.set(root, admitted);
    }
  }
  for (const member of lineage(command)) {
    const below = mountsBelow.get(member) ?? [];
    for (const mount of mounts) {
      if (!below.includes(mount)) {
        below.push(mount);
      }
    }
    mountsBelow.set(member, below);
    if (covered.has(member)) {
      continue;
    }
    if (!coverable(member)) {
      throw sealedError();
    }
    covered.add(member);
    const fields = member as Record<string, unknown>;
    guardEntry(fields, "parse");
    guardEntry(fields, "parseAsync");
    trackDispatch(fields);
    watchParent(fields);
  }
}

/**
 * Every long spelling, without dashes, of the options of `program` and every command above it, from both of commander's
 * slots (`short` holds the first of two long spellings); `--no-x` also claims `--x`.
 */
export function ancestorFlags(program: OpenApiProgramAncestor): Set<string> {
  const flags = new Set<string>();
  const visited = new Set<OpenApiProgramAncestor>();
  for (let command: OpenApiProgramAncestor | null | undefined = program; command && !visited.has(command); command = command.parent) {
    visited.add(command);
    for (const option of command.options ?? []) {
      for (const spelling of [option.short, option.long]) {
        if (typeof spelling !== "string" || !spelling.startsWith("--")) {
          continue;
        }
        const flag = spelling.slice(2);
        flags.add(flag);
        if (flag.startsWith("no-")) {
          flags.add(flag.slice(3));
        }
      }
    }
  }
  return flags;
}

export function optionOverwritesCommandMember(program: OpenApiProgram, attribute: string): boolean {
  return (program as { _storeOptionsAsProperties?: unknown })._storeOptionsAsProperties === true &&
    attribute in program;
}

/**
 * On a host that stores option values as properties of its commands (commander's `storeOptionsAsProperties()`, which
 * subcommands inherit), a query flag whose value would land on a member of the command (`name`, `args`, `parent`, ...)
 * would overwrite it, so it is `CLIFN_OPENAPI_NAME_CONFLICT`. Other hosts keep option values apart from the command.
 */
function rejectOptionPropertyConflicts(program: OpenApiProgram, plans: readonly OperationPlan[]): void {
  for (const operation of plans) {
    const attributes = generatedOptions(operation).map(({ attribute }) => attribute);
    const member = attributes.find((attribute) => optionOverwritesCommandMember(program, attribute));
    if (member !== undefined) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `the program stores option values as command properties, and ${member} is a member of the command`,
        operation.operationId
      );
    }
  }
}

/**
 * The host's active help spellings, read structurally from commander's own fields (12 to 14) so commander stays out of
 * the dependencies (D6): every long spelling, from both of commander's slots, of the help options of `program` and every
 * command above it (`helpOption`), and the name and aliases of the help command `program` passes to the groups it
 * creates, which pass it to their verbs (`helpCommand`). `--help` and `help` stay reserved whatever the host says.
 */
export function helpSpellings(program: OpenApiProgram, includeAncestors = true): { flags: Set<string>; names: Set<string> } {
  const flags = new Set<string>();
  const visited = new Set<OpenApiProgramAncestor>();
  for (let command: OpenApiProgramAncestor | null | undefined = program; command && !visited.has(command);
    command = includeAncestors ? command.parent : undefined) {
    visited.add(command);
    const option = (command as { _helpOption?: unknown })._helpOption;
    if (!isObject(option)) {
      continue;
    }
    // Both slots, as in ancestorFlags: commander keeps the first of two long spellings in `short`.
    for (const spelling of [option.short, option.long]) {
      if (typeof spelling === "string" && spelling.startsWith("--")) {
        flags.add(spelling.slice(2));
      }
    }
  }
  const names = new Set<string>(["help"]);
  const helpCommand = (program as { _helpCommand?: unknown })._helpCommand;
  if (isObject(helpCommand) && typeof helpCommand.name === "function") {
    const name: unknown = (helpCommand.name as () => unknown).call(helpCommand);
    const aliases: unknown = typeof helpCommand.aliases === "function" ? (helpCommand.aliases as () => unknown).call(helpCommand) : [];
    for (const spelling of [name, ...(Array.isArray(aliases) ? aliases : [])]) {
      if (typeof spelling === "string") {
        names.add(spelling);
      }
    }
  }
  return { flags, names };
}

/**
 * `naming` as given from JavaScript or an `any`-typed host, checked before anything is selected or added: `undefined`, or
 * a plain object whose every own string key, enumerable or not, for a selected operation or not, holds a usable verb name
 * (`COMMAND_NAME`, not a help command name). Each entry's data value is read exactly once, without running a getter, into
 * a null-prototype copy, which is all that generation uses afterwards. A symbol key, a getter or unreadable entry and any
 * other value are named errors, so commander never sees a value it would coerce or throw on.
 */
function readNaming(naming: unknown, helpNames: ReadonlySet<string>): Readonly<Record<string, string>> {
  const names: Record<string, string> = Object.create(null) as Record<string, string>;
  if (naming === undefined) {
    return names;
  }
  let keys: (string | symbol)[] | undefined;
  try {
    const prototype: unknown = isObject(naming) ? Object.getPrototypeOf(naming) : undefined;
    if (isObject(naming) && (prototype === Object.prototype || prototype === null)) {
      keys = Reflect.ownKeys(naming);
    }
  } catch {
    keys = undefined;
  }
  if (keys === undefined) {
    throw invalid("naming must be a plain object of verb names by operation ID");
  }
  for (const key of keys) {
    if (typeof key === "symbol") {
      throw invalid(`naming has the symbol key ${String(key)}; its keys must be operation IDs`);
    }
    let entry: PropertyDescriptor | undefined;
    try {
      entry = Reflect.getOwnPropertyDescriptor(naming as object, key);
    } catch {
      entry = undefined;
    }
    if (entry === undefined || !("value" in entry)) {
      // A getter is never run: its answer could change between this check and use, or throw.
      throw new OpenApiGenerationError("CLIFN_OPENAPI_NAME_CONFLICT", `naming's entry for ${key} is not a plain value`, key);
    }
    const verb: unknown = entry.value;
    if (typeof verb !== "string" || !COMMAND_NAME.test(verb) || helpNames.has(verb)) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `naming gives ${key} ${typeof verb === "string" ? JSON.stringify(verb) : `a ${verb === null ? "null" : typeof verb}`}, which is not a usable command name`,
        key
      );
    }
    names[key] = verb;
  }
  return names;
}

/**
 * Builds commander commands for the operations `include` selects from an OpenAPI 3.1 JSON document: one `<tag>` group
 * per first tag, holding a `<verb>` command per operation. Every selected operation is checked before any command is
 * added, so a rejected form leaves `program` unchanged. Returns the groups, in the order their first operation appears.
 */
export function commandsFromOpenApi<TProgram extends OpenApiProgram>(
  spec: unknown,
  options: CommandsFromOpenApiOptions<TProgram>
): TProgram[] {
  const isDocument = isObject(spec);
  const version = isDocument ? ownField(spec, "openapi") : undefined;
  if (!isDocument || typeof version !== "string" || !/^3\.1\.\d+$/.test(version)) {
    throw invalid("the document is not an OpenAPI 3.1 JSON document");
  }
  if (typeof options.call !== "function") {
    throw invalid("call must be a function");
  }
  const help = helpSpellings(options.program);
  const naming = readNaming(options.naming, help.names);
  const plans = select(listOperations(spec), options.include).map((op) => plan(spec, op, naming, options.paging));

  if (!lineage(options.program).every((member) => coverable(member))) {
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_SEALED_COMMAND",
      "the program or a command above it is frozen, sealed or has a fixed parent, so generated runs cannot be kept apart"
    );
  }
  rejectOptionPropertyConflicts(options.program, plans);
  const hostFlags = ancestorFlags(options.program);
  for (const operation of plans) {
    const name = [operation.tag, operation.verb].find((spelling) => help.names.has(spelling));
    if (name !== undefined) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `${name} is the program's help command`,
        operation.operationId
      );
    }
    const flags = generatedOptions(operation).map(({ flag }) => flag);
    const helpFlag = flags.find((flag) => help.flags.has(flag));
    if (helpFlag !== undefined) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `--${helpFlag} is the program's help option`,
        operation.operationId
      );
    }
  }
  for (const operation of plans) {
    const flags = generatedOptions(operation).map(({ flag }) => flag);
    const taken = flags.find((flag) => hostFlags.has(flag));
    if (taken !== undefined) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `--${taken} is already an option of the program or a command it is nested under`,
        operation.operationId
      );
    }
  }
  const existing = new Set<string>();
  for (const command of options.program.commands) {
    existing.add(command.name());
    for (const alias of typeof command.aliases === "function" ? command.aliases() : []) {
      existing.add(alias);
    }
  }
  const groups = new Map<string, OperationPlan[]>();
  for (const operation of plans) {
    const verbs = groups.get(operation.tag) ?? [];
    if (verbs.some((other) => other.verb === operation.verb)) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `${operation.tag} ${operation.verb} is already generated for ${verbs.find((other) => other.verb === operation.verb)?.operationId}`,
        operation.operationId
      );
    }
    if (existing.has(operation.tag)) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `the program already has a ${operation.tag} command or alias`,
        operation.operationId
      );
    }
    groups.set(operation.tag, [...verbs, operation]);
  }

  const descriptions = tagDescriptions(spec);
  const created: TProgram[] = [];
  if (groups.size === 0) {
    return created;
  }
  if (observedFor(options.program).some(({ sharedEntry }) => sharedEntry)) {
    throw busyError();
  }
  observeParses(options.program);
  try {
    for (const [tag, operations] of groups) {
      const group = options.program.command(tag);
      created.push(group as TProgram);
      group.description(descriptions.get(tag) ?? `${tag} operations`);
      for (const operation of operations) {
        addCommand(group, operation, options);
      }
    }
  } catch (error) {
    // A command the host's createCommand made that the boundary cannot cover: leave the program as it was.
    const listed = options.program.commands as unknown[];
    for (const group of created) {
      if (listed.includes(group)) {
        listed.splice(listed.indexOf(group), 1);
      }
    }
    generatedBy.delete(options);
    throw error instanceof OpenApiCommandError && error.code === "CLIFN_OPENAPI_SEALED_COMMAND"
      ? new OpenApiGenerationError("CLIFN_OPENAPI_SEALED_COMMAND", error.message)
      : error;
  }
  return created;
}
