import { cac } from "cac";
import { runDocumentFixture, runParsedFixture, type ParserFixtureResult } from "../shared.js";

interface CacOptions {
  name?: string;
  quiet?: boolean;
  verbose?: boolean;
  json?: boolean;
  fail?: boolean;
}

/** The cac canary program; each action hands its pending result to `setPending`. */
export function createCacCanary(
  setPending: (pending: Promise<ParserFixtureResult>) => void = () => {},
): ReturnType<typeof cac> {
  const cli = cac("clifn-cac-canary");

  cli.option("--quiet", "Suppress non-error output");
  cli.option("--verbose", "Show debug output");
  cli.option("--json", "Emit newline-terminated JSON");
  cli
    .command("greet")
    .option("--name <name>", "Name to greet")
    .action(async (options: CacOptions) => {
      const pending = runParsedFixture("cac", options.name ?? "world", options);
      setPending(pending);
      return pending;
    });
  cli
    .command("status")
    .option("--name <name>", "Name to report")
    .option("--fail", "Fail the status check")
    .action(async (options: CacOptions) => {
      const pending = runDocumentFixture("cac", { name: options.name ?? "world", fail: options.fail }, options);
      setPending(pending);
      return pending;
    });

  return cli;
}

export async function runCacFixture(argv: string[]): Promise<ParserFixtureResult> {
  let pending: Promise<ParserFixtureResult> | undefined;
  const fallback: ParserFixtureResult = {
    exitCode: 0,
    stdout: "",
    stderr: "",
  };
  const cli = createCacCanary((next) => {
    pending = next;
  });

  cli.parse(["node", "clifn-cac-canary", ...argv], { run: true });
  return pending ? await pending : fallback;
}
