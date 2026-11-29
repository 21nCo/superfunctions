#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command } from "commander";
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

const program = new Command()
  .name(BIN)
  .description(pkg.description ?? "")
  .version(pkg.version)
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
    }),
  );

await program.parseAsync();
