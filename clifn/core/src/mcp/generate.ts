import type { Diagnostic } from "../diagnostics.js";
import { classifyRunnerError } from "../errors.js";
import { ancestorFlags, helpSpellings, optionOverwritesCommandMember, parsedGlobals, runnerOptionsFor, type OpenApiProgram } from "../openapi/generate.js";
import { parseJsonDocument, readJsonArgument, type BodyInput } from "../openapi/body.js";
import { isObject } from "../openapi/params.js";
import { terminalSafe } from "../openapi/problems.js";
import { writeTextResult } from "../openapi/text-output.js";
import { runAction, type RunnerActionResult, type RunnerOptions } from "../runner.js";
import { readJsonStdin } from "../stdio.js";
import { McpCommandError, McpGenerationError } from "./errors.js";
import { addOptions, invalidJsonValue, kebabCase, planOptions, readOptions, resetOptions, resetOptionsBeforeParse, type GivenOptions, type ToolOptions } from "./options.js";

/** A tool as an MCP registry lists it. Only these fields are read, so any MCP library's tool listing fits. */
export interface McpToolLike {
  name: string;
  title?: string;
  description?: string;
  inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface McpRegistryLike {
  listTools(): McpToolLike[];
}

/** A tool call's result, as MCP defines it. */
export interface McpCallResultLike {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * The commander command methods the generator uses. Pass your commander `Command` (the program, or a subcommand to
 * nest the generated commands under); cliFn keeps commander out of its dependencies.
 */
export type McpProgram = OpenApiProgram & {
  error?(message: string, options: { code: string; exitCode: number }): void;
};

/** The standard input `--input -` reads from. */
export type McpInput = BodyInput;

/** One image block of a result, handed to `writeImage`. */
export interface McpImage {
  /** The image bytes, base64-encoded. */
  data: string;
  mimeType: string;
  /** The image's position among the result's images, from 0. */
  index: number;
}

export interface CommandsFromMcpRegistryOptions<TProgram extends McpProgram = McpProgram> {
  /** The commander command the tool commands are added to. */
  program: TProgram;
  /** Calls one tool with its arguments; the host owns the context, validation and transport. */
  call(toolName: string, args: Record<string, unknown>): Promise<McpCallResultLike>;
  /** Which tools become commands; all of them by default. */
  include?: (tool: McpToolLike) => boolean;
  /**
   * The command name for a tool; by default its name in kebab-case (`list_items` becomes `list-items`). Words separated
   * by spaces nest the command under groups: `"items list"` adds `list` under an `items` group.
   */
  naming?: (tool: McpToolLike) => string;
  /**
   * Runner options laid over those the global `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes` give. A flag
   * typed on the command line still wins over them, and a run in JSON mode always prints one result document.
   */
  runnerOptions?: RunnerOptions;
  /** Where image results are written; default: skip images and say how many were skipped. */
  writeImage?: (image: McpImage, tool: McpToolLike) => Promise<string>;
  /** Where `--input -` is read from; defaults to `process.stdin`. */
  stdin?: McpInput;
}

const COMMAND_NAME = /^[a-z0-9][a-z0-9-]*$/;

interface ToolPlan {
  tool: McpToolLike;
  /** The command's name, after the groups it is nested under. */
  path: string[];
  options: ToolOptions;
}

function planTool(tool: McpToolLike, naming: (tool: McpToolLike) => string, claimed: ReadonlySet<string>, program: McpProgram): ToolPlan {
  if (!isObject(tool) || typeof tool.name !== "string" || tool.name === "") {
    throw new McpGenerationError("CLIFN_MCP_INVALID_TOOL", "the registry listed a tool without a name");
  }
  if (!isObject(tool.inputSchema)) {
    throw new McpGenerationError("CLIFN_MCP_INVALID_TOOL", "the tool has no inputSchema object", tool.name);
  }
  const name: unknown = naming(tool);
  const path = typeof name === "string" ? name.trim().split(/\s+/) : [];
  if (path.length === 0 || !path.every((word) => COMMAND_NAME.test(word))) {
    throw new McpGenerationError(
      "CLIFN_MCP_INVALID_TOOL",
      `the command name ${JSON.stringify(name)} must be lowercase words of letters, digits and dashes`,
      tool.name
    );
  }
  return { tool, path, options: planOptions(tool.inputSchema, claimed, program) };
}

function rejectNameConflicts(program: McpProgram, plans: readonly ToolPlan[], helpNames: ReadonlySet<string>): void {
  const existing = new Set<string>();
  for (const command of program.commands) {
    existing.add(command.name());
    for (const alias of typeof command.aliases === "function" ? command.aliases() : []) {
      existing.add(alias);
    }
  }
  const leaves = new Map<string, string>();
  const groups = new Set<string>();
  for (const { tool, path } of plans) {
    const helpName = path.find((name) => helpNames.has(name));
    if (helpName !== undefined) {
      throw new McpGenerationError("CLIFN_MCP_NAME_CONFLICT", `${helpName} is the program's help command`, tool.name);
    }
    if (existing.has(path[0])) {
      throw new McpGenerationError("CLIFN_MCP_NAME_CONFLICT", `the program already has a ${path[0]} command or alias`, tool.name);
    }
    const key = path.join(" ");
    for (let depth = 1; depth < path.length; depth += 1) {
      groups.add(path.slice(0, depth).join(" "));
    }
    const other = leaves.get(key);
    if (other !== undefined) {
      throw new McpGenerationError("CLIFN_MCP_NAME_CONFLICT", `the command ${key} is already generated for ${other}`, tool.name);
    }
    leaves.set(key, tool.name);
  }
  for (const [key, toolName] of leaves) {
    if (groups.has(key)) {
      throw new McpGenerationError("CLIFN_MCP_NAME_CONFLICT", `${key} is both a command and a group of commands`, toolName);
    }
  }
}

/** Control characters made visible, keeping the line breaks and tabs a tool's text is laid out with. */
function printable(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split(/([\n\t])/)
    .map((part, index) => (index % 2 === 1 ? part : terminalSafe(part)))
    .join("");
}

/** The message the runner's text mode prints for a thrown value; it prints `undefined` as an unknown failure. */
function printableFailure(error: unknown): string | undefined {
  try {
    const message: unknown = error instanceof Error ? error.message || error.name : error;
    return typeof message === "string" ? printable(message) : undefined;
  } catch {
    return undefined;
  }
}

function inputError(message: string): McpCommandError {
  return new McpCommandError("CLIFN_MCP_INVALID_INPUT", message);
}

/** `--input` as given: inline JSON, `@file` (relative to `cwd`) or `-` for stdin. Always one JSON object. */
async function readInput(source: string, cwd: string, stdin: McpInput): Promise<Record<string, unknown>> {
  let value: unknown;
  if (source === "-") {
    try {
      value = await readJsonStdin(stdin);
    } catch {
      throw inputError("stdin does not contain one valid JSON document");
    }
  } else {
    const text = await readJsonArgument(source, cwd,
      reason => inputError("Cannot read --input " + source + " (" + reason + ")"));
    value = parseJsonDocument(text,
      () => inputError("--input " + (source.startsWith("@") ? source : "value") + " is not valid JSON"));
  }
  if (!isObject(value)) {
    throw inputError("--input must be one JSON object");
  }
  return value;
}

async function readArguments(
  plan: ToolPlan,
  given: GivenOptions,
  operands: number,
  cwd: string,
  stdin: McpInput
): Promise<Record<string, unknown>> {
  if (operands > 0) {
    throw new McpCommandError(
      "CLIFN_MCP_UNEXPECTED_ARGUMENT",
      `${plan.path.join(" ")} takes no arguments: pass values with its options or --input.`
    );
  }
  const { options, requiredInputOnly } = plan.options;
  if (given.input !== undefined) {
    const flags = options.filter(({ property }) => Object.hasOwn(given.flags, property)).map(({ flag }) => `--${flag}`);
    if (flags.length > 0) {
      throw new McpCommandError(
        "CLIFN_MCP_INPUT_CONFLICT",
        `--input supplies every argument, so it cannot be combined with ${flags.join(", ")}.`
      );
    }
    return await readInput(given.input, cwd, stdin);
  }
  const missing = options.filter(({ property, required }) => required && !Object.hasOwn(given.flags, property));
  if (missing.length > 0 || requiredInputOnly.length > 0) {
    const parts = [
      missing.length > 0 ? `Missing required ${missing.map(({ flag }) => `--${flag}`).join(", ")}.` : "",
      requiredInputOnly.length > 0 ? `Pass ${requiredInputOnly.join(", ")} with --input.` : "",
    ];
    throw new McpCommandError("CLIFN_MCP_MISSING_OPTION", parts.filter((part) => part !== "").join(" "));
  }
  return given.flags;
}

interface Presentation {
  json: boolean;
  quiet: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  writeImage: CommandsFromMcpRegistryOptions["writeImage"];
}

/** Turns a tool result into the run's result: its data, printed in text mode, and a note for each image. */
async function present(tool: McpToolLike, result: unknown, to: Presentation): Promise<RunnerActionResult> {
  const name = to.json ? tool.name : terminalSafe(tool.name);
  if (!isObject(result)) {
    throw new McpCommandError("CLIFN_MCP_INVALID_RESULT", `${name} returned no result object`);
  }
  const blocks = Array.isArray(result.content) ? result.content.filter(isObject) : [];
  const text = blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
  if (result.isError === true) {
    const message = to.json ? text : printable(text);
    throw new McpCommandError("CLIFN_MCP_TOOL_ERROR", message.trim() === "" ? `${name} reported an error` : message);
  }

  const diagnostics: Diagnostic[] = [];
  const note = (diagnostic: Diagnostic): void => {
    diagnostics.push(diagnostic);
    if (!to.json && !to.quiet) {
      to.stderr(`${printable(diagnostic.message)}\n`);
    }
  };
  const images = blocks.filter((block) => block.type === "image" && typeof block.data === "string");
  if (images.length > 0 && to.writeImage === undefined) {
    note({
      code: "CLIFN_MCP_IMAGES_SKIPPED",
      severity: "warning",
      message: `Skipped ${images.length} image${images.length === 1 ? "" : "s"}: this command does not save images.`,
      details: { count: images.length },
    });
  } else if (to.writeImage !== undefined) {
    for (const [index, block] of images.entries()) {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "application/octet-stream";
      const path = await to.writeImage({ data: block.data as string, mimeType, index }, tool);
      note({ code: "CLIFN_MCP_IMAGE_WRITTEN", severity: "info", message: `Image ${index + 1} written to ${path}`, path });
    }
  }

  const structured = isObject(result.structuredContent) ? result.structuredContent : undefined;
  if (!to.json) {
    if (structured !== undefined) {
      writeTextResult(structured, to.stdout);
    } else if (text !== "") {
      to.stdout(`${printable(text)}\n`);
    }
  }
  return { data: structured ?? text, diagnostics };
}

async function runTool(
  command: McpProgram,
  plan: ToolPlan,
  values: Record<string, unknown>,
  options: CommandsFromMcpRegistryOptions,
  defaults: GivenOptions
): Promise<void> {
  const runnerOptions = runnerOptionsFor(parsedGlobals(command), options.runnerOptions);
  const json = runnerOptions.mode === "json";
  const given = readOptions(plan.options, values);
  const operands = command.args?.length ?? 0;
  resetOptions(command, plan.options);
  for (const { flag, kind, property } of plan.options.options) {
    if (kind !== "json" || !Object.hasOwn(given.flags, property)) continue;
    let value = given.flags[property];
    if (typeof value === "string") {
      try {
        value = JSON.parse(value) as unknown;
      } catch {
        value = invalidJsonValue;
      }
    }
    if (value === invalidJsonValue) {
      const message = `Expected a JSON value for --${flag}.`;
      const options = { code: "commander.invalidArgument", exitCode: 1 };
      command.error?.(message, options);
      throw Object.assign(new Error(message), options);
    }
    given.flags[property] = value;
  }
  if (given.input === undefined && Object.keys(given.flags).length === 0) {
    given.input = defaults.input;
  }
  if (given.input === undefined) {
    given.flags = { ...defaults.flags, ...given.flags };
  }

  const failure: { thrown: boolean; error: unknown } = { thrown: false, error: undefined };
  const exitCode = await runAction(
    async (_input: undefined, ctx) => {
      try {
        const args = await readArguments(plan, given, operands, ctx.cwd, options.stdin ?? process.stdin);
        const result: unknown = await options.call(plan.tool.name, args);
        return await present(plan.tool, result, {
          json,
          quiet: runnerOptions.quiet === true,
          stdout: runnerOptions.stdout ?? ((text: string) => process.stdout.write(text)),
          stderr: runnerOptions.stderr ?? ((text: string) => process.stderr.write(text)),
          writeImage: options.writeImage,
        });
      } catch (error) {
        failure.thrown = true;
        failure.error = error;
        throw json ? error : printableFailure(error);
      }
    },
    undefined,
    runnerOptions
  );
  // The runner's text mode exits 1 on any throw; the error's own exit code (2 for a usage error) applies, as in JSON mode.
  process.exitCode = failure.thrown && !json ? classifyRunnerError(failure.error).exitCode : exitCode;
}

function addCommand(parent: McpProgram, plan: ToolPlan, options: CommandsFromMcpRegistryOptions): McpProgram {
  const command = parent.command(plan.path.at(-1) as string);
  command.description(printable(plan.tool.description ?? plan.tool.title ?? ""));
  // The action refuses operands itself, as a named usage error, whatever the host's allowExcessArguments says.
  command.allowExcessArguments?.(true);
  addOptions(command, plan.options);
  const hostDefaults = resetOptionsBeforeParse(command, plan.options);
  command.action((...args: unknown[]) =>
    // commander passes the command's own option values, then the command.
    runTool(command, plan, (args.at(-2) ?? {}) as Record<string, unknown>, options, hostDefaults())
  );
  return command;
}

/**
 * Adds one command per tool of an MCP registry to a commander program. Each top-level property of the tool's input
 * schema becomes an option, `--input` takes the whole argument object, and the action calls the tool through `call`
 * and prints its result through `runAction`. Returns the tool commands it added, in the registry's order.
 *
 * Every tool is checked before any command is added. Throws `McpGenerationError` for a tool without a name or input
 * schema, a command name that is not lowercase words, or two commands with one name.
 */
export function commandsFromMcpRegistry<TProgram extends McpProgram>(
  registry: McpRegistryLike,
  options: CommandsFromMcpRegistryOptions<TProgram>
): TProgram[] {
  const include = options.include ?? (() => true);
  const naming = options.naming ?? ((tool: McpToolLike) => kebabCase(tool.name));
  const claimed = ancestorFlags(options.program);
  const help = helpSpellings(options.program, false);
  for (const flag of help.flags) claimed.add(flag);
  const plans = registry
    .listTools()
    .filter((tool) => include(tool))
    .map((tool) => planTool(tool, naming, claimed, options.program));
  if (plans.length > 0 && (claimed.has("input") || optionOverwritesCommandMember(options.program, "input"))) {
    throw new McpGenerationError("CLIFN_MCP_NAME_CONFLICT", "--input conflicts with the host command");
  }
  rejectNameConflicts(options.program, plans, help.names);

  const groups = new Map<string, McpProgram>();
  const created: TProgram[] = [];
  for (const plan of plans) {
    let parent: McpProgram = options.program;
    for (let depth = 1; depth < plan.path.length; depth += 1) {
      const key = plan.path.slice(0, depth).join(" ");
      let group = groups.get(key);
      if (group === undefined) {
        group = parent.command(plan.path[depth - 1]);
        group.description(`${plan.path[depth - 1]} commands`);
        groups.set(key, group);
      }
      parent = group;
    }
    created.push(addCommand(parent, plan, options as CommandsFromMcpRegistryOptions) as TProgram);
  }
  return created;
}
