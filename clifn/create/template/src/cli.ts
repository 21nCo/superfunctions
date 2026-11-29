#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command, CommanderError } from "commander";
import {
  resolveRunnerOptions,
  runAction,
  startUpdateCheck,
  type RunnerActionResult,
  type RunnerContext,
} from "@clifn/core";
import { completion } from "./commands/completion.js";
import { configGet, configSet } from "./commands/config.js";
import { hello } from "./commands/hello.js";

/** The command users type. It also names this CLI's config and update-check cache directories. */
const BIN = "{{bin}}";

interface PackageInfo {
  name: string;
  version: string;
  description?: string;
}

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as PackageInfo;

/** The global flags every command reads. commander gives `--no-color` as `color: false`. */
interface GlobalFlags {
  json?: boolean;
  quiet?: boolean;
  verbose?: boolean;
  color?: boolean;
  yes?: boolean;
}

type Action<TInput> = (input: TInput, ctx: RunnerContext) => Promise<RunnerActionResult> | RunnerActionResult;

/**
 * Runs one command through cliFn's runner: `--json` prints exactly one result document on stdout, errors become
 * `{"ok":false,"error":{"code","message"}}` with a non-zero exit code, and in text mode an available update is
 * announced on stderr after the command (never in JSON mode, CI or a non-interactive terminal).
 */
async function run<TInput>(command: Command, action: Action<TInput>, input: TInput): Promise<void> {
  const flags = command.optsWithGlobals<GlobalFlags>();
  const json = flags.json === true;
  const updateCheck = startUpdateCheck({
    name: pkg.name,
    currentVersion: pkg.version,
    appName: BIN,
    terminal: { json },
  });
  const runnerOptions = resolveRunnerOptions({
    json,
    quiet: flags.quiet,
    verbose: flags.verbose,
    color: flags.color === false ? false : "auto",
    yes: flags.yes,
  });
  process.exitCode = await runAction(action, input, { ...runnerOptions, updateCheck });
}

/** `--json` given before any `--`, read before commander parses, so a parse error can still print a document. */
const args = process.argv.slice(2);
const jsonRequested = (args.includes("--") ? args.slice(0, args.indexOf("--")) : args).includes("--json");

/**
 * Reports a parse error (unknown command or option, missing or excess argument) with commander's exit code: commander has
 * already written it to stderr in text mode; with `--json` it prints one `{"ok":false,"error":{...}}` document instead,
 * with the code `USAGE_ERROR`. `--help` and `--version` exit 0 after printing on stdout.
 */
async function reportParseError(error: CommanderError): Promise<void> {
  if (error.exitCode === 0 || !jsonRequested) {
    process.exitCode = error.exitCode;
    return;
  }
  // commander's message is "error: …", or "(outputHelp)" when no command was given.
  const message =
    error.code === "commander.help"
      ? `Give a command; run ${BIN} --help for the list`
      : error.message.replace(/^error: /, "");
  const usageError = Object.assign(new Error(message), {
    code: "USAGE_ERROR",
    exitCode: error.exitCode,
    details: { reason: error.code },
  });
  process.exitCode = await runAction(
    () => {
      throw usageError;
    },
    undefined,
    resolveRunnerOptions({ json: true }),
  );
}

const program = new Command()
  .name(BIN)
  .description(pkg.description ?? "")
  .version(pkg.version)
  // Set before the commands are added, so they inherit all three: commander throws instead of exiting, refuses
  // arguments a command does not take (rather than dropping them, as in `config set key two words`), and keeps its
  // error text off stderr when `--json` asks for a document.
  .exitOverride()
  .allowExcessArguments(false)
  .configureOutput({
    writeErr: (text) => {
      if (!jsonRequested) {
        process.stderr.write(text);
      }
    },
  })
  .option("--json", "print one JSON result document on stdout")
  .option("-q, --quiet", "print errors only")
  .option("--verbose", "print debug messages")
  .option("--no-color", "turn off colour")
  .option("-y, --yes", "never prompt; use the defaults");

program
  .command("hello")
  .description("Say hello")
  .argument("[name]", "who to greet", "world")
  .action((name: string, _options: unknown, command: Command) => run(command, hello, { name }));

const config = program.command("config").description("Read and write this CLI's settings");

config
  .command("get")
  .description("Print a setting")
  .argument("<key>", "setting name")
  .action((key: string, _options: unknown, command: Command) => run(command, configGet, { appName: BIN, key }));

config
  .command("set")
  .description("Save a setting")
  .argument("<key>", "setting name")
  .argument("<value>", "setting value")
  .action((key: string, value: string, _options: unknown, command: Command) =>
    run(command, configSet, { appName: BIN, key, value }),
  );

program
  .command("completion")
  .description("Print a shell completion script")
  .argument("<shell>", "bash, zsh or fish")
  .action((shell: string, _options: unknown, command: Command) =>
    run(command, completion, {
      program,
      shell,
      json: command.optsWithGlobals<GlobalFlags>().json === true,
      quiet: command.optsWithGlobals<GlobalFlags>().quiet === true,
    }),
  );

try {
  await program.parseAsync();
} catch (error) {
  if (!(error instanceof CommanderError)) {
    throw error;
  }
  await reportParseError(error);
}
