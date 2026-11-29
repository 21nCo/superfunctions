import { readFileSync, type Stats } from "node:fs";
import { lstat, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  createPrompt,
  createScaffold,
  resolveRunnerOptions,
  runAction,
  type PromptApi,
  type RunnerContext,
  type ScaffoldOperation,
  type TerminalStreams,
} from "@clifn/core";
import { CreateError } from "./errors.js";
import { parsePackageName } from "./name.js";
import { compareCodeUnits, DEFAULT_TEMPLATE_DIR, readTemplate, renderTemplate } from "./template.js";

/** The commander range generated projects depend on; `fromCommander` reads commander 11 to 15. */
export const COMMANDER_VERSION = "^12.1.0";

export const DEFAULT_DESCRIPTION = "A command-line tool built with cliFn";

const MAX_DESCRIPTION_LENGTH = 500;

export const USAGE = `Usage: npm create @clifn@latest [directory] -- [options]
       create-clifn [directory] [options]

Creates a TypeScript CLI (commander and @clifn/core) with --json output, update checks and shell completion.

Options:
  --name <name>         npm package name (default: the directory's name)
  --description <text>  package description
  -y, --yes             never prompt; use flags and defaults
  --force               write into a non-empty directory: the template's files are replaced, other files are kept
  --json                print one JSON result document on stdout
  -h, --help            print this help
`;

export interface CreateOptions {
  /** Defaults to `process.cwd()`. */
  cwd?: string;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The streams the terminal rules read; default to the process streams. */
  streams?: TerminalStreams;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Answers prompts instead of reading stdin (the question goes to stderr otherwise). */
  ask?: (label: string) => Promise<string>;
  templateDir?: string;
}

export interface CreateResult {
  directory: string;
  name: string;
  bin: string;
  description: string;
  /** Files written, relative to `directory`, with `/` separators. */
  files: string[];
  nextSteps: string[];
}

interface ParsedFlags {
  directory?: string;
  name?: string;
  description?: string;
  yes: boolean;
  force: boolean;
  json: boolean;
  help: boolean;
}

function parseFlags(argv: readonly string[]): ParsedFlags {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      name: { type: "string" },
      description: { type: "string" },
      yes: { type: "boolean", short: "y" },
      force: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (positionals.length > 1) {
    throw new CreateError(
      "CLIFN_CREATE_USAGE",
      `Expected one directory, got ${positionals.length}: ${positionals.join(" ")}`,
    );
  }
  return {
    directory: positionals[0],
    name: values.name,
    description: values.description,
    yes: values.yes === true,
    force: values.force === true,
    json: values.json === true,
    help: values.help === true,
  };
}

/** The `@clifn/core` version this package depends on, which generated projects depend on too. */
function clifnVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const version = manifest.dependencies?.["@clifn/core"];
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("@clifn/create's package.json must pin @clifn/core to an exact version");
  }
  return version;
}

function checkDescription(description: string): string {
  // Control characters (newlines included) would break the one-line package.json and README fields.
  if (/[\u0000-\u001f\u007f]/.test(description) || description.length > MAX_DESCRIPTION_LENGTH) {
    throw new CreateError(
      "CLIFN_CREATE_INVALID_DESCRIPTION",
      `The description must be one line of at most ${MAX_DESCRIPTION_LENGTH} characters`,
    );
  }
  return description;
}

/**
 * Refuses a project directory that is a symbolic link (dangling or not), a path that is not a directory, and a
 * non-empty directory unless `force`. Links among its ancestors (such as macOS `/var`) are followed as usual. Never
 * deletes anything.
 */
async function checkTarget(directory: string, force: boolean): Promise<void> {
  let entry: Stats;
  try {
    entry = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (entry.isSymbolicLink()) {
    throw new CreateError(
      "CLIFN_CREATE_TARGET_CONFLICT",
      `Nothing was written: ${directory} is a symbolic link. Choose the directory it points to, or a new one, and run again`,
      { details: { directory, entries: ["."] } },
    );
  }
  if (!entry.isDirectory()) {
    throw new CreateError("CLIFN_CREATE_TARGET_NOT_DIRECTORY", `${directory} exists and is not a directory`, {
      details: { directory },
    });
  }
  const entries = await readdir(directory);
  if (entries.length > 0 && !force) {
    throw new CreateError(
      "CLIFN_CREATE_TARGET_NOT_EMPTY",
      `${directory} is not empty. Choose an empty directory, or pass --force to write the template's files and keep the others`,
      { details: { directory, entries: entries.length } },
    );
  }
}

type EntryKind = "missing" | "file" | "directory" | "other";

async function entryKind(file: string): Promise<EntryKind> {
  try {
    const entry = await lstat(file);
    // A file with more than one hard link shares its content with a path that may be outside the directory.
    if (entry.isFile()) {
      return entry.nlink > 1 ? "other" : "file";
    }
    return entry.isDirectory() ? "directory" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "missing";
    }
    throw error;
  }
}

/** The parent directories of a relative template path, outermost first: `a/b/c` gives `a` and `a/b`. */
function parentsOf(file: string): string[] {
  const parts = file.split("/");
  return parts.slice(1).map((_part, depth) => parts.slice(0, depth + 1).join("/"));
}

/**
 * Before anything is written, refuses every template path that exists as something other than a regular file (a
 * symbolic link, dangling or not, a directory or a hard-linked file) and every existing parent that is not a real
 * directory, so a write can neither follow a link nor fail halfway and leave a partial project.
 */
async function checkTemplatePaths(directory: string, paths: readonly string[]): Promise<void> {
  const kinds = new Map<string, Promise<EntryKind | "blocked">>();
  // An entry is looked at only when its parent is a real directory; under anything else the parent is the conflict.
  const kindOf = (relative: string): Promise<EntryKind | "blocked"> => {
    let kind = kinds.get(relative);
    if (kind === undefined) {
      const parent = path.posix.dirname(relative);
      const parentKind = parent === "." ? Promise.resolve<EntryKind>("directory") : kindOf(parent);
      kind = parentKind.then((found) =>
        found === "directory" ? entryKind(path.join(directory, ...relative.split("/"))) : "blocked",
      );
      kinds.set(relative, kind);
    }
    return kind;
  };
  const parents = new Set(paths.flatMap(parentsOf));
  const checks: [string, readonly string[]][] = [
    ...[...parents].map((parent): [string, readonly string[]] => [parent, ["directory", "missing", "blocked"]]),
    ...paths.map((file): [string, readonly string[]] => [file, ["file", "missing", "blocked"]]),
  ];
  const found = await Promise.all(
    checks.map(async ([relative, allowed]) => (allowed.includes(await kindOf(relative)) ? [] : [relative])),
  );
  const conflicts = new Set(found.flat());
  if (conflicts.size > 0) {
    const entries = [...conflicts].sort(compareCodeUnits);
    throw new CreateError(
      "CLIFN_CREATE_TARGET_CONFLICT",
      `Nothing was written: ${entries.join(", ")} in ${directory} must be a regular file or a directory (not a link). Move ${entries.length === 1 ? "it" : "them"} away and run again`,
      { details: { directory, entries } },
    );
  }
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9@%+=:,./_-]+$/.test(value)) {
    return value;
  }
  const escaped = value.replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}

/** `./-P` rather than `-P`, which `cd` would read as an option. */
function cdPath(directory: string): string {
  return directory.startsWith("-") ? `./${directory}` : directory;
}

function nextSteps(cwd: string, directory: string, bin: string): string[] {
  const relative = path.relative(cwd, directory);
  return [
    ...(relative === "" ? [] : [`cd ${shellQuote(cdPath(relative.startsWith("..") ? directory : relative))}`]),
    "npm install",
    "npm run build",
    "node dist/cli.js hello",
    "npm test",
    `npm link   # puts the ${bin} command on your PATH`,
  ];
}

async function ask(prompt: PromptApi | undefined, label: string, fallback: string): Promise<string> {
  return prompt === undefined ? fallback : await prompt.text(`${label} (${fallback})`, { default: fallback });
}

async function create(flags: ParsedFlags, options: CreateOptions, ctx: RunnerContext): Promise<CreateResult> {
  const promptOptions = options.ask ? { ask: options.ask } : { output: process.stderr };
  const prompt = ctx.nonInteractive ? undefined : createPrompt(promptOptions);

  let name = flags.name;
  if (name === undefined) {
    if (flags.directory === undefined && prompt === undefined) {
      throw new CreateError(
        "CLIFN_CREATE_USAGE",
        "Give the project directory, as in `npm create @clifn@latest my-cli`, or --name",
      );
    }
    const fallback = flags.directory === undefined ? "my-cli" : path.basename(path.resolve(ctx.cwd, flags.directory));
    name = await ask(prompt, "Package name", fallback);
  }
  const { bin } = parsePackageName(name);
  const description = checkDescription(flags.description ?? (await ask(prompt, "Description", DEFAULT_DESCRIPTION)));

  const directory = path.resolve(ctx.cwd, flags.directory ?? bin);
  await checkTarget(directory, flags.force);

  const files = renderTemplate(await readTemplate(options.templateDir ?? DEFAULT_TEMPLATE_DIR), {
    name,
    bin,
    description,
    clifnVersion: clifnVersion(),
    commanderVersion: COMMANDER_VERSION,
  });
  // Without --force the directory is empty, so an existing file means another writer: fail rather than replace it.
  const operations: ScaffoldOperation[] = files.map((file) => ({
    kind: "write-file",
    path: file.path,
    content: file.content,
    ifExists: flags.force ? "overwrite" : "error",
  }));

  await checkTemplatePaths(
    directory,
    files.map((file) => file.path),
  );
  await mkdir(directory, { recursive: true });
  const scaffold = createScaffold();
  // The dry run checks every path (containment, existing files) before anything is written.
  await scaffold.apply(operations, { cwd: directory, dryRun: true });
  const { written } = await scaffold.apply(operations, { cwd: directory });

  const steps = nextSteps(ctx.cwd, directory, bin);
  ctx.output.success(`Created ${name} (command ${bin}) in ${directory}`);
  const indented = steps.map((step) => `  ${step}`).join("\n");
  ctx.output.info(`Next steps:\n${indented}`);
  return {
    directory,
    name,
    bin,
    description,
    files: written.map((file) => file.split(path.sep).join("/")),
    nextSteps: steps,
  };
}

/** Runs `create-clifn` with `argv` (without the node and script paths) and returns the exit code. */
export async function main(argv: readonly string[], options: CreateOptions = {}): Promise<number> {
  let flags: ParsedFlags | undefined;
  let usageError: unknown;
  try {
    flags = parseFlags(argv);
  } catch (error) {
    usageError =
      error instanceof CreateError
        ? error
        : new CreateError("CLIFN_CREATE_USAGE", `${(error as Error).message}. Run create-clifn --help for usage`);
  }
  // A flag error is still reported as a JSON document when --json was given.
  // Read the way parseArgs reads it: a `--json` after the `--` terminator is a directory, not the flag.
  const terminator = argv.indexOf("--");
  const json = flags?.json ?? (terminator === -1 ? argv : argv.slice(0, terminator)).includes("--json");
  const env = options.env ?? process.env;
  const runner = resolveRunnerOptions(
    { json, yes: flags?.yes },
    { env, ...(options.streams ? { streams: options.streams } : {}) },
  );
  const stdout = options.stdout ?? ((text: string) => void process.stdout.write(text));

  return await runAction(
    async (_input: undefined, ctx) => {
      if (flags === undefined) {
        throw usageError;
      }
      if (flags.help) {
        if (!json) {
          stdout(USAGE);
        }
        return { data: { usage: USAGE } };
      }
      return { data: await create(flags, options, ctx) };
    },
    undefined,
    {
      ...runner,
      cwd: options.cwd ?? process.cwd(),
      env,
      stdout,
      ...(options.stderr ? { stderr: options.stderr } : {}),
    },
  );
}
