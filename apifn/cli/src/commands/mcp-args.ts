/**
 * The `apifn mcp` grammar, read from the raw argv. cac turns number-looking values into numbers
 * (`--prefix 007` -> 7, `--include 1.10` -> 1.1), so `mcp` reads its arguments here and rejects
 * anything outside this grammar as a usage error (exit 2):
 *
 *   apifn [global options] mcp [routerPath] [--spec <path>] [--base-url <url>]
 *     [--include <selector>]... [--exclude <selector>]... [--allow-mutations] [--include-deprecated]
 *     [--prefix <prefix>] [--header-env <Header>=<ENV_VAR>]... [--timeout <ms>]
 *     [--max-response-bytes <n>] [--http <port>] [--list]
 */

export class McpUsageError extends Error {}

export interface McpArgs {
  routerPath?: string;
  specPath?: string;
  baseUrl?: string;
  include?: string[];
  exclude?: string[];
  allowMutations?: true;
  includeDeprecated?: true;
  prefix?: string;
  /** `--header-env` pairs in the order given: header name and environment variable name. */
  headerEnv?: Array<[header: string, variable: string]>;
  timeout?: string;
  maxResponseBytes?: string;
  http?: string;
  list: boolean;
  /** The global --config, read literally too. */
  configPath?: string;
}

type SingleField = "specPath" | "baseUrl" | "prefix" | "timeout" | "maxResponseBytes" | "http" | "configPath";

const SINGLE_OPTIONS: Record<string, SingleField> = {
  spec: "specPath",
  "base-url": "baseUrl",
  prefix: "prefix",
  timeout: "timeout",
  "max-response-bytes": "maxResponseBytes",
  http: "http",
  config: "configPath",
};

const REPEATED_OPTIONS = new Set(["include", "exclude", "header-env"]);

/** Flags that take no value; null marks a global flag `mcp` does not read. */
const FLAGS: Record<string, "allowMutations" | "includeDeprecated" | "list" | null> = {
  "allow-mutations": "allowMutations",
  "include-deprecated": "includeDeprecated",
  list: "list",
  verbose: null,
  quiet: null,
  "no-color": null,
  help: null,
  version: null,
};

const SHORT_FLAGS = new Set(["-h", "-v"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** cac accepts `--baseUrl` for `--base-url`; compare names in kebab case. */
function kebab(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function takesValue(name: string): boolean {
  return Object.hasOwn(SINGLE_OPTIONS, name) || REPEATED_OPTIONS.has(name);
}

/** A separate value is anything but a `--` option or a short flag, so `--prefix -x` is a value. */
function isSeparateValue(next: string | undefined): next is string {
  return next !== undefined && !next.startsWith("--") && !SHORT_FLAGS.has(next);
}

function parseHeaderEnv(value: string): [string, string] {
  const eq = value.indexOf("=");
  const header = eq < 0 ? "" : value.slice(0, eq);
  const variable = eq < 0 ? "" : value.slice(eq + 1);
  if (!header || !ENV_NAME.test(variable)) {
    throw new McpUsageError(`--header-env expects <Header>=<ENV_VAR>, got '${value}'`);
  }
  return [header, variable];
}

/** Reads one `--name[=value]` token (and its separate value) into `args`; returns tokens consumed. */
function readLongOption(argv: string[], i: number, args: McpArgs, given: Set<string>): number {
  const token = argv[i];
  const eq = token.indexOf("=");
  const name = kebab(eq === -1 ? token.slice(2) : token.slice(2, eq));
  if (takesValue(name)) {
    const separate = eq === -1 && isSeparateValue(argv[i + 1]);
    const value = eq !== -1 ? token.slice(eq + 1) : separate ? argv[i + 1] : undefined;
    if (value === undefined || value === "") throw new McpUsageError(`--${name} requires a value`);
    if (name === "header-env") {
      (args.headerEnv ??= []).push(parseHeaderEnv(value));
    } else if (name === "include" || name === "exclude") {
      (args[name] ??= []).push(value);
    } else {
      if (given.has(name)) throw new McpUsageError(`--${name} takes one value`);
      given.add(name);
      args[SINGLE_OPTIONS[name]] = value;
    }
    return separate ? 2 : 1;
  }
  if (!Object.hasOwn(FLAGS, name)) throw new McpUsageError(`Unknown option \`${token}\``);
  if (eq !== -1) throw new McpUsageError(`--${name} takes no value`);
  const next = argv[i + 1];
  if (next === "true" || next === "false") {
    throw new McpUsageError(`--${name} takes no value, got '${next}'; to name a router '${next}', pass ./${next}`);
  }
  const field = FLAGS[name];
  if (field === "list") args.list = true;
  else if (field) args[field] = true;
  return 1;
}

/** Parses `argv` (the arguments after the program name, command name included). */
export function parseMcpArgv(argv: string[]): McpArgs {
  const args: McpArgs = { list: false };
  const given = new Set<string>();
  const positionals: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === "--") throw new McpUsageError("apifn mcp takes no arguments after '--'");
    if (token.startsWith("--")) {
      i += readLongOption(argv, i, args, given);
      continue;
    }
    if (token.startsWith("-") && token !== "-" && !SHORT_FLAGS.has(token)) {
      throw new McpUsageError(`Unknown option \`${token}\``);
    }
    if (!SHORT_FLAGS.has(token)) positionals.push(token);
    i += 1;
  }
  // The first positional is the command name cac matched.
  const operands = positionals.slice(1);
  if (operands.length > 1) {
    throw new McpUsageError(`apifn mcp takes at most one [routerPath], got ${operands.length}: ${operands.join(" ")}`);
  }
  args.routerPath = operands[0];
  if (args.routerPath !== undefined && args.specPath !== undefined) {
    throw new McpUsageError("Pass either [routerPath] or --spec, not both.");
  }
  return args;
}

/**
 * How many tokens after option `token` cac reads as its value before the command name, as
 * check-args.ts reads them: an `mcp` value option takes its separate value; a known flag,
 * `--no-<name>` or `--name=value` takes none; any other option takes the next token that is not
 * an option (cac's parser gives it that value), so `apifn --output mcp generate` runs generate.
 */
function valueTokensBeforeCommand(token: string, next: string | undefined): number {
  // cac's parser reads `--no-<name>` as `<name>: false`, consuming nothing.
  if (token.includes("=") || token.startsWith("--no-")) return 0;
  const name = kebab(token.replace(/^--?/, ""));
  if (takesValue(name)) return isSeparateValue(next) ? 1 : 0;
  if (Object.hasOwn(FLAGS, name) || SHORT_FLAGS.has(token)) return 0;
  return next !== undefined && !next.startsWith("-") ? 1 : 0;
}

/** True when the first positional of `argv` (options and the values cac gives them skipped) is `mcp`. */
export function isMcpInvocation(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") return false;
    if (!token.startsWith("-") || token === "-") return token === "mcp";
    i += valueTokensBeforeCommand(token, argv[i + 1]);
  }
  return false;
}

/**
 * `argv` spelled for cac's own parse of an mcp invocation: each separate option value is attached
 * (`--prefix -x` -> `--prefix=-x`), which cac would otherwise read as short flags.
 */
export function attachMcpValues(argv: string[]): string[] {
  const attached: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const plain = token.startsWith("--") && !token.includes("=");
    if (plain && takesValue(kebab(token.slice(2))) && isSeparateValue(argv[i + 1])) {
      attached.push(`${token}=${argv[i + 1]}`);
      i += 1;
    } else {
      attached.push(token);
    }
  }
  return attached;
}
