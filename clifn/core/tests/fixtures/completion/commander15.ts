/**
 * A structural stand-in for a commander 15 program (commander 15.1.0 `lib/command.js` and `lib/option.js`): the
 * fields and getters `fromCommander` reads, set the way those files set them, so the adapter is checked against the
 * newest supported major without installing it next to the commander 12 devDependency.
 */

export class Commander15Option {
  flags: string;
  description: string;
  required: boolean;
  optional: boolean;
  variadic = false;
  mandatory = false;
  short: string | undefined;
  long: string | undefined;
  negate = false;
  defaultValue: unknown = undefined;
  hidden = false;
  argChoices: string[] | undefined = undefined;
  helpGroupHeading: string | undefined = undefined;

  constructor(flags: string, description = "") {
    this.flags = flags;
    this.description = description;
    this.required = flags.includes("<");
    this.optional = flags.includes("[");
    // splitOptionFlags: a leading short, then a long; a second long makes the first one the `short` (dual long).
    const parts = flags.split(/[ |,]+/).concat("guard");
    const shortFlag = /^-[^-]$/;
    const longFlag = /^--[^-]/;
    if (shortFlag.test(parts[0] ?? "")) this.short = parts.shift();
    if (longFlag.test(parts[0] ?? "")) this.long = parts.shift();
    if (!this.short && shortFlag.test(parts[0] ?? "")) this.short = parts.shift();
    if (!this.short && longFlag.test(parts[0] ?? "")) {
      this.short = this.long;
      this.long = parts.shift();
    }
    if (this.long) {
      this.negate = this.long.startsWith("--no-");
    }
  }

  choices(values: string[]): this {
    this.argChoices = values.slice();
    return this;
  }

  hideHelp(hide = true): this {
    this.hidden = hide;
    return this;
  }
}

export class Commander15Command {
  commands: Commander15Command[] = [];
  options: Commander15Option[] = [];
  parent: Commander15Command | null = null;
  registeredArguments: unknown[] = [];
  _name: string;
  _aliases: string[] = [];
  _description = "";
  _summary = "";
  _hidden = false;
  _helpCommand: unknown = undefined;
  _helpGroupHeading: string | undefined = undefined;

  constructor(name = "") {
    this._name = name;
  }

  name(): string {
    return this._name;
  }

  aliases(): string[] {
    return this._aliases;
  }

  description(): string {
    return this._description;
  }

  command(name: string, opts: { hidden?: boolean } = {}): Commander15Command {
    const command = new Commander15Command(name);
    command._hidden = Boolean(opts.hidden);
    command.parent = this;
    this.commands.push(command);
    return command;
  }

  alias(alias: string): this {
    this._aliases.push(alias);
    return this;
  }

  describe(text: string): this {
    this._description = text;
    return this;
  }

  option(flags: string, description?: string): this {
    this.options.push(new Commander15Option(flags, description));
    return this;
  }

  addOption(option: Commander15Option): this {
    this.options.push(option);
    return this;
  }
}

/** The same program as `goldenProgram()`, built from commander 15 shapes. */
export function commander15Program(): Commander15Command {
  const program = new Commander15Command("demo");
  program.option("-v, --verbose", "Show debug output");
  program.addOption(new Commander15Option("-f, --format <format>", "Output format: text or json").choices(["text", "json"]));
  program.option("--config <path>", "Read settings from [path]\nSecond line is dropped");
  program.addOption(new Commander15Option("--trace", "Internal tracing").hideHelp());

  const serve = program.command("serve").alias("s").describe("Start the server, don't wait");
  serve.option("-p, --port <port>", "Port to listen on");
  serve
    .command("start")
    .describe("Start it")
    .addOption(new Commander15Option("--mode <mode>", "Run mode").choices(["dev", "prod"]))
    .addOption(new Commander15Option("-o, --open [browser]", "Open a browser").choices(["chrome", "firefox"]));
  serve.command("stop").alias("halt").describe("Stop it").option("--force", "Stop without waiting");

  program.command("cache:clear").describe("Clear the cache");
  program.command("internal", { hidden: true }).describe("Not for users");
  return program;
}
