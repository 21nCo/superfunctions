import {
  completionInstructions,
  fromCommander,
  renderCompletion,
  type CompletionShell,
  type RunnerActionResult,
} from "@clifn/core";
import type { Command } from "commander";

export interface CompletionInput {
  program: Command;
  shell: string;
  json: boolean;
  quiet: boolean;
}

/**
 * Prints the completion script for `shell` (bash, zsh or fish) on stdout, so it can be redirected to a file, and the
 * install instructions on stderr (not with `--quiet`). With `--json` both are returned in the result document instead. An unknown shell
 * fails with `CLIFN_COMPLETION_UNSUPPORTED_SHELL`.
 */
export function completion({ program, shell, json, quiet }: CompletionInput): RunnerActionResult {
  const { script } = renderCompletion(fromCommander(program), shell as CompletionShell);
  const instructions = completionInstructions(program.name(), shell as CompletionShell);
  if (json) {
    return { data: { shell, script, instructions } };
  }
  process.stdout.write(script);
  for (const line of quiet ? [] : instructions) {
    process.stderr.write(`${line}\n`);
  }
  return undefined;
}
