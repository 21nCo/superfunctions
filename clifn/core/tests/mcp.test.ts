import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Command, Option } from "commander";

import {
  commandsFromMcpRegistry,
  McpGenerationError,
  type CommandsFromMcpRegistryOptions,
  type McpCallResultLike,
  type McpInput,
  type McpToolLike,
} from "../src/mcp/index.js";

const SEARCH: McpToolLike = {
  name: "search_items",
  title: "Search items",
  description: "Search the catalogue.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to   search for." },
      pageSize: { type: "integer", description: "Items per page.", default: 20 },
      min_score: { type: "number" },
      archived: { type: "boolean", description: "Include archived items." },
      sort: { type: "string", enum: ["newest", "oldest"] },
      tags: { type: "array", items: { type: "string" }, description: "Only items with these tags." },
      ids: { type: "array", items: { type: "integer" } },
      filter: { type: "object", description: "A filter expression." },
      owner: { type: ["string", "null"] },
    },
    required: ["query"],
  },
  annotations: { readOnlyHint: true },
};

const DELETE: McpToolLike = {
  name: "delete_item",
  description: "Delete one item.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  annotations: { destructiveHint: true },
};

interface Harness {
  program: Command;
  commands: Command[];
  calls: { name: string; args: Record<string, unknown> }[];
  stdout: string[];
  stderr: string[];
  /** The one result document a `--json` run printed. */
  document(): unknown;
  /** Runs the words after the program name and returns the exit code the command set. */
  run(...words: string[]): Promise<number>;
  /** Runs words commander itself refuses and returns the code of the error it threw. */
  refused(...words: string[]): Promise<unknown>;
}

interface HarnessOptions {
  tools?: McpToolLike[];
  respond?: (name: string, args: Record<string, unknown>) => McpCallResultLike | Promise<McpCallResultLike>;
  stdin?: McpInput;
  cwd?: string;
  storeOptionsAsProperties?: boolean;
  configure?: (program: Command) => void;
  mount?: (program: Command) => Command;
  generator?: Partial<Pick<CommandsFromMcpRegistryOptions<Command>, "include" | "naming" | "writeImage">>;
}

function terminalStdin(): McpInput {
  return Object.assign(Readable.from([]), { isTTY: true });
}

function demoProgram(storeOptionsAsProperties = false): Command {
  return new Command("demo")
    .storeOptionsAsProperties(storeOptionsAsProperties)
    .exitOverride()
    .configureHelp({ helpWidth: 120 })
    .configureOutput({ writeOut: () => undefined, writeErr: () => undefined })
    .option("--json", "print one JSON result document on stdout")
    .option("-q, --quiet", "print errors only");
}

function harness(options: HarnessOptions = {}): Harness {
  const calls: Harness["calls"] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const root = demoProgram(options.storeOptionsAsProperties).configureOutput({
    writeErr: (text) => stderr.push(text),
  });
  const program = options.mount?.(root) ?? root;
  options.configure?.(program);
  const commands = commandsFromMcpRegistry(
    { listTools: () => options.tools ?? [SEARCH, DELETE] },
    {
      program,
      call: async (name, args) => {
        calls.push({ name, args });
        return options.respond ? await options.respond(name, args) : { content: [{ type: "text", text: "done" }] };
      },
      stdin: options.stdin ?? terminalStdin(),
      runnerOptions: {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
        color: false,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      },
      ...options.generator,
    }
  );
  const run = async (...words: string[]): Promise<number> => {
    process.exitCode = undefined;
    await root.parseAsync(program === root ? words : [program.name(), ...words], { from: "user" });
    const code = Number(process.exitCode ?? 0);
    process.exitCode = undefined;
    return code;
  };
  return {
    program,
    commands,
    calls,
    stdout,
    stderr,
    document: () => JSON.parse(stdout.join("")) as unknown,
    run,
    refused: (...words) =>
      run(...words).then(
        () => "accepted",
        (error: unknown) => (error as { code?: unknown }).code
      ),
  };
}

function subcommand(parent: Command, name: string): Command {
  const found = parent.commands.find((command) => command.name() === name);
  if (found === undefined) {
    throw new Error(`no command ${name}`);
  }
  return found;
}

function generationCode(build: () => unknown): unknown {
  try {
    build();
  } catch (error) {
    return error instanceof McpGenerationError ? error.code : error;
  }
  return "generated";
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("commandsFromMcpRegistry: commands and options", () => {
  it.each([false, true])("preserves host option values across parses (stored as properties: %s)", async (storeOptionsAsProperties) => {
    const h = harness({ storeOptionsAsProperties });
    const filter = { price: { max: 40 } };
    h.commands[0].setOptionValue("filter", filter);
    h.commands[0].setOptionValue("tags", ["host"]);

    expect(await h.run("search-items", "--query", "first", "--tags", "cli")).toBe(0);
    expect(await h.run("search-items", "--query", "second")).toBe(0);
    expect(h.calls.map(({ args }) => args)).toEqual([
      { query: "first", filter, tags: ["cli"] },
      { query: "second", filter, tags: ["host"] },
    ]);
  });

  it("drops options parsed before a failed invocation", async () => {
    const h = harness();
    expect(await h.refused("search-items", "--query", "first", "--sort", "invalid"))
      .toBe("commander.invalidArgument");
    expect(await h.run("search-items")).toBe(2);
    expect(h.calls).toEqual([]);
  });

  it("drops options set by a failing preAction hook", async () => {
    const h = harness();
    h.commands[0].hook("preAction", (command) => {
      if (!command.opts().archived) return;
      command.setOptionValue("query", "first");
      throw new Error("test hook failed");
    });
    await expect(h.run("search-items", "--archived")).rejects.toThrow("test hook failed");
    expect(await h.run("search-items")).toBe(2);
    expect(h.calls).toEqual([]);
  });

  it("passes host strings through for JSON-valued options", async () => {
    const h = harness({ tools: [{
      ...SEARCH,
      inputSchema: { type: "object", properties: { filter: { type: ["string", "object"] } } },
    }] });
    h.commands[0].setOptionValue("filter", "null");
    expect(await h.run("search-items")).toBe(0);
    expect(h.calls[0].args).toEqual({ filter: "null" });
  });

  it("rejects a host --input option before registering commands", () => {
    const program = demoProgram().option("--input <path>");
    const build = () => commandsFromMcpRegistry({ listTools: () => [DELETE] }, {
      program,
      call: async () => ({}),
    });
    expect(generationCode(build)).toBe("CLIFN_MCP_NAME_CONFLICT");
    expect(program.commands).toEqual([]);
  });

  it.each([false, true])("keeps the effective help spellings available (nested mount: %s)", async (nested) => {
    const h = harness({
      tools: [{
        ...DELETE,
        inputSchema: { type: "object", properties: { usage: { type: "string" } }, required: ["usage"] },
      }],
      mount: nested ? (root) => root.helpOption("-h, --input").command("tools") : undefined,
      configure: (program) => { program.helpOption("-h, --usage"); },
    });
    expect(await h.refused("delete-item", "--usage")).toBe("commander.helpDisplayed");
    expect(await h.run("delete-item", "--input", '{"usage":"sample"}')).toBe(0);
    expect(h.calls).toEqual([{ name: "delete_item", args: { usage: "sample" } }]);
  });

  it.each([
    ["help", "help"],
    ["usage", "usage"],
    ["usage", "usage list"],
    ["usage", "items usage"],
  ])("reserves the help command %s against the generated path %s", (help, path) => {
    const program = demoProgram();
    if (help !== "help") program.helpCommand(`${help} [command]`);
    expect(generationCode(() => commandsFromMcpRegistry({ listTools: () => [DELETE] }, {
      program,
      naming: () => path,
      call: async () => ({}),
    }))).toBe("CLIFN_MCP_NAME_CONFLICT");
    expect(program.commands).toEqual([]);
  });

  it("keeps tool properties from overwriting command members", async () => {
    const h = harness({
      tools: [{
        ...DELETE,
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      }],
      storeOptionsAsProperties: true,
    });
    expect(h.commands[0].helpInformation()).not.toContain("--name <string>");
    expect(await h.run("delete-item", "--input", '{"name":"sample"}')).toBe(0);
    expect(h.calls).toEqual([{ name: "delete_item", args: { name: "sample" } }]);
  });

  it("adds one kebab-case command per tool and returns them", () => {
    const { program, commands } = harness();
    expect(program.commands.map((command) => command.name())).toEqual(["search-items", "delete-item"]);
    expect(commands.map((command) => command.name())).toEqual(["search-items", "delete-item"]);
    expect(subcommand(program, "search-items").description()).toBe("Search the catalogue.");
  });

  it("describes each property's option in the help text", () => {
    const help = subcommand(harness().program, "search-items").helpInformation();
    expect(help).toContain("--query <string>");
    expect(help).toContain("Words to search for. (required)");
    expect(help).toContain("--page-size <integer>");
    expect(help).toContain("Items per page. (default: 20)");
    expect(help).toContain("--min-score <number>");
    expect(help).toContain("--archived [boolean]");
    expect(help).toContain('(choices: "newest", "oldest")');
    expect(help).toContain("--tags <string>");
    expect(help).toContain("Only items with these tags. (repeatable)");
    expect(help).toContain("--filter <json>");
    expect(help).toContain("--owner <string>");
    expect(help).toContain("--input <source>");
  });

  describe("control characters from the registry", () => {
    const control = String.fromCharCode(0x9b);
    const paint = (properties: Record<string, unknown>, description = "Paint one item."): Harness =>
      harness({ tools: [{ name: "paint", description, inputSchema: { type: "object", properties } }] });

    it("are visible in the descriptions of the help text", () => {
      const h = paint(
        { tone: { type: "string", description: `The${control}tone.` }, [`json${control}`]: { type: "string" } },
        `Paint\none${control}item.`
      );
      const help = h.commands[0].helpInformation();
      expect(help).toContain("Paint\none\\x9bitem.");
      expect(help).toContain("The\\x9btone.");
      expect(help).toContain("The only way to set: json\\x9b.");
      expect(help).not.toContain(control);
    });

    it("are visible in the choices of the help text", () => {
      const help = paint({ tone: { type: "string", enum: ["dark", `red${control}`] } }).commands[0].helpInformation();
      expect(help).toContain('"dark", "red\\\\x9b"');
      expect(help).not.toContain(control);
    });

    it("are visible in the error for a value outside the choices", async () => {
      const h = paint({ tone: { type: "string", enum: ["dark", `red${control}`] } });
      expect(await h.refused("paint", "--tone", "blue")).toBe("commander.invalidArgument");
      expect(h.stderr.join("")).toContain("Allowed choices are dark, red\\x9b.");
      expect(await h.run("paint", "--tone", `red${control}`)).toBe(0);
      expect(h.calls).toEqual([{ name: "paint", args: { tone: `red${control}` } }]);
    });
  });

  it("parses each option by its schema type", async () => {
    const h = harness();
    const code = await h.run(
      "search-items",
      "--query", "red shoes",
      "--page-size", "5",
      "--min-score", "0.25",
      "--archived",
      "--sort", "oldest",
      "--tags", "sale",
      "--tags", "new",
      "--ids", "3",
      "--ids", "4",
      "--filter", '{"price":{"max":40}}',
      "--owner", "ada"
    );
    expect(code).toBe(0);
    expect(h.calls).toEqual([
      {
        name: "search_items",
        args: {
          query: "red shoes",
          pageSize: 5,
          min_score: 0.25,
          archived: true,
          sort: "oldest",
          tags: ["sale", "new"],
          ids: [3, 4],
          filter: { price: { max: 40 } },
          owner: "ada",
        },
      },
    ]);
  });

  it("takes an explicit boolean value and leaves unset options out", async () => {
    const h = harness();
    await h.run("search-items", "--query", "x", "--archived", "false");
    expect(h.calls[0].args).toEqual({ query: "x", archived: false });
  });

  it("compares numeric choices after parsing while keeping string choices exact", async () => {
    const tool: McpToolLike = {
      ...DELETE,
      inputSchema: {
        type: "object",
        properties: {
          count: { type: "integer", enum: [1] },
          ratio: { type: "number", enum: [1] },
          label: { type: "string", enum: ["1"] },
        },
      },
    };
    const h = harness({ tools: [tool] });
    expect(await h.run("delete-item", "--count", "01", "--ratio", "1.0", "--label", "1")).toBe(0);
    expect(h.calls).toEqual([{ name: tool.name, args: { count: 1, ratio: 1, label: "1" } }]);
    expect(await h.refused("delete-item", "--count", "1.0")).toBe("commander.invalidArgument");
    expect(await h.refused("delete-item", "--ratio", "2")).toBe("commander.invalidArgument");
    expect(await h.refused("delete-item", "--label", "01")).toBe("commander.invalidArgument");
  });

  it.each([
    ["an integer", ["--page-size", "five"]],
    ["a fractional integer", ["--page-size", "1.5"]],
    ["a number", ["--min-score", "high"]],
    ["a boolean", ["--archived", "maybe"]],
    ["an enum", ["--sort", "random"]],
    ["an array item", ["--ids", "x"]],
    ["JSON", ["--filter", "{price"]],
  ])("has commander refuse a value that is not %s", async (_label, words) => {
    const h = harness();
    expect(await h.refused("search-items", "--query", "x", ...words)).toBe("commander.invalidArgument");
    expect(h.calls).toEqual([]);
  });

  it.each([
    ["--archived [boolean]", 'Expected true or false, got "bad\\x9b".'],
    ["--page-size <integer>", 'Expected an integer, got "bad\\x9b".'],
    ["--min-score <number>", 'Expected a number, got "bad\\x9b".'],
    ["--sort <string>", "Allowed choices are newest, oldest."],
    ["--ids <integer>", 'Expected an integer, got "bad\\x9b".'],
  ])("makes control characters in a refused argument to %s visible", async (flags, detail) => {
    const h = harness();
    const [flag] = flags.split(" ");
    const value = `bad${String.fromCharCode(0x9b)}`;
    const message = `error: option '${flags}' argument 'bad\\x9b' is invalid. ${detail}`;
    await expect(h.run("search-items", "--query", "x", flag, value)).rejects.toMatchObject({
      code: "commander.invalidArgument",
      exitCode: 1,
      message,
    });
    expect(h.stderr.join("")).toBe(`${message}\n`);
    expect(h.calls).toEqual([]);
  });

  it("escapes refusals when the command inherits a getter-only error method", async () => {
    class HostCommand extends Command {}
    Object.defineProperty(HostCommand.prototype, "error", { get: () => Command.prototype.error });
    const h = harness({
      configure(program) {
        program.createCommand = (name) => new HostCommand(name);
      },
    });
    const value = `bad${String.fromCharCode(0x9b)}`;
    expect(await h.refused("search-items", "--query", "x", "--sort", value)).toBe("commander.invalidArgument");
    expect(h.stderr.join("")).toContain("argument 'bad\\x9b' is invalid.");
  });

  it.each([[[]], [["--filter", "{}"]]])("keeps malformed JSON flag values out of the error with extra flags %j", async (extra) => {
    const h = harness();
    const value = '{"token":"test-secret-value"';
    const run = h.run("search-items", "--query", "x", "--filter", value, ...extra);
    await expect(run).rejects.toMatchObject({
      code: "commander.invalidArgument",
      message: "Expected a JSON value for --filter.",
    });
    expect(h.stderr.join("")).toBe("Expected a JSON value for --filter.\n");
    expect(h.calls).toEqual([]);
  });

  it("retains the last valid JSON value and clears failed parses between invocations", async () => {
    const h = harness();
    expect(await h.refused("search-items", "--query", "x", "--filter", "{}", "--filter", "{price"))
      .toBe("commander.invalidArgument");
    expect(await h.run("search-items", "--query", "x", "--filter", "{}", "--filter", '{"price":2}')).toBe(0);
    expect(h.calls).toEqual([{ name: "search_items", args: { query: "x", filter: { price: 2 } } }]);
  });

  it.each([[[]], [["--filter", "{}"]]])("keeps JSON null as the last value after extra flags %j", async (extra) => {
    const h = harness();
    expect(await h.run("search-items", "--query", "x", ...extra, "--filter", "null")).toBe(0);
    expect(h.calls).toEqual([{ name: "search_items", args: { query: "x", filter: null } }]);
  });

  it.each([
    ["valid", '{"price":2}', { price: 2 }],
    ["malformed", '{"token":"test-hidden-value"', undefined],
  ] as const)("validates %s JSON implied by a host option", async (_label, text, filter) => {
    const h = harness();
    h.commands[0].addOption(new Option("--basic").implies({ filter: text }));
    const result = h.run("search-items", "--query", "x", "--basic");
    if (filter === undefined) {
      await expect(result).rejects.toMatchObject({
        code: "commander.invalidArgument",
        message: "Expected a JSON value for --filter.",
      });
      expect(h.stderr.join("")).toBe("Expected a JSON value for --filter.\n");
      expect(h.calls).toEqual([]);
    } else {
      await expect(result).resolves.toBe(0);
      expect(h.calls).toEqual([{ name: "search_items", args: { query: "x", filter } }]);
    }
  });

  it.each([
    ["an object", { price: 2 }],
    ["a one-element list", [2]],
    ["a list with several elements", [2, 3]],
  ] as const)("passes %s implied for a JSON option through to the tool", async (_label, filter) => {
    const h = harness();
    h.commands[0].addOption(new Option("--basic").implies({ filter }));

    expect(await h.run("search-items", "--query", "x", "--basic")).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].args.filter).toBe(filter);
  });

  it("refuses malformed JSON flag text even when a host option implies a value", async () => {
    const h = harness();
    h.commands[0].addOption(new Option("--basic").implies({ filter: { price: 2 } }));

    await expect(h.run("search-items", "--query", "x", "--basic", "--filter", "{price")).rejects.toMatchObject({
      code: "commander.invalidArgument",
      message: "Expected a JSON value for --filter.",
    });
    expect(h.stderr.join("")).toBe("Expected a JSON value for --filter.\n");
    expect(h.calls).toEqual([]);
  });

  it("does not keep a repeatable option's items from an earlier run", async () => {
    const h = harness();
    await h.run("search-items", "--query", "a", "--tags", "one");
    await h.run("search-items", "--query", "b", "--tags", "two");
    await h.run("search-items", "--query", "c");
    expect(h.calls.map((call) => call.args)).toEqual([
      { query: "a", tags: ["one"] },
      { query: "b", tags: ["two"] },
      { query: "c" },
    ]);
  });

  it("refuses a run without a required option, as a usage error", async () => {
    const h = harness();
    expect(await h.run("search-items", "--page-size", "5", "--json")).toBe(2);
    expect(h.document()).toEqual({
      ok: false,
      error: { code: "CLIFN_MCP_MISSING_OPTION", message: "Missing required --query." },
    });
    expect(h.calls).toEqual([]);

    const text = harness();
    expect(await text.run("delete-item")).toBe(2);
    expect(text.stderr.join("")).toContain("Missing required --id.");
    expect(text.stdout).toEqual([]);
  });

  it("refuses operands", async () => {
    const h = harness();
    expect(await h.run("delete-item", "item-1", "--id", "item-1", "--json")).toBe(2);
    expect(h.document()).toEqual({
      ok: false,
      error: {
        code: "CLIFN_MCP_UNEXPECTED_ARGUMENT",
        message: "delete-item takes no arguments: pass values with its options or --input.",
      },
    });
    expect(h.calls).toEqual([]);
  });

  it("leaves a property whose flag is taken to --input", async () => {
    const tool: McpToolLike = {
      name: "export_report",
      inputSchema: {
        type: "object",
        properties: {
          json: { type: "boolean" },
          input: { type: "string" },
          no_cache: { type: "boolean" },
          profile: { type: "string" },
          "a-1": { type: "string" },
          a1: { type: "string" },
          format: { type: "string" },
        },
        required: ["input", "format"],
      },
    };
    const h = harness({ tools: [tool], configure: (program) => program.option("--profile <name>", "settings profile") });
    const help = subcommand(h.program, "export-report").helpInformation();
    expect(help).toContain("--format <string>");
    expect(help).toContain("--a-1 <string>");
    expect(help).not.toContain("--a1");
    expect(help).not.toContain("--no-cache");
    expect(help).toContain("The only way to set: json, input, no_cache, profile, a1.");

    expect(await h.run("export-report", "--format", "csv", "--json")).toBe(2);
    expect(h.document()).toEqual({
      ok: false,
      error: { code: "CLIFN_MCP_MISSING_OPTION", message: "Pass input with --input." },
    });
    h.stdout.length = 0;
    expect(await h.run("export-report", "--input", '{"input":"q3","format":"csv","json":true}')).toBe(0);
    expect(h.calls).toEqual([{ name: "export_report", args: { input: "q3", format: "csv", json: true } }]);
  });
});

describe("commandsFromMcpRegistry: --input", () => {
  it("lets explicit input or flags override host defaults", async () => {
    const h = harness();
    h.commands[0].setOptionValue("tags", ["host"]);
    h.commands[0].setOptionValue("input", '{"query":"default"}');

    expect(await h.run("search-items", "--input", '{"query":"whole"}')).toBe(0);
    expect(await h.run("search-items", "--query", "flag")).toBe(0);
    expect(await h.run("search-items")).toBe(0);
    expect(h.calls.map(({ args }) => args)).toEqual([
      { query: "whole" },
      { query: "flag", tags: ["host"] },
      { query: "default" },
    ]);
  });

  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "clifn-mcp-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("takes the whole argument object as inline JSON, from a file or from stdin", async () => {
    writeFileSync(join(directory, "args.json"), '\uFEFF{"id":"from-file"}');
    const h = harness({ cwd: directory, stdin: Readable.from([Buffer.from('{"id":'), Buffer.from('"from-stdin"}')]) });
    expect(await h.run("delete-item", "--input", '{"id":"inline"}')).toBe(0);
    expect(await h.run("delete-item", "--input", "@args.json")).toBe(0);
    expect(await h.run("delete-item", "--input", "-")).toBe(0);
    expect(h.calls.map((call) => call.args)).toEqual([{ id: "inline" }, { id: "from-file" }, { id: "from-stdin" }]);
  });

  it("does not check required options when --input is given", async () => {
    const h = harness();
    expect(await h.run("search-items", "--input", "{}")).toBe(0);
    expect(h.calls).toEqual([{ name: "search_items", args: {} }]);
  });

  it.each([
    ["JSON that does not parse", '{"token":"test-secret-value"', "--input value is not valid JSON"],
    ["a JSON array", "[1]", "--input must be one JSON object"],
    ["a JSON scalar", "3", "--input must be one JSON object"],
    ["a missing file", "@missing.json", "Cannot read --input @missing.json (ENOENT)"],
    ["an empty stdin", "-", "stdin does not contain one valid JSON document"],
  ])("refuses %s without calling the tool", async (_label, source, message) => {
    const h = harness({ cwd: directory, stdin: Readable.from([]) });
    expect(await h.run("delete-item", "--input", source, "--json")).toBe(2);
    expect(h.document()).toEqual({ ok: false, error: { code: "CLIFN_MCP_INVALID_INPUT", message } });
    expect(h.stdout.join("")).not.toContain("test-secret-value");
    expect(h.calls).toEqual([]);
  });

  it("refuses --input together with another option", async () => {
    const h = harness();
    expect(await h.run("search-items", "--input", '{"query":"x"}', "--page-size", "2", "--tags", "a", "--json")).toBe(2);
    expect(h.document()).toEqual({
      ok: false,
      error: {
        code: "CLIFN_MCP_INPUT_CONFLICT",
        message: "--input supplies every argument, so it cannot be combined with --page-size, --tags.",
      },
    });
    expect(h.calls).toEqual([]);
  });
});

describe("commandsFromMcpRegistry: results", () => {
  const structured: McpCallResultLike = {
    content: [{ type: "text", text: '{"id":"item-1","count":2}' }],
    structuredContent: { id: "item-1", count: 2 },
  };

  it("prints structuredContent as the JSON document's data", async () => {
    const h = harness({ respond: () => structured });
    expect(await h.run("delete-item", "--id", "item-1", "--json")).toBe(0);
    expect(h.stdout.join("")).toBe('{"ok":true,"data":{"id":"item-1","count":2}}\n');
  });

  it("prints the joined text when there is no structuredContent", async () => {
    const respond = (): McpCallResultLike => ({
      content: [
        { type: "text", text: "first" },
        { type: "resource_link" },
        { type: "text", text: "second" },
      ],
    });
    const json = harness({ respond });
    await json.run("delete-item", "--id", "item-1", "--json");
    expect(json.document()).toEqual({ ok: true, data: "first\nsecond" });

    const text = harness({ respond });
    expect(await text.run("delete-item", "--id", "item-1")).toBe(0);
    expect(text.stdout.join("")).toBe("first\nsecond\n");
  });

  it("prints structuredContent as fields in text mode", async () => {
    const h = harness({ respond: () => structured });
    await h.run("delete-item", "--id", "item-1");
    expect(h.stdout.join("")).toBe("id: item-1\ncount: 2\n");
  });

  it("makes control characters in a tool's text visible, keeping its line breaks", async () => {
    const h = harness({ respond: () => ({ content: [{ type: "text", text: "line one\r\n\u001b[31mline\ttwo" }] }) });
    await h.run("delete-item", "--id", "item-1");
    expect(h.stdout.join("")).toBe("line one\n\\x1b[31mline\ttwo\n");
  });

  it("turns an isError result into a failing run with the text as the message", async () => {
    const respond = (): McpCallResultLike => ({
      content: [{ type: "text", text: "Item item-9 does not exist." }],
      structuredContent: { ignored: true },
      isError: true,
    });
    const json = harness({ respond });
    expect(await json.run("delete-item", "--id", "item-9", "--json")).toBe(1);
    expect(json.document()).toEqual({
      ok: false,
      error: { code: "CLIFN_MCP_TOOL_ERROR", message: "Item item-9 does not exist." },
    });

    const text = harness({ respond });
    expect(await text.run("delete-item", "--id", "item-9")).toBe(1);
    expect(text.stderr.join("")).toContain("Item item-9 does not exist.");
    expect(text.stdout).toEqual([]);
  });

  it("names the tool when an isError result has no text", async () => {
    const h = harness({ respond: () => ({ isError: true }) });
    expect(await h.run("delete-item", "--id", "item-9", "--json")).toBe(1);
    expect(h.document()).toEqual({
      ok: false,
      error: { code: "CLIFN_MCP_TOOL_ERROR", message: "delete_item reported an error" },
    });
  });

  it("reports a call that throws or returns no result as a failure", async () => {
    const thrown = harness({
      respond: () => {
        throw new Error("registry unavailable");
      },
    });
    expect(await thrown.run("delete-item", "--id", "item-1", "--json")).toBe(1);
    expect(thrown.document()).toEqual({
      ok: false,
      error: { code: "CLIFN_RUNNER_FAILED", message: "registry unavailable" },
    });

    const empty = harness({ respond: () => undefined as unknown as McpCallResultLike });
    expect(await empty.run("delete-item", "--id", "item-1", "--json")).toBe(1);
    expect(empty.document()).toEqual({
      ok: false,
      error: { code: "CLIFN_MCP_INVALID_RESULT", message: "delete_item returned no result object" },
    });
  });

  it.each<[string, McpCallResultLike | undefined, string]>([
    ["an isError result without text", { isError: true }, "reported an error"],
    ["no result object", undefined, "returned no result object"],
  ])("makes control characters in the tool name visible for %s", async (_case, result, message) => {
    const name = `delete${String.fromCharCode(27)}[31m_item`;
    const h = harness({
      tools: [{ ...DELETE, name }],
      generator: { naming: () => "delete-item" },
      respond: () => result as McpCallResultLike,
    });
    expect(await h.run("delete-item", "--id", "item-1")).toBe(1);
    expect(h.stderr.join("")).toContain(`delete\\x1b[31m_item ${message}`);
    expect(h.stderr.join("")).not.toContain(name);
    expect(await h.run("delete-item", "--id", "item-1", "--json")).toBe(1);
    expect(h.document()).toMatchObject({ ok: false, error: { message: `${name} ${message}` } });
  });

  it("makes control characters in a thrown error visible in text mode only", async () => {
    const message = `line one\n${String.fromCharCode(27)}[31mline two`;
    const respond = (): never => {
      throw Object.assign(new Error(message), { code: "REGISTRY_DOWN", exitCode: 7 });
    };
    const text = harness({ respond });
    expect(await text.run("delete-item", "--id", "item-1")).toBe(7);
    expect(text.stderr.join("")).toBe("[x] line one\n\\x1b[31mline two\n");

    const json = harness({ respond });
    expect(await json.run("delete-item", "--id", "item-1", "--json")).toBe(7);
    expect(json.document()).toEqual({ ok: false, error: { code: "REGISTRY_DOWN", message } });
  });

  it.each([
    [`down\n${String.fromCharCode(27)}[31mnow`, "down\n\\x1b[31mnow"],
    ["CLIFN_CREDENTIAL_STORE_BUSY", "The credential store is locked by another writer; try again when it has finished."],
  ])("uses the runner's classified message for a thrown object (%j)", async (message, shown) => {
    let reads = 0;
    const failure = {
      get message() {
        reads += 1;
        return message;
      },
      exitCode: 7,
    };
    const h = harness({ respond: () => { throw failure; } });
    expect(await h.run("delete-item", "--id", "item-1")).toBe(7);
    expect(reads).toBe(1);
    expect(h.stderr.join("")).toBe(`[x] ${shown}\n`);
  });

  it("uses the error name when its message cannot be read", async () => {
    const respond = (): never => {
      throw Object.defineProperty(Object.assign(new Error(), { code: "REGISTRY_DOWN", exitCode: 7 }), "message", {
        get: () => {
          throw new Error(String.fromCharCode(27));
        },
      });
    };
    const text = harness({ respond });
    expect(await text.run("delete-item", "--id", "item-1")).toBe(7);
    expect(text.stderr.join("")).toBe("[x] Error\n");

    const json = harness({ respond });
    expect(await json.run("delete-item", "--id", "item-1", "--json")).toBe(7);
    expect(json.document()).toMatchObject({ ok: false, error: { code: "REGISTRY_DOWN" } });
  });

  const withImages = (): McpCallResultLike => ({
    content: [
      { type: "text", text: "Two charts." },
      { type: "image", data: "Zmlyc3Q=", mimeType: "image/png" },
      { type: "image", data: "c2Vjb25k" },
    ],
  });

  it("skips images by default and says how many", async () => {
    const json = harness({ respond: withImages });
    expect(await json.run("delete-item", "--id", "item-1", "--json")).toBe(0);
    expect(json.document()).toEqual({
      ok: true,
      data: "Two charts.",
      diagnostics: [
        {
          code: "CLIFN_MCP_IMAGES_SKIPPED",
          severity: "warning",
          message: "Skipped 2 images: this command does not save images.",
          details: { count: 2 },
        },
      ],
    });

    const text = harness({ respond: withImages });
    await text.run("delete-item", "--id", "item-1");
    expect(text.stdout.join("")).toBe("Two charts.\n");
    expect(text.stderr.join("")).toBe("Skipped 2 images: this command does not save images.\n");

    const quiet = harness({ respond: withImages });
    await quiet.run("delete-item", "--id", "item-1", "--quiet");
    expect(quiet.stderr).toEqual([]);
  });

  it("hands each image to writeImage and reports where it went", async () => {
    const written: unknown[] = [];
    const h = harness({
      respond: withImages,
      generator: {
        writeImage: async (image, tool) => {
          written.push({ ...image, tool: tool.name });
          return `out/chart-${image.index}.png`;
        },
      },
    });
    expect(await h.run("delete-item", "--id", "item-1", "--json")).toBe(0);
    expect(written).toEqual([
      { data: "Zmlyc3Q=", mimeType: "image/png", index: 0, tool: "delete_item" },
      { data: "c2Vjb25k", mimeType: "application/octet-stream", index: 1, tool: "delete_item" },
    ]);
    expect(h.document()).toEqual({
      ok: true,
      data: "Two charts.",
      diagnostics: [
        { code: "CLIFN_MCP_IMAGE_WRITTEN", severity: "info", message: "Image 1 written to out/chart-0.png", path: "out/chart-0.png" },
        { code: "CLIFN_MCP_IMAGE_WRITTEN", severity: "info", message: "Image 2 written to out/chart-1.png", path: "out/chart-1.png" },
      ],
    });
  });
});

describe("commandsFromMcpRegistry: include and naming", () => {
  it("exposes only the tools include accepts", () => {
    const { program } = harness({ generator: { include: (tool) => tool.annotations?.destructiveHint !== true } });
    expect(program.commands.map((command) => command.name())).toEqual(["search-items"]);
  });

  it("nests commands under the groups a naming hook asks for", async () => {
    const h = harness({ generator: { naming: (tool) => tool.name.replace("_", " ").replaceAll("_", "-") } });
    expect(h.program.commands.map((command) => command.name())).toEqual(["search", "delete"]);
    expect(subcommand(h.program, "search").description()).toBe("search commands");
    expect(h.commands.map((command) => command.name())).toEqual(["items", "item"]);

    expect(await h.run("delete", "item", "--id", "item-1")).toBe(0);
    expect(h.calls).toEqual([{ name: "delete_item", args: { id: "item-1" } }]);
  });

  it("shares one group between tools", () => {
    const { program } = harness({ generator: { naming: (tool) => `items ${tool.name.split("_")[0]}` } });
    expect(program.commands.map((command) => command.name())).toEqual(["items"]);
    expect(subcommand(program, "items").commands.map((command) => command.name())).toEqual(["search", "delete"]);
  });

  it.each([
    ["two tools with one command name", () => "same", undefined, "CLIFN_MCP_NAME_CONFLICT"],
    ["a command the program already has", undefined, "delete-item", "CLIFN_MCP_NAME_CONFLICT"],
    [
      "a name that is both a command and a group",
      (tool: McpToolLike) => (tool.name === "search_items" ? "items" : "items delete"),
      undefined,
      "CLIFN_MCP_NAME_CONFLICT",
    ],
    ["a name that is not lowercase words", () => "Search Items", undefined, "CLIFN_MCP_INVALID_TOOL"],
    ["an empty name", () => " ", undefined, "CLIFN_MCP_INVALID_TOOL"],
  ])("refuses %s and adds nothing", (_label, naming, existing, code) => {
    const program = demoProgram();
    if (existing !== undefined) {
      program.command(existing);
    }
    const before = program.commands.length;
    const build = (): unknown =>
      commandsFromMcpRegistry(
        { listTools: () => [SEARCH, DELETE] },
        { program, call: async () => ({}), ...(naming === undefined ? {} : { naming }) }
      );
    expect(generationCode(build)).toBe(code);
    expect(program.commands.length).toBe(before);
  });

  it("refuses a tool without a name or an input schema", () => {
    const build = (tool: unknown) => (): unknown =>
      commandsFromMcpRegistry({ listTools: () => [tool as McpToolLike] }, { program: demoProgram(), call: async () => ({}) });
    expect(generationCode(build({ inputSchema: { type: "object" } }))).toBe("CLIFN_MCP_INVALID_TOOL");
    expect(generationCode(build({ name: "broken" }))).toBe("CLIFN_MCP_INVALID_TOOL");
  });
});
