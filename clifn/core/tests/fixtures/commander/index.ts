import { Command, CommanderError } from "commander";
import { runDocumentFixture, runParsedFixture, type ParserFixtureResult } from "../shared.js";

interface CommanderGlobals {
  quiet?: boolean;
  verbose?: boolean;
  json?: boolean;
  color?: boolean;
}

/** The commander canary program; each action hands its result to `setResult`. */
export function createCommanderCanary(setResult: (result: ParserFixtureResult) => void = () => {}): Command {
  const program = new Command();

  program.name("clifn-commander-canary").exitOverride();
  program.option("--quiet", "Suppress non-error output");
  program.option("--verbose", "Show debug output");
  program.option("--json", "Emit newline-terminated JSON");
  program.option("--no-color", "Disable colour");
  program
    .command("greet")
    .option("--name <name>", "Name to greet", "world")
    .action(async (options: { name: string }, command: Command) => {
      const globals = (command.parent?.opts() ?? {}) as CommanderGlobals;
      setResult(await runParsedFixture("commander", options.name, globals));
    });
  program
    .command("status")
    .option("--name <name>", "Name to report", "world")
    .option("--fail", "Fail the status check")
    .action(async (options: { name: string; fail?: boolean }, command: Command) => {
      const globals = (command.parent?.opts() ?? {}) as CommanderGlobals;
      setResult(
        await runDocumentFixture("commander", options, {
          ...globals,
          // commander gives a lone --no-color option a default of true, which must not force colour on.
          color: globals.color === false ? false : "auto",
        }),
      );
    });
  return program;
}

export async function runCommanderFixture(argv: string[]): Promise<ParserFixtureResult> {
  let result: ParserFixtureResult = {
    exitCode: 0,
    stdout: "",
    stderr: "",
  };
  const program = createCommanderCanary((next) => {
    result = next;
  });

  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      result = {
        exitCode: error.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } else {
      throw error;
    }
  }

  return result;
}
