import { Command, Option } from "commander";

/**
 * The golden program: two levels of subcommands, aliases, a choice flag, a flag with a free value, a flag whose
 * value may be left out, a hidden command and a hidden flag, a name with a colon and descriptions that need escaping
 * in every shell.
 */
export function goldenProgram(): Command {
  const program = new Command("demo");
  program.option("-v, --verbose", "Show debug output");
  program.addOption(new Option("-f, --format <format>", "Output format: text or json").choices(["text", "json"]));
  program.option("--config <path>", "Read settings from [path]\nSecond line is dropped");
  program.addOption(new Option("--trace", "Internal tracing").hideHelp());

  const serve = program.command("serve").alias("s").description("Start the server, don't wait");
  serve.option("-p, --port <port>", "Port to listen on");
  serve
    .command("start")
    .description("Start it")
    .addOption(new Option("--mode <mode>", "Run mode").choices(["dev", "prod"]))
    .addOption(new Option("-o, --open [browser]", "Open a browser").choices(["chrome", "firefox"]));
  serve.command("stop").alias("halt").description("Stop it").option("--force", "Stop without waiting");

  program.command("cache:clear").description("Clear the cache");
  program.command("internal", { hidden: true }).description("Not for users");
  return program;
}
