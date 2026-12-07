import { version } from "../package.json";
import { generate } from "./generate/core.js";

const usage = "Usage: iconfn generate [--config path] [--check]\n       iconfn --version";

export async function runCli(args: string[], io: Pick<Console, "log" | "error"> = console): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.log(version);
    return 0;
  }
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
    io.log(usage);
    return 0;
  }
  if (args[0] !== "generate") {
    io.error(usage);
    return 2;
  }
  try {
    let path: string | undefined;
    let check = false;
    for (let index = 1; index < args.length; index++) {
      const flag = args[index];
      if (flag === "--config" && path === undefined && args[index + 1] && !args[index + 1].startsWith("--")) {
        path = args[++index];
      } else if (flag === "--check" && !check) {
        check = true;
      } else {
        throw new Error(`Invalid option "${flag}"\n${usage}`);
      }
    }
    const changed = await generate(path ?? "iconfn.config.json", { check, report: (message) => io.error(message) });
    if (check && changed.length) {
      io.error(`IconFn output is stale:\n${changed.join("\n")}`);
      return 1;
    }
    return 0;
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
