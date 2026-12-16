import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { Command, Option } from "commander";

import { fromCommander, renderCompletion } from "../src/completion.js";
import {
  commandsFromOpenApi,
  MAX_PROBLEM_DETAIL_LENGTH,
  OpenApiCommandError,
  OpenApiGenerationError,
  type OpenApiBodyInput,
  type OpenApiCallInput,
  type OpenApiCallResponse,
  type OpenApiErrorCode,
} from "../src/openapi/index.js";
import type { RunnerOptions } from "../src/runner.js";
import { resolveRunnerOptions } from "../src/terminal.js";

const fixturePath = (name: string): string =>
  fileURLToPath(new URL(`../src/openapi/__fixtures__/${name}`, import.meta.url));

function loadSpec(): Record<string, any> {
  return JSON.parse(readFileSync(fixturePath("spec.json"), "utf8")) as Record<string, any>;
}

const INCLUDE = ["Items", "listUsers", "getUser", "updateUser"];

interface Harness {
  program: Command;
  calls: { operationId: string; input: OpenApiCallInput }[];
  stdout: string[];
  stderr: string[];
  /** Runs the words after the program name and returns the exit code the command set. */
  run(...words: string[]): Promise<number>;
}

interface HarnessOptions {
  respond?: (operationId: string, input: OpenApiCallInput) => OpenApiCallResponse | Promise<OpenApiCallResponse>;
  stdin?: OpenApiBodyInput;
  cwd?: string;
  spec?: unknown;
  include?: string[];
  paging?: Parameters<typeof commandsFromOpenApi>[1]["paging"];
  runnerOptions?: RunnerOptions;
  /** Build the host with commander's allowExcessArguments(false), as the cliFn starter does. */
  strictExcess?: boolean;
  /** Build the host with commander's storeOptionsAsProperties(), which subcommands inherit. */
  storeAsProperties?: boolean;
  /** Build the host from ResettingCommand, which resets each command's state before a parse as commander 13+ does. */
  resetBeforeParse?: boolean;
}

/**
 * commander 13 and later (`_prepareForParse`): the first parse saves each command's option values and sources, and every
 * later parse of the program, and every dispatch to a subcommand, restores them and clears its operands before the
 * command parses. commander 12, which the package tests with, does neither, so this subclass does it.
 */
class ResettingCommand extends Command {
  private saved: { values: Record<string, unknown>; sources: Record<string, unknown> } | undefined;

  override createCommand(name?: string): Command {
    return new ResettingCommand(name);
  }

  prepareForParse(): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- commander's private parse state.
    const fields = this as any;
    if (this.saved === undefined) {
      this.saved = { values: { ...fields._optionValues }, sources: { ...fields._optionValueSources } };
      return;
    }
    fields._optionValues = { ...this.saved.values };
    fields._optionValueSources = { ...this.saved.sources };
    fields.args = [];
    fields.processedArgs = [];
  }

  override parseAsync(...rest: Parameters<Command["parseAsync"]>): ReturnType<Command["parseAsync"]> {
    this.prepareForParse();
    return super.parseAsync(...rest);
  }

  _dispatchSubcommand(name: string, operands: string[], unknown: string[]): unknown {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- commander's private dispatch.
    const base = Command.prototype as any;
    const subcommand: unknown = base._findCommand.call(this, name);
    if (subcommand instanceof ResettingCommand) {
      subcommand.prepareForParse();
    }
    return base._dispatchSubcommand.call(this, name, operands, unknown);
  }
}

function terminalStdin(): OpenApiBodyInput {
  return Object.assign(Readable.from([]), { isTTY: true });
}

function harness(options: HarnessOptions = {}): Harness {
  const calls: Harness["calls"] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = options.resetBeforeParse ? new ResettingCommand("demo") : new Command("demo");
  if (options.storeAsProperties) {
    program.storeOptionsAsProperties();
  }
  program
    .exitOverride()
    .configureHelp({ helpWidth: 100 })
    .configureOutput({ writeOut: () => undefined, writeErr: () => undefined })
    .option("--json", "print one JSON result document on stdout")
    .option("-q, --quiet", "print errors only");
  if (options.strictExcess) {
    program.allowExcessArguments(false);
  }
  commandsFromOpenApi(options.spec ?? loadSpec(), {
    program,
    include: options.include ?? INCLUDE,
    paging: options.paging,
    call: async (operationId, input) => {
      calls.push({ operationId, input });
      return options.respond ? await options.respond(operationId, input) : { status: 200, data: { ok: operationId } };
    },
    stdin: options.stdin ?? terminalStdin(),
    runnerOptions: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...options.runnerOptions,
    },
  });
  return {
    program,
    calls,
    stdout,
    stderr,
    async run(...words) {
      process.exitCode = undefined;
      await program.parseAsync(words, { from: "user" });
      const code = Number(process.exitCode ?? 0);
      process.exitCode = undefined;
      return code;
    },
  };
}

function commandPaths(command: Command, prefix: string[] = []): string[][] {
  return command.commands.flatMap((sub) => [[...prefix, sub.name()], ...commandPaths(sub, [...prefix, sub.name()])]);
}

function findCommand(program: Command, path: string[]): Command {
  let current = program;
  for (const name of path) {
    const next = current.commands.find((command) => command.name() === name);
    if (next === undefined) {
      throw new Error(`no command ${path.join(" ")}`);
    }
    current = next;
  }
  return current;
}

function helpTranscript(program: Command): string {
  const sections = [`$ demo --help\n${program.helpInformation()}`];
  for (const path of commandPaths(program)) {
    sections.push(`$ demo ${path.join(" ")} --help\n${findCommand(program, path).helpInformation()}`);
  }
  return sections.join("\n");
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("commandsFromOpenApi: command tree", () => {
  it("matches the golden command tree and help text", () => {
    const { program } = harness();
    expect(commandPaths(program).map((path) => path.join(" "))).toEqual([
      "items",
      "items list",
      "items create",
      "items search",
      "items get",
      "items update",
      "users",
      "users list",
      "users get",
      "users update",
    ]);
    const golden = fixturePath("help.golden.txt");
    const transcript = helpTranscript(program);
    if (process.env.UPDATE_OPENAPI_GOLDEN === "1") {
      writeFileSync(golden, transcript);
    }
    // A Windows checkout may turn the golden's line endings into CRLF.
    expect(transcript).toBe(readFileSync(golden, "utf8").replace(/\r\n/g, "\n"));
  });

  it.each(["\r\n", "\r", "\u2028", "\u2029"])("takes the first help line at %j", (separator) => {
    const spec = loadSpec();
    spec.tags[0].description = `Manage items   ${separator}Longer group description`;
    spec.paths["/items"].get.summary = `List items   ${separator}Longer command description`;
    const { program } = harness({ spec, include: ["listItems"] });
    expect(findCommand(program, ["items"]).description()).toBe("Manage items");
    expect(findCommand(program, ["items", "list"]).description()).toBe("List items");
  });

  it("exposes nothing that include does not list, and returns the groups it added", () => {
    const program = new Command("demo");
    const groups = commandsFromOpenApi(loadSpec(), { program, include: ["getUser"], call: () => ({ status: 200 }) });
    expect(groups.map((group) => group.name())).toEqual(["users"]);
    expect(commandPaths(program).map((path) => path.join(" "))).toEqual(["users", "users get"]);
    const empty = new Command("demo");
    expect(commandsFromOpenApi(loadSpec(), { program: empty, include: [], call: () => ({ status: 200 }) })).toEqual([]);
    // With nothing generated, the program's parses are left as they were: no parse boundary is added.
    expect([Object.hasOwn(empty, "parse"), Object.hasOwn(empty, "parseAsync")]).toEqual([false, false]);
    expect([Object.hasOwn(program, "parse"), Object.hasOwn(program, "parseAsync")]).toEqual([true, true]);
  });

  it("uses a host-supplied verb from naming", () => {
    const program = new Command("demo");
    commandsFromOpenApi(loadSpec(), {
      program,
      include: ["searchItems", "getUser"],
      naming: { searchItems: "find", getUser: "show" },
      call: () => ({ status: 200 }),
    });
    expect(commandPaths(program).map((path) => path.join(" "))).toEqual(["items", "items find", "users", "users show"]);
  });

  it("lists the generated commands and their flags in completion (CLI-15)", () => {
    const { program } = harness();
    const spec = fromCommander(program);
    const items = spec.commands.find((command) => command.name === "items");
    expect(spec.commands.map((command) => command.name)).toEqual(["items", "users"]);
    expect(items?.commands?.map((command) => command.name)).toEqual(["list", "create", "search", "get", "update"]);
    const list = items?.commands?.find((command) => command.name === "list");
    expect(list?.options).toContainEqual(expect.objectContaining({ long: "--status", choices: ["open", "closed"] }));
    const { script, skipped } = renderCompletion(spec, "bash");
    expect(skipped).toEqual([]);
    expect(script).toContain("items");
    expect(script).toContain("search");
  });

  it("never selects, groups or dispatches an operation by an operationId or tags it only inherits", async () => {
    const items = (program: Command) => program.commands.find((command) => command.name() === "items");
    const expectHidden = (spec: Record<string, any>) => {
      const call = vi.fn(() => ({ status: 200 }));
      const byId = new Command("demo");
      expect(() => commandsFromOpenApi(spec, { program: byId, include: ["listItems"], call })).toThrow(
        expect.objectContaining({ code: "CLIFN_OPENAPI_UNKNOWN_INCLUDE" })
      );
      expect(byId.commands).toEqual([]);
      const byTag = new Command("demo");
      commandsFromOpenApi(spec, { program: byTag, include: ["Items"], call });
      expect(items(byTag)?.commands.map((command) => command.name())).toEqual(["create", "search", "get", "update"]);
      expect(call).not.toHaveBeenCalled();
    };
    // The operation's ID and tags are on its prototype only.
    const inherited = loadSpec();
    const { operationId, tags, ...rest } = inherited.paths["/items"].get;
    inherited.paths["/items"].get = Object.setPrototypeOf(rest, { operationId, tags });
    expectHidden(inherited);
    // Or on every object's prototype.
    const bare = loadSpec();
    delete bare.paths["/items"].get.operationId;
    delete bare.paths["/items"].get.tags;
    const prototype = Object.prototype as { operationId?: unknown; tags?: unknown };
    for (const [key, value] of [["operationId", "listItems"], ["tags", ["Items"]]] as const) {
      Object.defineProperty(prototype, key, { configurable: true, writable: true, value });
    }
    try {
      expectHidden(bare);
    } finally {
      delete prototype.operationId;
      delete prototype.tags;
    }
  });
});

describe("commandsFromOpenApi: calls", () => {
  it("sends each verb's operation ID, path parameters, typed query and body", async () => {
    const h = harness();
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(await h.run("items", "list", "--status", "closed", "--limit", "5", "--json")).toBe(0);
    expect(await h.run("items", "search", "--q", "lamp", "--archived", "true", "--min-score", "0.5", "--json")).toBe(0);
    expect(await h.run("items", "get", "it-7", "--json")).toBe(0);
    expect(await h.run("items", "create", "--data", '{"name":"Lamp"}', "--json")).toBe(0);
    expect(await h.run("items", "update", "it-7", "--data", '{"name":"Desk lamp"}', "--json")).toBe(0);
    expect(await h.run("users", "list", "--page-size", "3", "--json")).toBe(0);
    expect(await h.run("users", "update", "u-1", "--json")).toBe(0);

    expect(h.calls).toEqual([
      { operationId: "listItems", input: { params: {}, query: { status: "open", limit: 20 }, body: undefined } },
      { operationId: "listItems", input: { params: {}, query: { status: "closed", limit: 5 }, body: undefined } },
      {
        operationId: "searchItems",
        input: { params: {}, query: { q: "lamp", archived: true, minScore: 0.5 }, body: undefined },
      },
      { operationId: "getItem", input: { params: { itemId: "it-7" }, query: {}, body: undefined } },
      { operationId: "createItem", input: { params: {}, query: {}, body: { name: "Lamp" } } },
      { operationId: "updateItem", input: { params: { itemId: "it-7" }, query: {}, body: { name: "Desk lamp" } } },
      { operationId: "listUsers", input: { params: {}, query: { pageSize: 3 }, body: undefined } },
      // An optional body that is not given is left out; stdin is not read for it.
      { operationId: "updateUser", input: { params: { userId: "u-1" }, query: {}, body: undefined } },
    ]);
    expect(h.stdout[0]).toBe('{"ok":true,"data":{"ok":"listItems"}}\n');
    expect(h.stdout).toHaveLength(8);
  });

  it("reads --data @file relative to the working directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clifn-openapi-"));
    try {
      writeFileSync(join(dir, "item.json"), '﻿{"name":"From file"}\n');
      const h = harness({ cwd: dir });
      expect(await h.run("items", "create", "--data", "@item.json", "--json")).toBe(0);
      expect(h.calls[0].input.body).toEqual({ name: "From file" });

      expect(await h.run("items", "create", "--data", "@missing.json", "--json")).toBe(2);
      expect(JSON.parse(h.stdout[1])).toEqual({
        ok: false,
        error: { code: "CLIFN_OPENAPI_INVALID_DATA", message: "Cannot read --data @missing.json (ENOENT)" },
      });
      expect(h.calls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a required body from stdin when --data is not given, and from --data -", async () => {
    const piped = harness({ stdin: Readable.from(['{"name":', '"Piped"}']) });
    expect(await piped.run("items", "create", "--json")).toBe(0);
    expect(piped.calls[0].input.body).toEqual({ name: "Piped" });

    const dash = harness({ stdin: Object.assign(Readable.from(['{"name":"Dash"}']), { isTTY: true }) });
    expect(await dash.run("users", "update", "u-1", "--data", "-", "--json")).toBe(0);
    expect(dash.calls[0].input).toEqual({ params: { userId: "u-1" }, query: {}, body: { name: "Dash" } });
  });

  it("fails a required body that is missing or not JSON before calling", async () => {
    const h = harness();
    expect(await h.run("items", "create", "--json")).toBe(2);
    expect(JSON.parse(h.stdout[0]).error.code).toBe("CLIFN_OPENAPI_MISSING_DATA");
    expect(await h.run("items", "create", "--data", "{name}", "--json")).toBe(2);
    expect(JSON.parse(h.stdout[1]).error.code).toBe("CLIFN_OPENAPI_INVALID_DATA");
    const empty = harness({ stdin: Readable.from([" \n"]) });
    expect(await empty.run("items", "create", "--json")).toBe(2);
    expect(JSON.parse(empty.stdout[0]).error.code).toBe("CLIFN_OPENAPI_INVALID_DATA");
    expect([...h.calls, ...empty.calls]).toEqual([]);
  });

  it("exits 2 for a missing or invalid body in text mode too, without calling", async () => {
    const h = harness();
    expect(await h.run("items", "create")).toBe(2);
    expect(await h.run("items", "create", "--data", "{name}")).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.stdout).toEqual([]);
    expect(h.stderr.join("")).toMatch(/needs a JSON body[\s\S]*--data is not valid JSON/);
  });

  it("rejects flag values outside their type or enum as usage errors", async () => {
    const h = harness();
    await expect(h.run("items", "list", "--limit", "2.5")).rejects.toThrow(/Expected an integer/);
    await expect(h.run("items", "list", "--status", "lost")).rejects.toThrow(/Allowed choices are open, closed/);
    await expect(h.run("items", "search", "--q", "x", "--min-score", "many")).rejects.toThrow(/Expected a number/);
    expect(h.calls).toEqual([]);
  });

  it("decides a missing required query flag in the action, after extra operands, in both modes, without calling", async () => {
    // Fresh programs throughout: commander keeps option values from an earlier parse of the same program.
    const extra = harness();
    expect(await extra.run("items", "search", "extra", "--json")).toBe(2);
    expect(extra.stdout.map((line) => JSON.parse(line).error.code)).toEqual(["CLIFN_OPENAPI_UNEXPECTED_ARGUMENT"]);
    const missing = harness();
    expect(await missing.run("items", "search", "--json")).toBe(2);
    expect(missing.stdout.map((line) => JSON.parse(line))).toEqual([
      { ok: false, error: { code: "CLIFN_OPENAPI_MISSING_QUERY", message: "items search needs --q <string>." } },
    ]);
    const text = harness();
    expect(await text.run("items", "search")).toBe(2);
    expect(text.stdout).toEqual([]);
    expect(text.stderr.join("")).toMatch(/items search needs --q <string>/);
    expect([...extra.calls, ...missing.calls, ...text.calls]).toEqual([]);

    const given = harness();
    expect(await given.run("items", "search", "--q", "x", "--json")).toBe(0);
    expect(given.calls.map((call) => call.input.query)).toEqual([{ q: "x", archived: false }]);
    // A declared default satisfies a required flag.
    const spec = loadSpec();
    spec.paths["/items/search"].get.parameters[0].schema.default = "all";
    const defaulted = harness({ spec, include: ["searchItems"] });
    expect(await defaulted.run("items", "search", "--json")).toBe(0);
    expect(defaulted.calls.map((call) => call.input.query)).toEqual([{ q: "all", archived: false }]);
  });

  it("treats a bare --data as a missing body in both modes, without calling", async () => {
    const json = harness();
    expect(await json.run("items", "create", "--json", "--data")).toBe(2);
    expect(json.stdout.map((line) => JSON.parse(line).error.code)).toEqual(["CLIFN_OPENAPI_MISSING_DATA"]);
    const before = harness();
    expect(await before.run("users", "update", "u-1", "--data", "--json")).toBe(2);
    expect(before.stdout.map((line) => JSON.parse(line).error.code)).toEqual(["CLIFN_OPENAPI_MISSING_DATA"]);
    const text = harness();
    expect(await text.run("users", "update", "u-1", "--data")).toBe(2);
    expect(text.stdout).toEqual([]);
    expect(text.stderr.join("")).toMatch(/--data needs a value/);
    expect([...json.calls, ...before.calls, ...text.calls]).toEqual([]);
    const inline = harness();
    expect(await inline.run("items", "create", "--data", '{"name":"x"}', "--json")).toBe(0);
    expect(inline.calls.map((call) => call.input.body)).toEqual([{ name: "x" }]);
  });

  describe("stdin that ends, closes or fails", () => {
    const EVENTS = ["data", "end", "error", "close"] as const;
    const listeners = (stream: PassThrough): number[] => EVENTS.map((event) => stream.listenerCount(event));

    async function endedStream(): Promise<PassThrough> {
      const stream = new PassThrough();
      stream.end('{"name":"x"}');
      stream.resume();
      await once(stream, "end");
      return stream;
    }

    it.each<[string, () => Promise<PassThrough> | PassThrough, (stream: PassThrough) => void, string, RegExp]>([
      ["already ended", endedStream, () => undefined, "CLIFN_OPENAPI_MISSING_DATA", /already been read or closed/],
      [
        "already destroyed",
        () => {
          const stream = new PassThrough();
          stream.destroy();
          return stream;
        },
        () => undefined,
        "CLIFN_OPENAPI_MISSING_DATA",
        /already been read or closed/,
      ],
      [
        "destroyed with an error before the read",
        () => {
          const stream = new PassThrough();
          stream.destroy(new Error("EIO /private/stdin-path"));
          return stream;
        },
        () => undefined,
        "CLIFN_OPENAPI_INVALID_DATA",
        /^stdin could not be read$/,
      ],
      [
        "destroyed before its end",
        () => new PassThrough(),
        (stream) => {
          stream.write('{"na');
          setImmediate(() => stream.destroy());
        },
        "CLIFN_OPENAPI_INVALID_DATA",
        /closed before the end/,
      ],
      [
        "failing with an error",
        () => new PassThrough(),
        (stream) => {
          stream.write('{"na');
          setImmediate(() => stream.destroy(new Error("EIO /private/stdin-path")));
        },
        "CLIFN_OPENAPI_INVALID_DATA",
        /^stdin could not be read$/,
      ],
    ])("settles on stdin %s with a named error, exit 2, no call, listeners removed", async (_name, make, act, code, message) => {
      // A stream error nobody listens for would crash the host.
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown): void => void uncaught.push(error);
      process.on("uncaughtException", onUncaught);
      try {
        for (const words of [["items", "create"], ["items", "create", "--data", "-"]]) {
          for (const json of [true, false]) {
            const stream = await make();
            const start = listeners(stream);
            const h = harness({ stdin: stream });
            const running = h.run(...words, ...(json ? ["--json"] : []));
            act(stream);
            expect(await running).toBe(2);
            if (json) {
              const [document] = h.stdout.map((line) => JSON.parse(line));
              expect(h.stdout).toHaveLength(1);
              expect(document.error.code).toBe(code);
              expect(document.error.message).toMatch(message);
            } else {
              expect(h.stdout).toEqual([]);
              expect(h.stderr).toHaveLength(1);
            }
            expect([...h.stdout, ...h.stderr].join("")).not.toContain("private");
            expect(h.calls).toEqual([]);
            await new Promise((resolve) => setImmediate(resolve));
            expect(listeners(stream)).toEqual(start);
          }
        }
        expect(uncaught).toEqual([]);
      } finally {
        process.removeListener("uncaughtException", onUncaught);
      }
    });
  });

  it("refuses operands beyond the path parameters as a usage error, in both modes, without calling", async () => {
    // A default commander 12 program drops extra operands; a body typed without --data must not go out as no body.
    const forgotData = '{"name":"x"}';
    const h = harness();
    expect(await h.run("users", "update", "u-1", forgotData, "--json")).toBe(2);
    expect(JSON.parse(h.stdout[0])).toEqual({
      ok: false,
      error: {
        code: "CLIFN_OPENAPI_UNEXPECTED_ARGUMENT",
        message: "users update takes 1 argument (userId), and more were given; pass the request body with --data.",
      },
    });
    expect(await h.run("items", "list", "extra", "--json")).toBe(2);
    expect(JSON.parse(h.stdout[1]).error.message).toBe("items list takes no arguments, and more were given.");
    // A fresh program: commander keeps --json from an earlier parse of the same program.
    const text = harness();
    expect(await text.run("users", "update", "u-1", forgotData)).toBe(2);
    expect(text.stdout).toEqual([]);
    expect(text.stderr.join("")).toMatch(/users update takes 1 argument/);
    expect([...h.stdout, ...h.stderr, ...text.stderr].join("")).not.toContain(forgotData);
    expect([...h.calls, ...text.calls]).toEqual([]);
  });

  it("owns extra operands on a host built with allowExcessArguments(false), in both modes, without calling", async () => {
    // commander copies the host setting to subcommands and would exit 1 with commander.excessArguments first.
    const forgotData = '{"name":"x"}';
    const h = harness({ strictExcess: true });
    expect(await h.run("users", "update", "u-1", forgotData, "--json")).toBe(2);
    expect(await h.run("items", "list", "extra", "--json")).toBe(2);
    expect(h.stdout.map((line) => JSON.parse(line).error.code)).toEqual([
      "CLIFN_OPENAPI_UNEXPECTED_ARGUMENT",
      "CLIFN_OPENAPI_UNEXPECTED_ARGUMENT",
    ]);
    const text = harness({ strictExcess: true });
    expect(await text.run("users", "update", "u-1", forgotData)).toBe(2);
    expect(text.stderr.join("")).toMatch(/users update takes 1 argument/);
    expect(text.stdout).toEqual([]);
    expect([...h.calls, ...text.calls]).toEqual([]);
    // The path parameters themselves still go through.
    const ok = harness({ strictExcess: true });
    expect(await ok.run("users", "get", "u-1", "--json")).toBe(0);
    expect(ok.calls.map((call) => call.input.params)).toEqual([{ userId: "u-1" }]);
  });

  it("takes a position only from the parser's own suffix, never digits from the input", async () => {
    // V8 quotes this input in an excerpt-style message; its digits must not come back as a position.
    const input = "position 98765";
    const dir = mkdtempSync(join(tmpdir(), "clifn-openapi-"));
    try {
      writeFileSync(join(dir, "body.json"), input);
      const sources: string[][] = [["--data", input], ["--data", "@body.json"], []];
      for (const words of sources) {
        for (const mode of [["--json"], []]) {
          const h = harness({ cwd: dir, stdin: Readable.from([input]) });
          expect(await h.run("items", "create", ...words, ...mode)).toBe(2);
          const output = [...h.stdout, ...h.stderr].join("");
          expect(output).toContain("is not valid JSON");
          expect(output).not.toContain("98765");
          expect(output).not.toContain("at position");
        }
      }
      // The parser's own position is still reported.
      const h = harness();
      expect(await h.run("items", "create", "--data", '{"name" 1}', "--json")).toBe(2);
      expect(JSON.parse(h.stdout[0]).error.message).toBe("--data is not valid JSON (at position 8)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names only the source and position of invalid JSON, never the input, for --data, @file and stdin", async () => {
    // A made-up value standing in for a secret pasted into a malformed body.
    const input = '{"token": example-api-key-not-real}';
    const dir = mkdtempSync(join(tmpdir(), "clifn-openapi-"));
    try {
      writeFileSync(join(dir, "body.json"), input);
      // [the source the error names, the words that pick it]; stdin is piped for each run.
      const sources: [string, string[]][] = [
        ["--data", ["--data", input]],
        ["--data @body.json", ["--data", "@body.json"]],
        ["stdin", []],
        ["stdin", ["--data", "-"]],
      ];
      for (const [source, words] of sources) {
        for (const mode of [["--json"], []]) {
          const h = harness({ cwd: dir, stdin: Readable.from([input]) });
          expect(await h.run("items", "create", ...words, ...mode)).toBe(2);
          const output = [...h.stdout, ...h.stderr].join("");
          expect(output).toContain(`${source} is not valid JSON`);
          expect(output).not.toContain("example-api-key");
          expect(h.calls).toEqual([]);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("commandsFromOpenApi: one program, many runs", () => {
  it("starts each run from the command's own flags and their declared defaults", async () => {
    const h = harness({ stdin: Readable.from(['{"name":"Piped"}']) });
    expect(await h.run("items", "create", "--data", '{"name":"Typed"}', "--json")).toBe(0);
    // The earlier --data is gone: the body comes from stdin.
    expect(await h.run("items", "create", "--json")).toBe(0);
    expect(await h.run("items", "create", "--json")).toBe(2);
    expect(JSON.parse(h.stdout[2]).error.code).toBe("CLIFN_OPENAPI_MISSING_DATA");

    expect(await h.run("items", "list", "--status", "closed", "--limit", "5", "--json")).toBe(0);
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(await h.run("items", "search", "--q", "lamp", "--archived", "true", "--json")).toBe(0);
    expect(await h.run("items", "search", "--json")).toBe(2);
    expect(JSON.parse(h.stdout[6]).error.code).toBe("CLIFN_OPENAPI_MISSING_QUERY");
    // A run that fails to parse (after --status was read) leaves nothing for the next one.
    await expect(h.run("items", "list", "--status", "closed", "--limit", "many")).rejects.toThrow(/--limit/);
    expect(await h.run("items", "list", "--json")).toBe(0);

    expect(h.calls.map((call) => [call.operationId, call.input.query, call.input.body])).toEqual([
      ["createItem", {}, { name: "Typed" }],
      ["createItem", {}, { name: "Piped" }],
      ["listItems", { status: "closed", limit: 5 }, undefined],
      ["listItems", { status: "open", limit: 20 }, undefined],
      ["searchItems", { q: "lamp", archived: true }, undefined],
      ["listItems", { status: "open", limit: 20 }, undefined],
    ]);
  });

  const BUSY = {
    ok: false,
    error: { code: "CLIFN_OPENAPI_BUSY", message: "This program is already running a command; run one command at a time." },
  };

  const busyResult = { ...BUSY.error, exitCode: 2 };

  async function busyCode(parse: () => Promise<unknown>): Promise<number> {
    try {
      await parse();
    } catch (error) {
      expect(error).toBeInstanceOf(OpenApiCommandError);
      expect(error).toMatchObject(busyResult);
      return (error as OpenApiCommandError).exitCode;
    }
    throw new Error("The overlapping parse did not reject");
  }

  /** A gate a hook or action can wait on until the test releases it. */
  function gate(): { wait: Promise<void>; release(): void } {
    let release = (): void => undefined;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { wait, release };
  }

  /** Starts `first` paused in the first run of `pause`'s hook, runs `second` while it waits, then releases `first`. */
  async function overlap(
    h: Harness,
    first: string[],
    second: string[],
    pause: (wait: () => Promise<void>) => void = (wait) => h.program.hook("preAction", wait)
  ): Promise<{ firstCode: number; secondCode: number }> {
    const { wait, release } = gate();
    let paused = 0;
    pause(async () => {
      if (paused++ === 0) {
        await wait;
      }
    });
    process.exitCode = undefined;
    const running = h.program.parseAsync(first, { from: "user" });
    await Promise.resolve();
    const secondCode = await busyCode(() => h.program.parseAsync(second, { from: "user" }));
    release();
    await running;
    const firstCode = Number(process.exitCode ?? 0);
    process.exitCode = undefined;
    return { firstCode, secondCode };
  }

  it("refuses a second parse while one is in flight, and the first keeps its own operands and body", async () => {
    for (const resetBeforeParse of [false, true]) {
      const h = harness({ resetBeforeParse });
      expect(
        await overlap(
          h,
          ["users", "update", "u-1", "--data", '{"name":"One"}', "--json"],
          ["users", "update", "u-2", "--data", '{"name":"Two"}', "--json"]
        )
      ).toEqual({ firstCode: 0, secondCode: 2 });
      expect(h.stdout.map((line) => JSON.parse(line))).toEqual([BUSY, { ok: true, data: { ok: "updateUser" } }]);
      expect(h.calls).toEqual([
        { operationId: "updateUser", input: { params: { userId: "u-1" }, query: {}, body: { name: "One" } } },
      ]);
      // Once the first settles, the next run goes ahead with only its own values.
      expect(await h.run("users", "update", "u-3", "--json")).toBe(0);
      expect(h.calls[1].input).toEqual({ params: { userId: "u-3" }, query: {}, body: undefined });

      const list = harness({ resetBeforeParse });
      expect(
        await overlap(list, ["items", "list", "--status", "closed", "--limit", "5", "--json"], ["items", "list", "--json"])
      ).toEqual({ firstCode: 0, secondCode: 2 });
      expect(list.calls.map((call) => call.input.query)).toEqual([{ status: "closed", limit: 5 }]);
    }
  });

  it("keeps the running parse's host options, sources and hooks whatever a refused one gives, on commander 12 and 13+", async () => {
    type Pause = "preSubcommand" | "preAction" | "leaf preAction";
    for (const resetBeforeParse of [false, true]) {
      for (const pause of ["preSubcommand", "preAction", "leaf preAction"] as Pause[]) {
        for (const refused of [["--profile", "two"], []]) {
          const seen: unknown[] = [];
          const parsed: string[] = [];
          const h: Harness = harness({
            resetBeforeParse,
            respond: (operationId) => {
              seen.push(h.program.opts().profile);
              return { status: 200, data: { ok: operationId } };
            },
          });
          h.program.addOption(
            new Option("--profile <name>", "host profile").argParser((value) => {
              parsed.push(value);
              return value;
            })
          );
          const hooks: unknown[] = [];
          const where = pause === "leaf preAction" ? findCommand(h.program, ["users", "get"]) : h.program;
          const codes = await overlap(
            h,
            ["--profile", "one", "users", "get", "u-1", "--json"],
            [...refused, "users", "get", "u-2", "--json"],
            (wait) =>
              where.hook(pause === "preSubcommand" ? "preSubcommand" : "preAction", async () => {
                hooks.push(h.program.opts().profile);
                await wait();
                hooks.push(h.program.opts().profile);
              })
          );
          const label = `${resetBeforeParse ? "13+" : "12"} ${pause} ${refused.join(" ") || "no --profile"}`;
          expect(codes, label).toEqual({ firstCode: 0, secondCode: 2 });
          expect(h.stdout.map((line) => JSON.parse(line)), label).toEqual([BUSY, { ok: true, data: { ok: "getUser" } }]);
          // No hook or argParser ran for the refused line, and the running one reads its own --profile throughout.
          expect(hooks, label).toEqual(["one", "one"]);
          expect(parsed, label).toEqual(["one"]);
          expect(h.calls.map((call) => call.input.params), label).toEqual([{ userId: "u-1" }]);
          expect(seen, label).toEqual(["one"]);
          expect(h.program.getOptionValueSource("profile"), label).toBe("cli");
        }
      }
    }
  });

  it("gives sequential runs their own host options, and a refused run leaves nothing for a later one", async () => {
    for (const resetBeforeParse of [false, true]) {
      const seen: unknown[] = [];
      const h: Harness = harness({
        resetBeforeParse,
        respond: (operationId) => {
          seen.push(h.program.opts().profile);
          return { status: 200, data: { ok: operationId } };
        },
      });
      h.program.option("--profile <name>", "host profile");
      expect(await h.run("--profile", "one", "users", "get", "u-1")).toBe(0);
      expect(await h.run("--profile", "two", "users", "get", "u-2")).toBe(0);
      expect(
        await overlap(h, ["--profile", "three", "users", "get", "u-3"], ["--profile", "four", "users", "get", "u-4", "--json"])
      ).toEqual({ firstCode: 0, secondCode: 2 });
      // commander 12 keeps a program's own option values after a completed parse; 13+ restores them. Never four.
      expect(await h.run("users", "get", "u-5")).toBe(0);
      expect(seen).toEqual(["one", "two", "three", resetBeforeParse ? undefined : "three"]);
      expect(h.calls.map((call) => call.input.params.userId)).toEqual(["u-1", "u-2", "u-3", "u-5"]);
    }
  });

  it("prints a refusal in the mode its own line gives, and leaves the running parse's output and update check alone", async () => {
    const events: string[] = [];
    const updateCheck = {
      notice: async () => {
        events.push("notice");
        return "";
      },
      discard: () => {
        events.push("discard");
      },
    };
    // The running parse is in text mode and reads the notice; the refused --json one neither discards nor reads it.
    const text = harness({ runnerOptions: { updateCheck } });
    expect(await overlap(text, ["users", "get", "u-1"], ["users", "get", "u-2", "--json"])).toEqual({ firstCode: 0, secondCode: 2 });
    expect(JSON.parse(text.stdout[0])).toEqual(BUSY);
    expect(text.stdout.slice(1).join("")).not.toContain('"ok":true');
    expect(text.stdout.slice(1).join("")).toContain("getUser");
    expect(events).toEqual(["notice"]);

    // The running parse is in JSON mode and discards the check; the refused text one prints to stderr only.
    events.length = 0;
    const json = harness({ runnerOptions: { updateCheck } });
    expect(await overlap(json, ["users", "get", "u-1", "--json"], ["users", "get", "u-2"])).toEqual({ firstCode: 0, secondCode: 2 });
    expect(json.stderr.join("")).toContain("This program is already running a command");
    expect(json.stdout.map((line) => JSON.parse(line))).toEqual([{ ok: true, data: { ok: "getUser" } }]);
    expect(events).toEqual(["discard"]);

    // commander 12 keeps --json on the program after a completed parse, but a refusal reads only its own line.
    const sticky = harness();
    expect(await sticky.run("users", "get", "u-1", "--json")).toBe(0);
    expect(await overlap(sticky, ["users", "get", "u-2", "--json"], ["users", "get", "u-3"])).toEqual({ firstCode: 0, secondCode: 2 });
    expect(sticky.stderr.join("")).toContain("This program is already running a command");
    expect(sticky.calls.map((call) => call.input.params.userId)).toEqual(["u-1", "u-2"]);
  });

  it.each(["throws", "rejects"] as const)(
    "reports a text refusal when the later JSON environment switch disables JSON and diagnostics %s",
    async (failureMode) => {
      const onDiagnostics = vi.fn(() => {
        const error = new Error("test diagnostic failure");
        if (failureMode === "rejects") {
          return Promise.reject(error);
        }
        throw error;
      });
      const h = harness({ runnerOptions: { onDiagnostics } });
      h.program.options.find(({ long }) => long === "--json")!.env("CLIFN_TEST_ENABLE_JSON");
      h.program.addOption(new Option("--no-json").env("CLIFN_TEST_DISABLE_JSON"));
      vi.stubEnv("CLIFN_TEST_ENABLE_JSON", "1");
      vi.stubEnv("CLIFN_TEST_DISABLE_JSON", "1");
      const paused = gate();
      h.program.command("status").action(() => paused.wait);
      const running = h.program.parseAsync(["status"], { from: "user" });
      try {
        expect(await busyCode(() => h.program.parseAsync(["items", "list"], { from: "user" }))).toBe(2);
        expect(h.stdout).toEqual([]);
        expect(h.stderr).toHaveLength(1);
        expect(h.stderr[0]).toContain(BUSY.error.message);
        expect(onDiagnostics).toHaveBeenCalledOnce();
        expect(process.exitCode).toBeUndefined();
      } finally {
        paused.release();
        await running;
        vi.unstubAllEnvs();
      }
    }
  );

  it("refuses a host command that overlaps a generated one, and a generated one that overlaps a host command", async () => {
    const h = harness();
    const status: string[] = [];
    const { wait, release } = gate();
    h.program.command("status").action(async () => {
      status.push("status");
      if (status.length === 1) {
        await wait;
      }
    });
    const running = h.program.parseAsync(["status"], { from: "user" });
    await Promise.resolve();
    expect(await busyCode(() => h.program.parseAsync(["users", "get", "u-1", "--json"], { from: "user" }))).toBe(2);
    expect(JSON.parse(h.stdout[0])).toEqual(BUSY);
    release();
    await running;
    expect(h.calls).toEqual([]);

    expect(await overlap(h, ["users", "get", "u-2"], ["status"])).toEqual({ firstCode: 0, secondCode: 2 });
    expect(status).toEqual(["status"]);
    expect(h.calls.map((call) => call.input.params.userId)).toEqual(["u-2"]);
  });

  it.each(["parse", "parseAsync"] as const)(
    "leaves parse option reads to Commander for an unrelated host's %s",
    async (entry) => {
      harness(); // Initialize OpenAPI support for this Commander installation.
      const host = new Command("unrelated").exitOverride();
      const action = vi.fn();
      host.command("status").action(action);
      const readFrom = vi.fn(() => "user" as const);
      const parsed = host[entry](["status"], {
        get from() {
          return readFrom();
        },
      });
      expect(await parsed).toBe(host);
      expect(readFrom).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledOnce();
    }
  );

  it("leaves the running parse's own exit code once it settles, whatever a refused line showed meanwhile", async () => {
    for (const resetBeforeParse of [false, true]) {
      const parseCode = async (h: Harness, words: string[]): Promise<unknown> => {
        return busyCode(() => h.program.parseAsync(words, { from: "user" }));
      };
      // A host action paused on a gate sets no exit code. The refusal returns 2 to its caller.
      const host = harness({ resetBeforeParse });
      const hostGate = gate();
      host.program.command("status").action(() => hostGate.wait);
      process.exitCode = undefined;
      const status = host.program.parseAsync(["status"], { from: "user" });
      await Promise.resolve();
      expect(await parseCode(host, ["--json", "users", "get", "u-2"]), `host ${resetBeforeParse}`).toBe(2);
      expect(host.stdout.map((line) => JSON.parse(line))).toEqual([BUSY]);
      expect(process.exitCode).toBeUndefined();
      hostGate.release();
      await status;
      expect(process.exitCode, `host ${resetBeforeParse}`).toBeUndefined();

      // A generated run paused in an async postAction after it set exit 0 keeps 0.
      const post = harness({ resetBeforeParse });
      const postGate = gate();
      let paused = 0;
      post.program.hook("postAction", async () => {
        if (paused++ === 0) {
          await postGate.wait;
        }
      });
      process.exitCode = undefined;
      const first = post.program.parseAsync(["users", "get", "u-1", "--json"], { from: "user" });
      await vi.waitFor(() => expect(post.calls).toHaveLength(1));
      await vi.waitFor(() => expect(process.exitCode).toBe(0));
      expect(await parseCode(post, ["users", "get", "u-2", "--json"]), `postAction ${resetBeforeParse}`).toBe(2);
      postGate.release();
      await first;
      expect(process.exitCode, `postAction ${resetBeforeParse}`).toBe(0);
      expect(post.stdout.map((line) => JSON.parse(line))).toEqual([{ ok: true, data: { ok: "getUser" } }, BUSY]);

      // A generated run paused in call that then gets a 403 ends with its own 4.
      const callGate = gate();
      const forbidden = harness({
        resetBeforeParse,
        respond: async () => {
          await callGate.wait;
          return { status: 403, data: { title: "Forbidden" } };
        },
      });
      process.exitCode = undefined;
      const denied = forbidden.program.parseAsync(["users", "get", "u-1", "--json"], { from: "user" });
      await vi.waitFor(() => expect(forbidden.calls).toHaveLength(1));
      expect(await parseCode(forbidden, ["users", "get", "u-2", "--json"]), `call ${resetBeforeParse}`).toBe(2);
      callGate.release();
      await denied;
      expect(process.exitCode, `call ${resetBeforeParse}`).toBe(4);
      expect(forbidden.calls).toHaveLength(1);
      process.exitCode = undefined;
    }
  });

  it("keeps an exit code another program or the paused run wrote after a refused line", async () => {
    for (const resetBeforeParse of [false, true]) {
      // Root A is paused in a host action and refuses a line; then an independent program B runs and sets its own code.
      const others = [
        { name: "usage error", words: ["--json", "items", "create", "--data", "{bad"], status: 200, final: 2 },
        { name: "403", words: ["--json", "users", "get", "u-9"], status: 403, final: 4 },
        { name: "success", words: ["--json", "users", "get", "u-9"], status: 200, final: 0 },
      ];
      for (const other of others) {
        const label = `${other.name} ${resetBeforeParse}`;
        const a = harness({ resetBeforeParse });
        const aGate = gate();
        a.program.command("status").action(() => aGate.wait);
        process.exitCode = undefined;
        const status = a.program.parseAsync(["status"], { from: "user" });
        await Promise.resolve();
        expect(await busyCode(() => a.program.parseAsync(["--json", "users", "get", "u-2"], { from: "user" })), label).toBe(2);
        expect(process.exitCode, label).toBeUndefined();
        expect(a.stdout.map((line) => JSON.parse(line))).toEqual([BUSY]);
        const b = harness({ resetBeforeParse, respond: async () => ({ status: other.status, data: { title: "Answer" } }) });
        await b.program.parseAsync(other.words, { from: "user" });
        expect(process.exitCode, label).toBe(other.final);
        aGate.release();
        await status;
        expect(process.exitCode, label).toBe(other.final);
        expect(a.calls).toEqual([]);
      }

      // A refused parse started inside A's synchronous host action, after that action set 7, leaves 7 once both settle.
      const a = harness({ resetBeforeParse });
      let refused: Promise<unknown> | undefined;
      a.program.command("status").action(() => {
        process.exitCode = 7;
        refused = busyCode(() => a.program.parseAsync(["--json", "users", "get", "u-2"], { from: "user" }));
      });
      process.exitCode = undefined;
      await a.program.parseAsync(["status"], { from: "user" });
      await refused;
      expect(process.exitCode, `sync action ${resetBeforeParse}`).toBe(7);
      expect(a.stdout.map((line) => JSON.parse(line))).toEqual([BUSY]);
      process.exitCode = undefined;
    }
  });

  it.each(["parse", "parseAsync"] as const)(
    "%s returns a busy error to its caller while the host retains its explicit exit code 2",
    async (entry) => {
      for (const resetBeforeParse of [false, true]) {
        const h = harness({ resetBeforeParse });
        const paused = gate();
        const hostAction = vi.fn(async () => {
          await paused.wait;
          process.exitCode = 2;
        });
        h.program.command("status").action(hostAction);
        const running = h.program.parseAsync(["status"], { from: "user" });
        try {
          await vi.waitFor(() => expect(hostAction).toHaveBeenCalledTimes(1));
          const words = ["--json", "users", "get", "u-2"];
          if (entry === "parse") {
            expect(() => h.program.parse(words, { from: "user" })).toThrow(expect.objectContaining(busyResult));
          } else {
            expect(await busyCode(() => h.program.parseAsync(words, { from: "user" }))).toBe(2);
          }
          expect(process.exitCode).toBeUndefined();
          expect(h.stdout.map((line) => JSON.parse(line))).toEqual([BUSY]);
          expect(h.calls).toEqual([]);
        } finally {
          paused.release();
          await running;
        }
        expect(process.exitCode).toBe(2);
        process.exitCode = undefined;
      }
    }
  );

  it.each([[0, 1], [1, 0]])(
    "leaves exitCode alone when two roots refuse commands and settle in order %i then %i",
    async (first, second) => {
      const roots = [true, false].map((resetBeforeParse) => {
        const h = harness({ resetBeforeParse });
        const paused = gate();
        const hostAction = vi.fn(() => paused.wait);
        h.program.command("status").action(hostAction);
        const running = h.program.parseAsync(["status"], { from: "user" });
        return { ...h, hostAction, running, release: paused.release };
      });
      try {
        await vi.waitFor(() => {
          for (const root of roots) expect(root.hostAction).toHaveBeenCalledTimes(1);
        });
        for (const root of roots) {
          expect(await busyCode(() => root.program.parseAsync(["--json", "users", "get", "u-2"], { from: "user" }))).toBe(2);
          expect(process.exitCode).toBeUndefined();
          expect(root.stdout.map((line) => JSON.parse(line))).toEqual([BUSY]);
          expect(root.calls).toEqual([]);
        }
        for (const index of [first, second]) {
          const root = roots[index];
          root.release();
          await root.running;
          expect(process.exitCode).toBeUndefined();
        }
      } finally {
        for (const root of roots) root.release();
        await Promise.all(roots.map(({ running }) => running));
      }
    }
  );

  it("holds a synchronous parse() until the hooks and action it started settle", async () => {
    const h = harness();
    const { wait, release } = gate();
    let paused = 0;
    h.program.hook("preSubcommand", async () => {
      if (paused++ === 0) {
        await wait;
      }
    });
    process.exitCode = undefined;
    h.program.parse(["users", "get", "u-1"], { from: "user" });
    expect(await busyCode(() => h.program.parseAsync(["users", "get", "u-2", "--json"], { from: "user" }))).toBe(2);
    expect(JSON.parse(h.stdout[0])).toEqual(BUSY);
    release();
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(await h.run("users", "get", "u-3", "--json")).toBe(0);
    expect(h.calls.map((call) => call.input.params.userId)).toEqual(["u-1", "u-3"]);
  });

  it("shares one boundary between every mount under a program", async () => {
    const h = harness({ include: ["Items"] });
    const admin = h.program.command("admin");
    commandsFromOpenApi(loadSpec(), {
      program: admin,
      include: ["listUsers"],
      call: async (operationId, input) => {
        h.calls.push({ operationId, input });
        return { status: 200, data: { ok: operationId } };
      },
      runnerOptions: { stdout: (text) => h.stdout.push(text), stderr: (text) => h.stderr.push(text) },
    });
    expect(
      await overlap(h, ["admin", "users", "list", "--page-size", "5", "--json"], ["items", "list", "--json"])
    ).toEqual({ firstCode: 0, secondCode: 2 });
    expect(await overlap(h, ["items", "list", "--json"], ["admin", "users", "list", "--json"])).toEqual({
      firstCode: 0,
      secondCode: 2,
    });
    // The second mount's options start from their defaults too.
    expect(await h.run("admin", "users", "list", "--json")).toBe(0);
    expect(h.calls.map((call) => [call.operationId, call.input.query])).toEqual([
      ["listUsers", { pageSize: 5 }],
      ["listItems", { status: "open", limit: 20 }],
      ["listUsers", {}],
    ]);
  });

  it("routes busy output to the attempted mount and uses its group's output flags", async () => {
    for (const resetBeforeParse of [false, true]) {
      const root = commandFor(resetBeforeParse)("root").option("--profile <name>")
        .option("-v, --verbose")
        .option("-p, --prompt [name]")
        .option("-R, --regions <names...>")
        .combineFlagAndOptionalValue(false);
      const paused = gate();
      const mount = (name: string, isDefault = false) => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const updateCheck = { notice: vi.fn(async () => null), discard: vi.fn() };
        const getUpdateCheck = vi.fn(() => {
          if (isDefault) {
            throw new Error("The refused mount's update check must stay unread");
          }
          return updateCheck;
        });
        const call = vi.fn(async () => {
          await paused.wait;
          return { status: 200, data: name };
        });
        const [group] = commandsFromOpenApi(loadSpec(), {
          program: root.command(name, { isDefault }),
          include: ["listItems"],
          call,
          runnerOptions: {
            stdout: (text) => stdout.push(text),
            stderr: (text) => stderr.push(text),
            get updateCheck() {
              return getUpdateCheck();
            },
          },
        });
        return { group, stdout, stderr, updateCheck, getUpdateCheck, call };
      };
      const a = mount("primary");
      const b = mount("secondary", true);
      a.group.option("-J, --json");
      b.group.option("-j, --json").option("--no-json");
      b.group.parent?.option("--region <name>");
      const running = root.parseAsync(["primary", "items", "list"], { from: "user" });
      try {
        await vi.waitFor(() => expect(a.call).toHaveBeenCalledTimes(1));
        // A value equal to a mount name is still the profile value, and Node argv starts at index 2.
        expect(await busyCode(() => root.parseAsync(
          ["node", "primary", "--profile", "primary", "secondary", "items", "list", "--json"]
        ))).toBe(2);
        const child = findCommand(b.group, ["list"]);
        expect(await busyCode(() => child.parseAsync(["--json"], { from: "user" }))).toBe(2);
        expect(await busyCode(() => root.parseAsync(["--region", "primary", "items", "list", "-vj"], { from: "user" }))).toBe(2);
        expect(await busyCode(() => root.parseAsync(["secondary", "items", "list", "-J"], { from: "user" }))).toBe(2);
        expect(await busyCode(() => root.parseAsync(["secondary", "items", "list", "-pj"], { from: "user" }))).toBe(2);
        root.option("--json");
        expect(await busyCode(() => root.parseAsync(
          ["secondary", "items", "list", "--json", "--no-json"], { from: "user" }
        ))).toBe(2);
        const argv = process.argv;
        const execArgv = process.execArgv;
        try {
          process.argv = ["node", "secondary", "items", "list", "--json"];
          process.execArgv = ["--eval", "test"];
          expect(await busyCode(() => root.parseAsync())).toBe(2);
        } finally {
          process.argv = argv;
          process.execArgv = execArgv;
        }
        expect(b.stdout.map((line) => JSON.parse(line))).toEqual([BUSY, BUSY, BUSY, BUSY, BUSY, BUSY]);
        expect(b.stderr).toHaveLength(1);
        expect(b.stderr[0]).toContain(BUSY.error.message);
        expect([a.stdout, a.stderr]).toEqual([[], []]);
        // Commander consumes only the attached value and still sees the explicit mount after it.
        for (const flag of ["--regions=one", "-Rone"]) {
          const argv = [flag, "primary", "items", "list", "--json"];
          expect(await busyCode(() => root.parseAsync(argv, { from: "user" }))).toBe(2);
        }
        expect(a.stdout.map((line) => JSON.parse(line))).toEqual([BUSY, BUSY]);
        expect(b.stdout).toHaveLength(6);
        expect(b.stderr).toHaveLength(1);
        expect(b.call).not.toHaveBeenCalled();
        expect(a.updateCheck.notice).not.toHaveBeenCalled();
        expect(a.updateCheck.discard).not.toHaveBeenCalled();
      } finally {
        paused.release();
        await running;
      }
      expect(a.updateCheck.notice).toHaveBeenCalledTimes(1);
      expect(a.updateCheck.discard).not.toHaveBeenCalled();
      expect(b.getUpdateCheck).not.toHaveBeenCalled();
      expect(b.updateCheck.notice).not.toHaveBeenCalled();
      expect(b.updateCheck.discard).not.toHaveBeenCalled();
    }
  });

  /**
   * Generates `Items` under `api`, then nests `api` under `root` (and `root` under `outer` when it is set). `early` nests
   * `api` under `root` before generating; `detached` leaves it to the returned `attach`.
   */
  function lateMount(resetBeforeParse: boolean, outer = false, mount: "late" | "early" | "detached" = "late") {
    const make = (name: string): Command => (resetBeforeParse ? new ResettingCommand(name) : new Command(name));
    const calls: { operationId: string; input: OpenApiCallInput }[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const seen: unknown[] = [];
    const pauses: (() => Promise<void>)[] = [];
    const api = make("api");
    const root = make("root")
      .exitOverride()
      .configureOutput({ writeOut: () => undefined, writeErr: () => undefined })
      .option("--json", "print one JSON result document on stdout")
      .option("--profile <name>", "host profile");
    if (mount === "early") {
      root.addCommand(api);
    }
    const generate = (program: Command) => commandsFromOpenApi(loadSpec(), {
      program,
      include: ["Items"],
      call: async (operationId, input) => {
        calls.push({ operationId, input });
        seen.push(root.opts().profile);
        await pauses.shift()?.();
        return { status: 200, data: { ok: operationId } };
      },
      stdin: terminalStdin(),
      runnerOptions: { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
    });
    const [items] = generate(api);
    const attach = (): void => {
      root.addCommand(api);
    };
    if (mount === "late") {
      attach();
    }
    const top = outer ? make("outer").addCommand(root) : root;
    const words = (...rest: string[]): string[] => (outer ? ["root", ...rest] : rest);
    const group = items as Command;
    const list = findCommand(group, ["list"]);
    return { top, root, api, items: group, list, calls, stdout, stderr, seen, pauses, words, attach, generate };
  }

  /** Runs `parse` and returns the exit code it set. */
  async function code(parse: () => Promise<unknown>): Promise<number> {
    process.exitCode = undefined;
    await parse();
    const exitCode = Number(process.exitCode ?? 0);
    process.exitCode = undefined;
    return exitCode;
  }

  it("resets a generated command's options for each run when its program is nested under a root after generation", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const outer of [false, true]) {
        const m = lateMount(resetBeforeParse, outer);
        const label = `${resetBeforeParse ? "13+" : "12"}${outer ? " outer" : ""}`;
        const top = (...words: string[]) => () => m.top.parseAsync(m.words(...words), { from: "user" });
        expect(await code(top("api", "items", "list", "--status", "closed")), label).toBe(0);
        expect(await code(top("api", "items", "list")), label).toBe(0);
        // Entered through the mount, the group or the command itself, a run still starts from the defaults.
        expect(await code(() => m.api.parseAsync(["items", "list", "--limit", "5"], { from: "user" })), label).toBe(0);
        expect(await code(() => m.items.parseAsync(["list"], { from: "user" })), label).toBe(0);
        expect(await code(() => m.list.parseAsync(["--status", "closed"], { from: "user" })), label).toBe(0);
        expect(await code(() => m.list.parseAsync([], { from: "user" })), label).toBe(0);
        expect(m.calls.map((call) => call.input.query), label).toEqual([
          { status: "closed", limit: 20 },
          { status: "open", limit: 20 },
          { status: "open", limit: 5 },
          { status: "open", limit: 20 },
          { status: "closed", limit: 20 },
          { status: "open", limit: 20 },
        ]);
      }
    }
  });

  it("refuses an overlapping parse under a root the program was nested under after generation, whatever command it enters", async () => {
    type Entry = "root" | "outer" | "mount" | "group" | "command";
    for (const resetBeforeParse of [false, true]) {
      for (const pause of ["call", "preAction"] as const) {
        for (const entry of ["root", "outer", "mount", "group", "command"] as Entry[]) {
          const m = lateMount(resetBeforeParse, entry === "outer");
          const { wait, release } = gate();
          const hooks: unknown[] = [];
          if (pause === "call") {
            m.pauses.push(() => wait);
          } else {
            m.root.hook("preAction", async () => {
              hooks.push(m.root.opts().profile);
              if (hooks.length === 1) {
                await wait;
              }
            });
          }
          const second: Record<Entry, () => Promise<unknown>> = {
            root: () =>
              m.top.parseAsync(["--profile", "two", "api", "items", "list", "--status", "open", "--json"], { from: "user" }),
            outer: () =>
              m.top.parseAsync(["root", "--profile", "two", "api", "items", "list", "--json"], { from: "user" }),
            mount: () => m.api.parseAsync(["items", "list", "--status", "open", "--json"], { from: "user" }),
            group: () => m.items.parseAsync(["list", "--limit", "7", "--json"], { from: "user" }),
            command: () => m.list.parseAsync(["--status", "open", "--json"], { from: "user" }),
          };
          const label = `${resetBeforeParse ? "13+" : "12"} ${pause} ${entry}`;
          process.exitCode = undefined;
          const first = m.words("--profile", "one", "api", "items", "list", "--status", "closed");
          const running = m.top.parseAsync(first, { from: "user" });
          await vi.waitFor(() => expect(pause === "call" ? m.calls.length : hooks.length).toBe(1));
          expect(await busyCode(second[entry]), label).toBe(2);
          expect(m.stdout.map((line) => JSON.parse(line)), label).toEqual([BUSY]);
          release();
          await running;
          process.exitCode = undefined;
          // The paused run keeps its own operands, query flags and host options; the refused line ran nothing.
          expect(m.calls.map((call) => call.input.query), label).toEqual([{ status: "closed", limit: 20 }]);
          expect(m.seen, label).toEqual(["one"]);
          expect(m.root.opts().profile, label).toBe("one");
          expect(m.root.getOptionValueSource("profile"), label).toBe("cli");
          if (pause === "preAction") {
            expect(hooks, label).toEqual(["one"]);
          }
        }
      }
    }
  });

  it("shows the hooks above a generated command only the current run's query flags, whatever the mount order", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const mount of ["early", "late"] as const) {
        const m = lateMount(resetBeforeParse, false, mount);
        const label = `${resetBeforeParse ? "13+" : "12"} ${mount}`;
        const hooks: unknown[] = [];
        const status = (): unknown[] => [m.list.opts().status, m.list.getOptionValueSource("status")];
        m.root.hook("preSubcommand", () => {
          hooks.push(["root", ...status()]);
        });
        m.items.hook("preSubcommand", () => {
          hooks.push(["items", ...status()]);
        });
        const run = (...words: string[]) => () => m.root.parseAsync(words, { from: "user" });
        expect(await code(run("api", "items", "list", "--status", "closed")), label).toBe(0);
        hooks.length = 0;
        expect(await code(run("api", "items", "list")), label).toBe(0);
        // Entered through the group, past the root's hook: the group's hook still sees the defaults.
        expect(await code(() => m.items.parseAsync(["list"], { from: "user" })), label).toBe(0);
        expect(hooks, label).toEqual([
          ["root", "open", "default"],
          ["items", "open", "default"],
          ["items", "open", "default"],
        ]);
        expect(m.calls.map((call) => call.input.query.status), label).toEqual(["closed", "open", "open"]);
      }
    }
  });

  /** Pauses the next parse of `api` in `call` or in an async `preSubcommand` hook of `api`, recording its profile. */
  function pauseApi(m: ReturnType<typeof lateMount>, pause: "call" | "preSubcommand") {
    m.api.option("--profile <name>", "api profile");
    const profile = (): unknown[] => [m.api.opts().profile, m.api.getOptionValueSource("profile")];
    const { wait, release } = gate();
    const hooks: unknown[] = [];
    if (pause === "call") {
      m.pauses.push(() => wait);
    } else {
      m.api.hook("preSubcommand", async () => {
        hooks.push(profile());
        if (hooks.length === 1) {
          await wait;
          hooks.push(profile());
        }
      });
    }
    const actions: unknown[] = [];
    m.api.hook("preAction", () => {
      actions.push(profile());
    });
    const started = (): Promise<void> =>
      vi.waitFor(() => expect(pause === "call" ? m.calls.length : hooks.length).toBe(1));
    /** The paused run kept its own profile and query throughout and made one call. */
    const kept = (label: string): void => {
      if (pause === "preSubcommand") {
        expect(hooks, label).toEqual([
          ["one", "cli"],
          ["one", "cli"],
        ]);
      }
      expect(actions, label).toEqual([["one", "cli"]]);
      expect(m.calls.map((call) => call.input.query), label).toEqual([{ status: "closed", limit: 20 }]);
    };
    return { hooks, actions, release, started, kept };
  }

  it.each(["listener", "ancestor hook"] as const)(
    "admits an in-flight parse when it reaches a mount attached by a %s",
    async (via) => {
      for (const resetBeforeParse of [false, true]) {
        const m = lateMount(resetBeforeParse, false, "detached");
        const paused = gate();
        const profiles: unknown[] = [];
        const parseRegion = vi.fn((region: string) => region);
        m.api.addOption(new Option("--region <name>").argParser(parseRegion));
        m.api.hook("preSubcommand", async () => {
          profiles.push(m.root.opts().profile, m.root.getOptionValueSource("profile"));
          if (profiles.length === 2) {
            await paused.wait;
            profiles.push(m.root.opts().profile, m.root.getOptionValueSource("profile"));
          }
        });
        if (via === "listener") {
          m.root.option("--attach").once("option:attach", m.attach);
        } else {
          // Commander resolves the immediate child before running its hook.
          const parent = commandFor(resetBeforeParse)("parent");
          m.root.addCommand(parent);
          m.root.hook("preSubcommand", () => {
            if (m.api.parent === null) parent.addCommand(m.api);
          });
        }
        const line = via === "listener" ? ["--attach", "api"] : ["parent", "api"];
        const running = m.root.parseAsync(
          [...line, "--profile", "one", "--region", "first", "items", "list", "--status", "closed"],
          { from: "user" }
        );
        try {
          await vi.waitFor(() => expect(profiles).toEqual(["one", "cli"]));
          expect(await busyCode(() => m.root.parseAsync(
            [...line, "--profile", "two", "--region", "second", "items", "list", "--json"],
            { from: "user" }
          ))).toBe(2);
          expect(await busyCode(() => m.api.parseAsync(["--region", "second", "items", "list"], { from: "user" }))).toBe(2);
          expect(parseRegion).toHaveBeenCalledExactlyOnceWith("first", undefined);
          expect(m.root.opts().profile).toBe("one");
          expect(m.root.getOptionValueSource("profile")).toBe("cli");
          expect(m.api.opts().region).toBe("first");
          expect(m.api.getOptionValueSource("region")).toBe("cli");
          expect(m.calls).toHaveLength(0);
        } finally {
          paused.release();
          await running;
        }
        expect(profiles).toEqual(["one", "cli", "one", "cli"]);
        expect(m.seen).toEqual(["one"]);
        expect(m.calls[0]?.input.query).toEqual({ status: "closed", limit: 20 });
        expect(await code(() => m.api.parseAsync(["--region", "third", "items", "list"], { from: "user" }))).toBe(0);
        expect(m.calls.at(-1)?.input.query).toEqual({ status: "open", limit: 20 });
      }
    }
  );

  it("guards the active parse as soon as its asynchronous ancestor hook attaches a mount", async () => {
    for (const resetBeforeParse of [false, true]) {
      const m = lateMount(resetBeforeParse, false, "detached");
      const parent = m.root.command("parent");
      const paused = gate();
      const observations: unknown[] = [];
      const profile = () => [m.root.opts().profile, m.root.getOptionValueSource("profile")];
      m.root.hook("preSubcommand", async () => {
        if (m.api.parent === null) {
          parent.addCommand(m.api);
          observations.push(profile());
          await paused.wait;
          observations.push(profile());
        }
      });
      const parse = (name: string) =>
        m.root.parseAsync(["--profile", name, "parent", "api", "items", "list", "--json"], { from: "user" });
      const first = parse("one");
      try {
        await vi.waitFor(() => expect(observations).toEqual([["one", "cli"]]));
        expect(await busyCode(() => parse("two"))).toBe(2);
        expect(profile()).toEqual(["one", "cli"]);
        expect(m.calls).toEqual([]);
      } finally {
        paused.release();
        await first;
      }
      expect(m.stdout.map((line) => JSON.parse(line))).toEqual([BUSY, { ok: true, data: { ok: "listItems" } }]);
      expect(observations).toEqual([["one", "cli"], ["one", "cli"]]);
      expect(m.seen).toEqual(["one"]);
    }
  });

  it.each(["attach", "generate"] as const)(
    "refuses to %s a mount when overlapping parses have already shared the host's options",
    async (via) => {
      for (const resetBeforeParse of [false, true]) {
        const m = lateMount(resetBeforeParse, false, "detached");
        const parent = m.root.command("parent");
        const hooks = [gate(), gate()];
        let entered = 0;
        const mount = via === "attach" ? () => parent.addCommand(m.api) : () => m.generate(parent);
        const route = via === "attach" ? ["parent", "api"] : ["parent"];
        m.root.hook("preSubcommand", async () => {
          const paused = hooks[entered++];
          await paused?.wait;
          if (parent.commands.length === 0) mount();
        });
        const parse = (profile: string) =>
          m.root.parseAsync(["--profile", profile, ...route, "items", "list"], { from: "user" });
        const first = busyCode(() => parse("one"));
        const competing = busyCode(() => parse("two"));
        try {
          await vi.waitFor(() => expect(entered).toBe(2));
          hooks[0].release();
          expect(await first).toBe(2);
          // Even after the first parse releases, the second must not attach using shared option state.
          hooks[1].release();
          expect(await competing).toBe(2);
          expect(m.calls).toEqual([]);
          expect(m.api.parent).toBeNull();
          expect(parent.commands).toEqual([]);
        } finally {
          for (const hook of hooks) hook.release();
          await Promise.allSettled([first, competing]);
        }
        expect(await code(() => parse("three"))).toBe(0);
        expect(m.seen).toEqual(["three"]);
      }
    }
  );

  it("refuses a late attachment after a direct descendant changes an admitted parse's host options", async () => {
    for (const resetBeforeParse of [false, true]) {
      const m = lateMount(resetBeforeParse, false, "detached");
      m.generate(m.root);
      m.root.enablePositionalOptions();
      const host = m.root.command("host").option("--region <name>");
      const parent = host.command("parent");
      const gates = [gate(), gate()];
      const regions: unknown[] = [];
      host.hook("preSubcommand", async () => {
        const paused = gates[regions.length];
        regions.push(host.opts().region);
        await paused.wait;
        parent.addCommand(m.api);
      });
      const words = (region: string) => ["--region", region, "parent", "api", "items", "list"];
      const first = busyCode(() => m.root.parseAsync(["host", ...words("first")], { from: "user" }));
      await vi.waitFor(() => expect(regions).toEqual(["first"]));
      const competing = busyCode(() => host.parseAsync(words("second"), { from: "user" }));
      try {
        await vi.waitFor(() => expect(regions).toEqual(["first", "second"]));
        gates[0].release();
        gates[1].release();
        await Promise.all([first, competing]);
        expect(m.calls).toEqual([]);
        expect(parent.commands).toEqual([]);
      } finally {
        for (const paused of gates) paused.release();
        await Promise.allSettled([first, competing]);
      }
    }
  });

  it("uses the command's last applicable JSON default for a busy refusal", async () => {
    const m = lateMount(false, false, "detached");
    m.api.addOption(new Option("--no-json").default(true));
    m.api.addOption(new Option("--json").default(false));
    const paused = gate();
    m.api.command("status").action(() => paused.wait);
    const running = m.api.parseAsync(["status"], { from: "user" });
    try {
      expect(m.api.opts().json).toBe(false);
      expect(await busyCode(() => m.api.parseAsync(["items", "list"], { from: "user" }))).toBe(2);
      expect(m.stdout).toEqual([]);
      expect(m.stderr).toHaveLength(1);
      expect(m.stderr[0]).toContain(BUSY.error.message);
    } finally {
      paused.release();
      await running;
    }
  });

  it("does not claim a direct host parse on a sibling when a mount attaches", async () => {
    const m = lateMount(false, false, "detached");
    const paused = gate();
    const host = m.root.command("host");
    host.action(() => paused.wait);
    const running = host.parseAsync([], { from: "user" });
    try {
      m.attach();
      expect(await code(() => m.root.parseAsync(["api", "items", "list"], { from: "user" }))).toBe(0);
      expect(m.calls).toHaveLength(1);
    } finally {
      paused.release();
      await running;
    }
  });

  /** The `code` of what `act` throws, or undefined when it returns. */
  function thrown(act: () => unknown): unknown {
    try {
      act();
    } catch (error) {
      return (error as { code?: unknown }).code;
    }
    return undefined;
  }

  const commandFor =
    (resetBeforeParse: boolean) =>
    (name: string): Command =>
      (resetBeforeParse ? new ResettingCommand(name) : new Command(name))
        .exitOverride()
        .configureOutput({ writeOut: () => undefined, writeErr: () => undefined });

  it("nests a command that holds generated commands under one parent only, so another program never reaches it", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const pause of ["call", "preSubcommand"] as const) {
        const label = `${resetBeforeParse ? "13+" : "12"} ${pause}`;
        const make = commandFor(resetBeforeParse);
        const m = lateMount(resetBeforeParse, false, "detached");
        const first = make("first");
        const second = make("second");
        second.command("noop");
        const third = make("third");
        const fallback = vi.fn();
        third.command("fallback", { isDefault: true }).action(fallback);
        first.addCommand(m.api);
        // A rejected listing must leave both trees and their help intact, including a receiver's existing default.
        expect(thrown(() => second.addCommand(m.api)), label).toBe("CLIFN_OPENAPI_REPARENT");
        expect(thrown(() => second.addCommand(m.items)), label).toBe("CLIFN_OPENAPI_REPARENT");
        expect(thrown(() => third.addCommand(m.api, { isDefault: true, hidden: true })), label).toBe("CLIFN_OPENAPI_REPARENT");
        expect([m.api.parent, m.items.parent], label).toEqual([first, m.api]);
        expect(second.commands.map((command) => command.name()), label).toEqual(["noop"]);
        expect(third.commands.map((command) => command.name()), label).toEqual(["fallback"]);
        expect(first.helpInformation(), label).toContain("api");
        await third.parseAsync([], { from: "user" });
        expect(fallback, label).toHaveBeenCalledOnce();
        const paused = pauseApi(m, pause);
        const running = first.parseAsync(["api", "--profile", "one", "items", "list", "--status", "closed"], { from: "user" });
        await paused.started();
        // The second program does not list api, so its line reaches no generated hook, option or call.
        await expect(
          second.parseAsync(["api", "--profile", "two", "items", "list", "--status", "open"], { from: "user" }),
          label
        ).rejects.toMatchObject({ code: "commander.unknownCommand" });
        paused.release();
        await running;
        paused.kept(label);
        expect(await code(() => first.parseAsync(["api", "items", "list"], { from: "user" })), label).toBe(0);
        expect(m.calls.map((call) => call.input.query.status), label).toEqual(["closed", "open"]);
      }
    }
  });

  it("refuses a second listing of a mount under the same program, and a sole parse through the first runs", async () => {
    for (const resetBeforeParse of [false, true]) {
      const label = resetBeforeParse ? "13+" : "12";
      const m = lateMount(resetBeforeParse);
      const v1 = m.root.command("v1");
      expect(thrown(() => v1.addCommand(m.api)), label).toBe("CLIFN_OPENAPI_REPARENT");
      expect(v1.commands, label).toEqual([]);
      expect(m.api.parent, label).toBe(m.root);
      expect(await code(() => m.root.parseAsync(["--json", "api", "items", "list"], { from: "user" })), label).toBe(0);
      expect(m.stdout.map((line) => JSON.parse(line)), label).toEqual([{ ok: true, data: { ok: "listItems" } }]);
      expect(m.calls.map((call) => call.input.query), label).toEqual([{ status: "open", limit: 20 }]);
    }
  });

  it("refuses to nest a command whose parse is in flight, and nests it once that parse settles", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const pause of ["call", "preSubcommand"] as const) {
        const label = `${resetBeforeParse ? "13+" : "12"} ${pause}`;
        const m = lateMount(resetBeforeParse, false, "detached");
        const paused = pauseApi(m, pause);
        const outer = commandFor(resetBeforeParse)("outer").addCommand(m.root);
        const running = m.api.parseAsync(["--profile", "one", "items", "list", "--status", "closed"], { from: "user" });
        await paused.started();
        expect(thrown(m.attach), label).toBe("CLIFN_OPENAPI_BUSY");
        expect(m.api.parent, label).toBeNull();
        expect(m.root.commands, label).toEqual([]);
        // api has no --json of its own here, so the refusal is in text mode, on stderr.
        const again = ["--profile", "two", "items", "list", "--status", "open"];
        expect(await busyCode(() => m.api.parseAsync(again, { from: "user" })), label).toBe(2);
        expect([m.stdout, m.stderr.join("")], label).toEqual([[], expect.stringContaining(BUSY.error.message)]);
        paused.release();
        await running;
        paused.kept(label);
        // Once it settles, the nesting goes ahead and a parse through the new root starts from the defaults.
        m.attach();
        expect(m.api.parent, label).toBe(m.root);
        expect(await code(() => outer.parseAsync(["root", "api", "items", "list"], { from: "user" })), label).toBe(0);
        expect(m.calls.map((call) => call.input.query), label).toEqual([
          { status: "closed", limit: 20 },
          { status: "open", limit: 20 },
        ]);
      }
    }
  });

  it("refuses a sync parse's hook that nests its own entry, and holds that parse busy until it settles", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const outer of [false, true]) {
        const label = `${resetBeforeParse ? "13+" : "12"}${outer ? " outer" : ""}`;
        const m = lateMount(resetBeforeParse, false, "detached");
        const top = outer ? commandFor(resetBeforeParse)("outer") : m.root;
        const words = (...rest: string[]): string[] => (outer ? ["root", ...rest] : rest);
        const paused = pauseApi(m, "call");
        const nesting: unknown[] = [];
        m.api.hook("preSubcommand", async () => {
          if (nesting.length === 0) {
            nesting.push(thrown(m.attach));
            if (outer) {
              // The root is idle: nesting it is allowed.
              top.addCommand(m.root);
            }
          }
        });
        m.api.parse(["--profile", "one", "items", "list", "--status", "closed"], { from: "user" });
        await paused.started();
        expect(nesting, label).toEqual(["CLIFN_OPENAPI_BUSY"]);
        expect(m.api.parent, label).toBeNull();
        expect(m.root.commands, label).toEqual([]);
        const second = ["--profile", "two", "items", "list", "--status", "open"];
        expect(await busyCode(() => m.api.parseAsync(second, { from: "user" })), label).toBe(2);
        expect([m.stdout, m.stderr.join("")], label).toEqual([[], expect.stringContaining(BUSY.error.message)]);
        paused.release();
        await vi.waitFor(() => expect(m.stdout).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 0));
        process.exitCode = undefined;
        paused.kept(label);
        m.attach();
        expect(await code(() => top.parseAsync(words("api", "items", "list"), { from: "user" })), label).toBe(0);
        expect(m.calls.map((call) => call.input.query.status), label).toEqual(["closed", "open"]);
      }
    }
  });

  it("throws CLIFN_OPENAPI_BUSY to another program whose listener or hook nests a paused parse's command", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const first of ["parseAsync", "parse"] as const) {
        for (const pause of ["call", "preSubcommand"] as const) {
          for (const via of ["listener", "hook"] as const) {
            const label = `${resetBeforeParse ? "13+" : "12"} ${first} ${pause} ${via}`;
            const make = commandFor(resetBeforeParse);
            const m = lateMount(resetBeforeParse, false, "detached");
            const paused = pauseApi(m, pause);
            // Another program, idle when the paused parse started, whose own parse nests api while it runs.
            const other = make("other");
            const host = make("host");
            const parent = via === "listener" ? other : host;
            const nest = (): void => {
              if (!parent.commands.includes(m.api)) {
                parent.addCommand(m.api);
              }
            };
            if (via === "listener") {
              other.option("--attach", "nest api").on("option:attach", nest);
            } else {
              other.addCommand(host);
              other.hook("preSubcommand", nest);
            }
            const line = [via === "listener" ? "--attach" : "host", "api", "--profile", "two", "items", "list", "--status", "open"];
            const firstLine = ["--profile", "one", "items", "list", "--status", "closed"];
            const running =
              first === "parseAsync"
                ? m.api.parseAsync(firstLine, { from: "user" })
                : (m.api.parse(firstLine, { from: "user" }), undefined);
            await paused.started();
            await expect(other.parseAsync(line, { from: "user" }), label).rejects.toMatchObject({ code: "CLIFN_OPENAPI_BUSY" });
            expect(m.api.parent, label).toBeNull();
            expect(parent.commands.includes(m.api), label).toBe(false);
            expect([m.stdout, m.stderr], label).toEqual([[], []]);
            paused.release();
            if (running === undefined) {
              await vi.waitFor(() => expect(m.stdout.length).toBeGreaterThan(0));
            } else {
              await running;
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            process.exitCode = undefined;
            paused.kept(label);
            // Once it settles, the same line nests api and runs it from its defaults.
            expect(await code(() => other.parseAsync(line, { from: "user" })), label).toBe(0);
            expect(m.api.parent, label).toBe(parent);
            expect(m.calls.map((call) => call.input.query), label).toEqual([
              { status: "closed", limit: 20 },
              { status: "open", limit: 20 },
            ]);
          }
        }
      }
    }
  });

  it("refuses to nest one paused generated program under another, and leaves nothing refused once both settle", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const order of ["api first", "cprog first"] as const) {
        const label = `${resetBeforeParse ? "13+" : "12"} ${order}`;
        const a = lateMount(resetBeforeParse, false, "detached");
        const c = lateMount(resetBeforeParse, false, "detached");
        c.api.name("cprog");
        const pausedA = pauseApi(a, "preSubcommand");
        const pausedC = pauseApi(c, "preSubcommand");
        const root2 = commandFor(resetBeforeParse)("root2");
        const runningA = a.api.parseAsync(["--profile", "one", "items", "list", "--status", "closed"], { from: "user" });
        const runningC = c.api.parseAsync(["--profile", "one", "items", "list", "--status", "closed"], { from: "user" });
        await pausedA.started();
        await pausedC.started();
        expect(thrown(() => root2.addCommand(a.api)), label).toBe("CLIFN_OPENAPI_BUSY");
        expect(thrown(() => a.api.addCommand(c.api)), label).toBe("CLIFN_OPENAPI_BUSY");
        expect([a.api.parent, c.api.parent, root2.commands.length, a.api.commands.includes(c.api)], label).toEqual([
          null,
          null,
          0,
          false,
        ]);
        const settle = order === "api first" ? [pausedA, pausedC] : [pausedC, pausedA];
        settle[0].release();
        await (order === "api first" ? runningA : runningC);
        settle[1].release();
        await Promise.all([runningA, runningC]);
        pausedA.kept(label);
        pausedC.kept(label);
        // Nothing stays refused once both settled: the nestings go ahead and each run starts from its defaults.
        root2.addCommand(a.api);
        a.api.addCommand(c.api);
        expect([a.api.parent, c.api.parent], label).toEqual([root2, a.api]);
        expect(await code(() => root2.parseAsync(["api", "items", "list"], { from: "user" })), label).toBe(0);
        expect(await code(() => root2.parseAsync(["api", "cprog", "items", "list"], { from: "user" })), label).toBe(0);
        expect(a.calls.map((call) => call.input.query.status), label).toEqual(["closed", "open"]);
        expect(c.calls.map((call) => call.input.query.status), label).toEqual(["closed", "open"]);
      }
    }
  });

  it("prints nothing for a refused nesting, whatever output mode the program that asked had parsed", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const pause of ["call", "preSubcommand"] as const) {
        const label = `${resetBeforeParse ? "13+" : "12"} ${pause}`;
        const m = lateMount(resetBeforeParse, false, "detached");
        const paused = pauseApi(m, pause);
        const other = commandFor(resetBeforeParse)("other").option("--json", "print one JSON result document on stdout");
        other.option("--attach", "nest api").on("option:attach", () => {
          other.addCommand(m.api);
        });
        const running = m.api.parseAsync(["--profile", "one", "items", "list", "--status", "closed"], { from: "user" });
        await paused.started();
        // The error is the asking program's to handle; the paused run's output is left alone.
        await expect(other.parseAsync(["--json", "--attach", "api", "items", "list"], { from: "user" }), label).rejects.toMatchObject({
          code: "CLIFN_OPENAPI_BUSY",
        });
        expect([m.stdout, m.stderr], label).toEqual([[], []]);
        paused.release();
        await running;
        paused.kept(label);
        expect(m.stderr, label).toEqual([]);
      }
    }
  });

  it("starts an idle tree nested under a busy root by that parse's hook from its defaults, and fails a flag the root claims", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const conflict of [false, true]) {
        const label = `${resetBeforeParse ? "13+" : "12"}${conflict ? " conflict" : ""}`;
        const m = lateMount(resetBeforeParse, false, "early");
        const tree = commandFor(resetBeforeParse)("bapi");
        const treeQueries: unknown[] = [];
        commandsFromOpenApi(loadSpec(), {
          program: tree,
          include: ["listUsers"],
          call: async (operationId, input) => {
            treeQueries.push(input.query);
            return { status: 200, data: { ok: operationId } };
          },
          stdin: terminalStdin(),
          runnerOptions: { stdout: (text) => m.stdout.push(text), stderr: (text) => m.stderr.push(text) },
        });
        expect(await code(() => tree.parseAsync(["users", "list", "--page-size", "9"], { from: "user" })), label).toBe(0);
        m.stdout.length = 0;
        if (conflict) {
          m.root.option("--page-size <n>", "host page size");
        }
        const nesting: unknown[] = [];
        m.root.hook("preSubcommand", () => {
          if (nesting.length === 0) {
            nesting.push(thrown(() => m.api.addCommand(tree)));
          }
        });
        const exit = await code(() => m.root.parseAsync(["--json", "api", "bapi", "users", "list"], { from: "user" }));
        expect(nesting, label).toEqual([undefined]);
        expect(tree.parent, label).toBe(m.api);
        if (conflict) {
          expect(exit, label).toBe(2);
          expect(m.stdout.map((line) => JSON.parse(line)), label).toEqual([
            {
              ok: false,
              error: { code: "CLIFN_OPENAPI_NAME_CONFLICT", message: expect.stringContaining("--page-size is an option of a command") },
            },
          ]);
          expect(treeQueries, label).toEqual([{ pageSize: 9 }]);
        } else {
          expect(exit, label).toBe(0);
          expect(m.stdout.map((line) => JSON.parse(line)), label).toEqual([{ ok: true, data: { ok: "listUsers" } }]);
          expect(treeQueries, label).toEqual([{ pageSize: 9 }, {}]);
        }
      }
    }
  });

  it("rejects a program or a command above it that the boundary cannot guard, at generation and at nesting", async () => {
    const generate = (program: Command): unknown[] => {
      try {
        commandsFromOpenApi(loadSpec(), { program, include: ["Items"], call: async () => ({ status: 200, data: {} }) });
      } catch (error) {
        return [error instanceof OpenApiGenerationError, (error as { code?: unknown }).code];
      }
      return [];
    };
    const SEALED = [true, "CLIFN_OPENAPI_SEALED_COMMAND"];
    for (const resetBeforeParse of [false, true]) {
      const label = resetBeforeParse ? "13+" : "12";
      const make = commandFor(resetBeforeParse);
      const frozen = Object.preventExtensions(make("api"));
      expect(generate(frozen), label).toEqual(SEALED);
      expect(frozen.commands, label).toEqual([]);
      const sealedTop = make("top");
      const under = make("api");
      sealedTop.addCommand(under);
      Object.seal(sealedTop);
      expect(generate(under), label).toEqual(SEALED);
      expect(under.commands, label).toEqual([]);
      const fixed = make("api");
      Object.defineProperty(fixed, "parent", { value: null, writable: true, configurable: false });
      expect(generate(fixed), label).toEqual(SEALED);
      expect(fixed.commands, label).toEqual([]);

      // At nesting: under a frozen command, or under a command whose parent is sealed.
      const m = lateMount(resetBeforeParse, false, "detached");
      const frozenRoot = Object.preventExtensions(make("frozen"));
      expect(thrown(() => frozenRoot.addCommand(m.api)), label).toBe("CLIFN_OPENAPI_SEALED_COMMAND");
      expect(frozenRoot.commands, label).toEqual([]);
      const top = make("top");
      const mid = make("mid");
      top.addCommand(mid);
      Object.seal(top);
      expect(thrown(() => mid.addCommand(m.api)), label).toBe("CLIFN_OPENAPI_SEALED_COMMAND");
      expect(mid.commands, label).toEqual([]);
      expect(m.api.parent, label).toBeNull();
      // The mount itself still runs.
      expect(await code(() => m.api.parseAsync(["items", "list"], { from: "user" })), label).toBe(0);
      expect(m.calls.map((call) => call.input.query), label).toEqual([{ status: "open", limit: 20 }]);
    }
  });

  it("fails a run whose generated flag a hook of the same parse gave to a command above it, before that command parses", async () => {
    const conflict = (flag: string) => ({
      ok: false,
      error: { code: "CLIFN_OPENAPI_NAME_CONFLICT", message: expect.stringContaining(`--${flag} is an option of a command`) },
    });
    for (const resetBeforeParse of [false, true]) {
      for (const [flag, line] of [
        ["limit", ["items", "list", "--limit", "5"]],
        ["data", ["items", "create", "--data", '{"name":"x"}']],
      ] as const) {
        for (const json of [true, false]) {
          const label = `${resetBeforeParse ? "13+" : "12"} ${flag} ${json ? "json" : "text"}`;
          const m = lateMount(resetBeforeParse, false, "early");
          const parsed: string[] = [];
          const hooked: string[] = [];
          let added = false;
          m.root.hook("preSubcommand", async () => {
            if (!added) {
              added = true;
              // The items group's own argParser and hook would run if items parsed this line.
              m.items.addOption(
                new Option(`--${flag} <value>`, "host option").argParser((value: string) => {
                  parsed.push(value);
                  return value;
                })
              );
            }
          });
          m.items.hook("preSubcommand", () => {
            hooked.push("items preSubcommand");
          });
          const actions: unknown[] = [];
          m.root.hook("preAction", () => {
            actions.push("preAction");
          });
          const words = json ? ["--json", "api", ...line] : ["api", ...line];
          expect(await code(() => m.root.parseAsync(words, { from: "user" })), label).toBe(2);
          if (json) {
            expect(m.stdout.map((text) => JSON.parse(text)), label).toEqual([conflict(flag)]);
            expect(m.stderr, label).toEqual([]);
          } else {
            expect(m.stdout, label).toEqual([]);
            expect(m.stderr.join("").trimEnd().split("\n"), label).toEqual([
              expect.stringContaining(`--${flag} is an option of a command`),
            ]);
          }
          expect(parsed, label).toEqual([]);
          expect(hooked, label).toEqual([]);
          expect(m.calls, label).toEqual([]);
          expect(actions, label).toEqual([]);
          // The next line is refused when it reaches items, before items parses. Its output mode is what the root parsed:
          // commander 12 keeps the earlier --json, as it would for a run that was not refused.
          m.stdout.length = 0;
          m.stderr.length = 0;
          expect(await code(() => m.root.parseAsync(["api", ...line], { from: "user" })), label).toBe(2);
          expect([...m.stdout, ...m.stderr].join(""), label).toContain(`--${flag} is an option of a command`);
          expect(parsed, label).toEqual([]);
          expect(hooked, label).toEqual([]);
          expect(m.calls, label).toEqual([]);
        }
      }
    }
  });

  it("refuses every parse while a command above a generated one claims its flag, nested or given the option after generation", async () => {
    const conflict = (flag: string) => ({
      ok: false,
      error: { code: "CLIFN_OPENAPI_NAME_CONFLICT", message: expect.stringContaining(`--${flag} is an option of a command`) },
    });
    for (const resetBeforeParse of [false, true]) {
      const label = resetBeforeParse ? "13+" : "12";
      // Nested under a root that already has --status.
      const nested = lateMount(resetBeforeParse, false, "detached");
      nested.root.option("--status <text>", "host status");
      nested.attach();
      const words = ["--json", "api", "items", "list", "--status", "closed"];
      expect(await code(() => nested.root.parseAsync(words, { from: "user" })), label).toBe(2);
      expect(await code(() => nested.list.parseAsync(["--json"], { from: "user" })), label).toBe(2);
      expect(nested.stdout.map((line) => JSON.parse(line)), label).toEqual([conflict("status"), conflict("status")]);
      expect(nested.root.opts().status, label).toBeUndefined();
      expect(nested.calls, label).toEqual([]);

      // The root nested under an outer command that has --data, which createItem's --data would lose to.
      const outer = lateMount(resetBeforeParse, false);
      const top = new Command("outer").option("--data <json>", "host data");
      top.addCommand(outer.root);
      expect(await code(() => top.parseAsync(["root", "--json", "api", "items", "list"], { from: "user" })), label).toBe(2);
      expect(outer.stdout.map((line) => JSON.parse(line)), label).toEqual([conflict("data")]);
      expect(outer.calls, label).toEqual([]);

      // An option added to the root after a run: refused from then on, in text mode on stderr.
      const added = lateMount(resetBeforeParse, false, "early");
      expect(await code(() => added.root.parseAsync(["api", "items", "list"], { from: "user" })), label).toBe(0);
      added.root.option("--limit <n>", "host limit");
      expect(await code(() => added.root.parseAsync(["api", "items", "list", "--limit", "5"], { from: "user" })), label).toBe(2);
      expect(added.stderr.join(""), label).toContain("--limit is an option of a command");
      expect(added.calls.map((call) => call.input.query), label).toEqual([{ status: "open", limit: 20 }]);
    }
  });

  /** A root with --json, a host status command and an api mount (Items, listUsers), for the route-scoped conflict check. */
  function routeTree(resetBeforeParse: boolean) {
    const make = commandFor(resetBeforeParse);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const help: string[] = [];
    const calls: { operationId: string; query: unknown }[] = [];
    const ran: string[] = [];
    const parsed: string[] = [];
    const root = make("root")
      .exitOverride()
      .configureOutput({ writeOut: (text) => help.push(text), writeErr: () => undefined })
      .option("--json", "print one JSON result document on stdout");
    root.command("status").action(() => {
      ran.push("status");
    });
    const generate = (program: Command, include: string[]): Command[] =>
      commandsFromOpenApi(loadSpec(), {
        program,
        include,
        call: async (operationId, input) => {
          calls.push({ operationId, query: input.query });
          return { status: 200, data: { ok: operationId } };
        },
        stdin: terminalStdin(),
        runnerOptions: { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
      }) as Command[];
    const api = make("api");
    root.addCommand(api);
    generate(api, ["Items", "listUsers"]);
    /** A host --limit whose argParser records each value it parses. */
    const limit = (): Option =>
      new Option("--limit <n>", "host limit").argParser((value: string) => {
        parsed.push(value);
        return value;
      });
    const run = (words: string[]): Promise<number> => code(() => root.parseAsync(words, { from: "user" }));
    return { make, root, api, generate, limit, run, stdout, stderr, help, calls, ran, parsed };
  }

  /** Expects exactly one --limit NAME_CONFLICT, as one document (JSON) or one stderr line (text), and clears both. */
  function expectLimitConflict(t: { stdout: string[]; stderr: string[] }, json: boolean, label: string): void {
    if (json) {
      expect(
        t.stdout.map((text) => JSON.parse(text)),
        label
      ).toEqual([
        {
          ok: false,
          error: { code: "CLIFN_OPENAPI_NAME_CONFLICT", message: expect.stringContaining("--limit is an option of a command") },
        },
      ]);
      expect(t.stderr, label).toEqual([]);
    } else {
      expect(t.stdout, label).toEqual([]);
      expect(t.stderr.join("").trimEnd().split("\n"), label).toEqual([expect.stringContaining("--limit is an option of a command")]);
    }
    t.stdout.length = 0;
    t.stderr.length = 0;
  }

  it("leaves a line alone whose route never reaches the command that claims a generated flag, and refuses one that does", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const json of [false, true]) {
        const label = `${resetBeforeParse ? "13+" : "12"} ${json ? "json" : "text"}`;
        const t = routeTree(resetBeforeParse);
        const other = t.make("other");
        t.root.addCommand(other);
        t.generate(other, ["listItems"]);
        // After generation, the api mount claims items list's --limit.
        t.api.addOption(t.limit());
        const words = (...rest: string[]): string[] => (json ? ["--json", ...rest] : rest);
        expect(await t.run(words("status")), label).toBe(0);
        expect(t.ran, label).toEqual(["status"]);
        expect(await t.run(words("other", "items", "list", "--limit", "5")), label).toBe(0);
        expect(t.calls, label).toEqual([{ operationId: "listItems", query: { status: "open", limit: 5 } }]);
        await expect(t.root.parseAsync(["--help"], { from: "user" }), label).rejects.toMatchObject({ code: "commander.helpDisplayed" });
        expect(t.help.join(""), label).toContain("Usage: root");
        t.stdout.length = 0;
        t.stderr.length = 0;
        // A line through api is refused before api parses: its argParser never runs, and nothing is called.
        expect(await t.run(words("api", "items", "list", "--limit", "5")), label).toBe(2);
        expectLimitConflict(t, json, label);
        expect(t.parsed, label).toEqual([]);
        expect(t.calls, label).toHaveLength(1);
        expect(t.ran, label).toEqual(["status"]);
      }
    }
  });

  it("checks a claimer below the entry when the parse reaches it, a generated command used as a mount included", async () => {
    for (const resetBeforeParse of [false, true]) {
      for (const json of [false, true]) {
        const label = `${resetBeforeParse ? "13+" : "12"} ${json ? "json" : "text"}`;
        const words = (...rest: string[]): string[] => (json ? ["--json", ...rest] : rest);
        // A hook of the first parse gives the items group a --limit.
        const grouped = routeTree(resetBeforeParse);
        const items = findCommand(grouped.api, ["items"]);
        let added = false;
        grouped.root.hook("preSubcommand", () => {
          if (!added) {
            added = true;
            items.addOption(grouped.limit());
          }
        });
        expect(await grouped.run(words("api", "users", "list", "--page-size", "3")), label).toBe(0);
        expect(added, label).toBe(true);
        expect(grouped.calls, label).toEqual([{ operationId: "listUsers", query: { pageSize: 3 } }]);
        grouped.stdout.length = 0;
        expect(await grouped.run(words("api", "items", "list", "--limit", "5")), label).toBe(2);
        expectLimitConflict(grouped, json, label);
        expect(grouped.parsed, label).toEqual([]);
        expect(grouped.calls, label).toHaveLength(1);

        // A generated command (users list) used as the mount of another call; a hook of the root gives it a --limit.
        const nested = routeTree(resetBeforeParse);
        const usersList = findCommand(nested.api, ["users", "list"]);
        nested.generate(usersList, ["listItems"]);
        expect(await nested.run(words("api", "users", "list", "items", "list", "--limit", "4")), label).toBe(0);
        expect(nested.calls, label).toEqual([{ operationId: "listItems", query: { status: "open", limit: 4 } }]);
        nested.stdout.length = 0;
        nested.root.hook("preSubcommand", () => {
          if (usersList.options.every((option) => option.long !== "--limit")) {
            usersList.addOption(nested.limit());
          }
        });
        expect(await nested.run(words("api", "users", "list", "items", "list", "--limit", "5")), label).toBe(2);
        expectLimitConflict(nested, json, label);
        expect(nested.parsed, label).toEqual([]);
        expect(nested.calls, label).toHaveLength(1);
      }
    }
  });

  it("refuses a parse of the root while one entered through the mount is in flight", async () => {
    for (const resetBeforeParse of [false, true]) {
      const m = lateMount(resetBeforeParse);
      const { wait, release } = gate();
      m.pauses.push(() => wait);
      const running = m.api.parseAsync(["items", "list", "--status", "closed"], { from: "user" });
      await vi.waitFor(() => expect(m.calls).toHaveLength(1));
      expect(await busyCode(() => m.root.parseAsync(["--json", "api", "items", "list"], { from: "user" }))).toBe(2);
      expect(m.stdout.map((line) => JSON.parse(line))).toEqual([BUSY]);
      release();
      await running;
      expect(await code(() => m.root.parseAsync(["api", "items", "list"], { from: "user" }))).toBe(0);
      expect(m.calls.map((call) => call.input.query)).toEqual([
        { status: "closed", limit: 20 },
        { status: "open", limit: 20 },
      ]);
    }
  });
});

describe("commandsFromOpenApi: cursor paging", () => {
  const operationId = "listPagedItems";
  const command = ["paged-items", "list"];
  const paging = { [operationId]: { cursorParam: "pageToken", nextField: "nextCursor" } };

  function paged(options: HarnessOptions = {}): Harness {
    return harness({
      include: [operationId, "getItem"],
      paging,
      respond: (_, { query }) => {
        const page = query.pageToken === undefined ? 1 : Number(query.pageToken);
        return { status: 200, data: { items: [{ id: page }], nextCursor: page < 3 ? String(page + 1) : null } };
      },
      ...options,
    });
  }

  function pageCapWarning(limit: number): string {
    return `${JSON.stringify({
      level: "warn",
      message: `Reached --max-pages (${limit}) with more pages available.`,
      details: { maxPages: limit },
    })}\n`;
  }

  it.each([
    [[], [undefined, "2", "3"], [{ id: 1 }, { id: 2 }, { id: 3 }], []],
    [["--max-pages", "2"], [undefined, "2"], [{ id: 1 }, { id: 2 }], [pageCapWarning(2)]],
    [["--max-pages", "3"], [undefined, "2", "3"], [{ id: 1 }, { id: 2 }, { id: 3 }], []],
    [["--cursor", "2"], ["2", "3"], [{ id: 2 }, { id: 3 }], []],
  ])("collects pages in one JSON document with flags %j", async (flags, cursors, items, stderr) => {
    const h = paged();
    expect(await h.run(...command, "--all", "--json", "--limit", "5", ...flags)).toBe(0);
    expect(h.calls).toEqual(cursors.map((pageToken) => ({
      operationId,
      input: { params: {}, query: pageToken === undefined ? { limit: 5 } : { limit: 5, pageToken }, body: undefined },
    })));
    expect(h.stdout).toEqual([`${JSON.stringify({ ok: true, data: items })}\n`]);
    expect(h.stderr).toEqual(stderr);
  });

  it.each([
    [[], { limit: 20 }],
    [["--all"], { limit: 20 }],
    [["--cursor", "x"], { limit: 20, pageToken: "x" }],
  ])("allows a spec-required cursor to be omitted or passed with flags %j", async (flags, query) => {
    const spec = loadSpec();
    spec.paths["/items/paged"].get.parameters[0].required = true;
    const h = paged({ spec, respond: () => ({ status: 200, data: { items: [] } }) });
    expect(await h.run(...command, "--json", ...flags)).toBe(0);
    expect(h.calls.map(({ input }) => input.query)).toEqual([query]);
  });

  it.each([false, true])("resets paging options before the next parse (Commander reset %s)", async (resetBeforeParse) => {
    const h = paged({ resetBeforeParse });
    expect(await h.run(...command, "--all", "--max-pages", "1", "--cursor", "2", "--json")).toBe(0);
    expect(await h.run(...command, "--cursor", "2", "--json")).toBe(0);
    expect(await h.run(...command, "--all", "--json")).toBe(0);
    expect(h.calls.map(({ input }) => input.query.pageToken)).toEqual(["2", "2", undefined, "2", "3"]);
    expect(h.stdout.map((line) => JSON.parse(line).data)).toEqual([
      [{ id: 2 }], { items: [{ id: 2 }], nextCursor: "3" }, [{ id: 1 }, { id: 2 }, { id: 3 }],
    ]);
    expect(findCommand(h.program, ["items", "get"]).options.map((option) => option.long)).not.toContain("--all");
  });

  it("stops at the ten-page default even while the service returns more cursors", async () => {
    let page = 0;
    const h = paged({ respond: () => ({ status: 200, data: { items: [++page], nextCursor: "next" } }) });
    expect(await h.run(...command, "--all", "--json")).toBe(0);
    expect(h.calls).toHaveLength(10);
    expect(h.stdout).toEqual(['{"ok":true,"data":[1,2,3,4,5,6,7,8,9,10]}\n']);
    expect(h.stderr).toEqual([pageCapWarning(10)]);
  });

  it("keeps the cap notice on stderr in text mode", async () => {
    const h = paged();
    expect(await h.run(...command, "--all", "--max-pages", "1")).toBe(0);
    expect(h.stdout).toEqual(["id\n--\n1 \n"]);
    expect(h.stderr).toEqual(["Warning: Reached --max-pages (1) with more pages available.\n"]);
  });

  const pagingFixture = new URL("./fixtures/openapi-paging.mjs", import.meta.url);
  const cappedPageArgs = [...command, "--all", "--max-pages", "1"];

  async function runPagingFixture(
    flags: string[],
    scenario: "default" | "default-worker-stderr" | "corked-worker-stderr" | "shared-worker-stderr" | "worker-origin-stderr"
      | "backpressure" | "queued-stderr" | "corked-stderr"
      | "queued-corked-stderr" | "uncork-stderr" | "uncork-on-idle" | "stalled-stderr" | "active-corked-stderr" | "active-stalled-stderr"
      | "early-uncork-on-idle" | "late-uncork-on-idle" | "explicit-continuous-stderr" | "explicit-periodic-stderr" | "short-write"
      | "independent-default" | "independent-custom" | "stalled" | "formatting-failure",
    closeStderr: boolean,
    runs = 1,
  ): Promise<{ stdout: string; stderr: string; exit: unknown[]; warningWhileProducing?: true }> {
    const args = [fileURLToPath(pagingFixture), scenario, String(runs), ...cappedPageArgs, ...flags];
    const child = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      timeout: 5000,
    });
    const exited = once(child, "close");
    let stdout = "";
    let stderr = "";
    let warningWhileProducing: true | undefined;
    if (scenario === "explicit-continuous-stderr") {
      child.once("message", (message: { warningWritten?: boolean }) => {
        if (message.warningWritten) {
          warningWhileProducing = true;
          child.send("stop");
        }
      });
    }
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    const pausedStderr = scenario === "backpressure" || scenario === "queued-stderr"
      || scenario === "queued-corked-stderr" || scenario === "uncork-on-idle";
    if (closeStderr && !pausedStderr) {
      const stderrClosed = once(child.stderr, "close");
      child.stderr.destroy();
      await stderrClosed;
    } else {
      if (pausedStderr) {
        child.stderr.pause();
        // Let the command reach the full pipe before resuming or closing the reader.
        child.once("message", () => setTimeout(() => {
          if (closeStderr) child.stderr.destroy();
          else child.stderr.resume();
        }, 200));
      }
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    }
    child.stdin.end();
    const exit = await exited;
    return warningWhileProducing ? { stdout, stderr, exit, warningWhileProducing } : { stdout, stderr, exit };
  }

  const capOutput = [
    { flags: [], stdout: "id\n--\n1 \n", stderr: "Warning: Reached --max-pages (1) with more pages available.\n" },
    { flags: ["--json"], stdout: '{"ok":true,"data":[{"id":1}]}\n', stderr: pageCapWarning(1) },
  ];

  it.each(capOutput)("delivers complete cap notices without disturbing stderr owners ($flags)", async ({ flags, stdout, stderr }) => {
    for (const scenario of ["default", "default-worker-stderr", "corked-worker-stderr"] as const) {
      const open = await runPagingFixture(flags, scenario, false);
      const closed = await runPagingFixture(flags, scenario, true);
      expect(open, scenario).toEqual({ stdout, stderr, exit: [0, null] });
      expect(closed, scenario).toEqual({ stdout, stderr: "", exit: [0, null] });
    }

    const shortWrite = await runPagingFixture(flags, "short-write", false, 2);
    expect(shortWrite).toEqual({ stdout: stdout.repeat(2), stderr: stderr.repeat(2), exit: [0, null] });

    // Filling the inherited descriptor directly requires a nonblocking POSIX pipe.
    if (process.platform !== "win32") {
      const fullPipe = await runPagingFixture(flags, "backpressure", false);
      expect(fullPipe.exit).toEqual([0, null]);
      expect(fullPipe.stdout).toBe(stdout);
      expect(fullPipe.stderr).toMatch(/^x+/);
      expect(fullPipe.stderr.replace(/^x+/, "")).toBe(stderr);
    }

    // Cork before the handshake so a paused Windows pipe can drain once the reader resumes.
    const queue = process.platform === "win32" ? "queued-corked-stderr" : "queued-stderr";
    const record = `${JSON.stringify({ level: "info", message: "queued", pad: "x".repeat(1024 * 1024) })}\n`;
    for (const scenario of new Set([queue, "queued-corked-stderr", "uncork-on-idle"] as const)) {
      const open = await runPagingFixture(flags, scenario, false);
      expect(open.exit, scenario).toEqual([0, null]);
      expect(open.stdout, scenario).toBe(stdout);
      expect(open.stderr.startsWith(record), scenario).toBe(true);
      expect(open.stderr.slice(record.length), scenario).toBe(stderr);
    }
    const closedQueue = await runPagingFixture(flags, queue, true);
    expect(closedQueue).toEqual({ stdout, stderr: "", exit: [0, null] });

    const periodic = await runPagingFixture(flags, "explicit-periodic-stderr", false);
    const hostRecord = (sequence: number) => `${JSON.stringify({ kind: "host", sequence })}\n`;
    expect(periodic).toEqual({
      stdout,
      stderr: hostRecord(1) + hostRecord(2) + stderr + hostRecord(3) + hostRecord(4),
      exit: [0, null],
    });

    const idleRecord = '{"kind":"record","message":"host"}\n';
    const scenarios = [
      ["shared-worker-stderr", idleRecord + stderr],
      ["worker-origin-stderr", idleRecord + stderr],
      ["early-uncork-on-idle", idleRecord + stderr],
      ["late-uncork-on-idle", idleRecord + stderr],
      ["corked-stderr", ""],
      ["stalled-stderr", ""],
    ] as const;
    for (const [scenario, expectedStderr] of scenarios) {
      const result = await runPagingFixture(flags, scenario, false);
      expect(result, scenario).toEqual({ stdout, stderr: expectedStderr, exit: [0, null] });
    }

    const runs = 12;
    for (const scenario of ["default", "uncork-stderr"] as const) {
      const result = await runPagingFixture(flags, scenario, false, runs);
      const prefix = scenario === "uncork-stderr" ? '{"level":"info","message":"corked"}\n' : "";
      expect(result, scenario).toEqual({ stdout: stdout.repeat(runs), stderr: prefix + stderr.repeat(runs), exit: [0, null] });
    }

    const worker = new Worker(pagingFixture, {
      argv: ["explicit-worker-stderr", "1", ...cappedPageArgs, ...flags],
      stdin: true,
      stdout: true,
      stderr: true,
    });
    const exited = once(worker, "exit", { signal: AbortSignal.timeout(5000) });
    let workerOut = "";
    let workerErr = "";
    worker.stdout.setEncoding("utf8").on("data", (chunk: string) => { workerOut += chunk; });
    worker.stderr.setEncoding("utf8").on("data", (chunk: string) => { workerErr += chunk; });
    worker.stdin.end();
    try {
      expect(await exited).toEqual([0]);
      expect(workerOut).toBe(stdout);
      expect(workerErr).toBe(stderr);
    } finally {
      await worker.terminate();
    }
  }, 35_000);

  it.each(capOutput)("uses an explicit writer while the host stderr queue is stalled ($flags)", async ({ flags, stdout, stderr }) => {
    for (const scenario of ["active-corked-stderr", "active-stalled-stderr"] as const) {
      const result = await runPagingFixture(flags, scenario, false);
      expect(result, scenario).toEqual({ stdout, stderr, exit: [0, null] });
    }
  }, 15_000);

  it.each(capOutput)("uses an explicit writer while the host continues producing stderr records ($flags)", async ({ flags, stdout, stderr }) => {
    const result = await runPagingFixture(flags, "explicit-continuous-stderr", false);
    expect(result.exit).toEqual([0, null]);
    expect(result.stdout).toBe(stdout);
    expect(result.warningWhileProducing).toBe(true);
    const lines = result.stderr.trimEnd().split("\n");
    expect(lines[2] + "\n").toBe(stderr);
    expect(lines.filter((line) => line + "\n" === stderr)).toHaveLength(1);
    const records = lines.filter((_, index) => index !== 2);
    expect(records.length).toBeGreaterThanOrEqual(2);
    for (const [index, line] of records.entries()) {
      expect(JSON.parse(line)).toEqual({ kind: "record", index: index + 1, pad: "x".repeat(16 * 1024) });
    }
  }, 15_000);

  it.each(capOutput)("leaves unrelated stderr failures visible ($flags)", async ({ flags, stdout }) => {
    for (const scenario of ["independent-default", "independent-custom"] as const) {
      const result = await runPagingFixture(flags, scenario, true);
      expect(result, scenario).toEqual({ stdout, stderr: "", exit: [1, null] });
    }
  }, 15_000);

  it("exits without leaving a stderr listener when a custom writer stalls", async () => {
    const result = await runPagingFixture(["--json"], "stalled", false);
    expect(result).toEqual({
      stdout: '{"ok":true,"data":[{"id":1}]}\n',
      stderr: "",
      exit: [0, null],
    });
  }, 10_000);

  it("preserves the successful JSON result if formatting the cap notice throws", async () => {
    const result = await runPagingFixture(["--json"], "formatting-failure", false);
    expect(result).toEqual({
      stdout: '{"ok":true,"data":[{"id":1}]}\n',
      stderr: "",
      exit: [0, null],
    });
  }, 10_000);

  it.each([
    { flags: [], stdout: "id\n--\n1 \n" },
    { flags: ["--json"], stdout: '{"ok":true,"data":[{"id":1}]}\n' },
  ])("keeps successful capped output with quiet or failing stderr ($flags)", async ({ flags, stdout }) => {
    const writeFailure = () => { throw new Error("stderr unavailable"); };
    const rejectWrite = vi.fn((_resolve: unknown, reject: (error: Error) => void) => {
      reject(new Error("stderr unavailable"));
    });
    for (const write of [writeFailure, () => ({ then: rejectWrite })]) {
      const stderr = vi.fn(write);
      const h = paged({ runnerOptions: { stderr } });
      const args = [...command, "--all", "--max-pages", "1", ...flags];
      expect(await h.run(...args)).toBe(0);
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(await h.run(...args, "--quiet")).toBe(0);
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(h.stdout).toEqual([stdout, stdout]);
    }
    expect(rejectWrite).toHaveBeenCalledTimes(1);
  });

  it.each([
    { flags: ["--max-pages"] },
    { flags: ["--max-pages", "--json"] },
    { flags: ["--max-pages", "-1"] },
    { flags: ["--max-pages=-1"] },
    { flags: ["--max-pages", "invalid"] },
    { flags: ["--max-pages=0"] },
    { flags: ["--max-pages=1.5"] },
    { flags: ["--max-pages=9007199254740992"] },
  ])("rejects an invalid page limit $flags before calling", async ({ flags }) => {
    const h = paged();
    const json = flags.includes("--json") ? [] : ["--json"];
    expect(await h.run(...command, "--all", ...flags, ...json)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.stdout).toEqual([
      '{"ok":false,"error":{"code":"CLIFN_OPENAPI_INVALID_PAGE_LIMIT","message":"--max-pages needs a positive safe integer."}}\n',
    ]);
    expect(h.stderr).toEqual([]);
  });

  it("outputs the HTTP problem alone when a later page is forbidden", async () => {
    const h = paged({
      respond: (_, { query }) => query.pageToken
        ? { status: 403, data: { detail: "Page forbidden." } }
        : { status: 200, data: { items: [{ id: 1 }], nextCursor: "2" } },
    });
    expect(await h.run(...command, "--all")).toBe(4);
    expect(h.calls.map(({ input }) => input.query.pageToken)).toEqual([undefined, "2"]);
    expect(h.stdout).toEqual([]);
    expect(h.stderr).toEqual(["Error: Page forbidden. (CLIFN_HTTP_FORBIDDEN, HTTP 403)\n"]);
  });

  it("continues past an empty page and prints the collected list as one table", async () => {
    const h = paged({
      respond: (_, { query }) => query.pageToken
        ? { status: 200, data: { items: [{ id: "it-2" }] } }
        : { status: 200, data: { items: [], nextCursor: "2" } },
    });
    expect(await h.run(...command, "--all")).toBe(0);
    expect(h.calls.map(({ input }) => input.query.pageToken)).toEqual([undefined, "2"]);
    expect(h.stdout).toEqual(["id  \n----\nit-2\n"]);
    expect(h.stderr).toEqual([]);
  });

  it.each([
    [{ nextCursor: "2" }, "missing items", []],
    [{ items: [], nextCursor: 2 }, "non-string cursor", []],
    [{ items: [], nextCursor: 2 }, "non-string cursor at the cap", ["--max-pages", "1"]],
  ])("reports a malformed page as a single error (%j, %s)", async (data, _reason, flags) => {
    const h = paged({ respond: () => ({ status: 200, data }) });
    expect(await h.run(...command, "--all", "--cursor", "1", "--json", ...flags)).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(h.stdout.map((line) => JSON.parse(line))).toEqual([
      { ok: false, error: { code: "CLIFN_OPENAPI_INVALID_RESPONSE", message: expect.any(String) } },
    ]);
    expect(h.stderr).toEqual([]);
  });

  it("refuses a host option taking the page limit flag, including one added after generation", async () => {
    const h = paged();
    const program = new Command().option("--max-pages <count>");
    expect(() => commandsFromOpenApi(loadSpec(), { program, include: [operationId], paging, call: () => ({ status: 200 }) }))
      .toThrow(expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT" }));
    expect(program.commands).toEqual([]);

    h.program.option("--max-pages <count>");
    expect(await h.run(...command, "--all", "--max-pages", "1", "--json")).toBe(2);
    expect(h.stdout.map((line) => JSON.parse(line).error.code)).toEqual(["CLIFN_OPENAPI_NAME_CONFLICT"]);
    expect(h.calls).toEqual([]);
  });

  it("reserves generated paging options only for the configured operation", async () => {
    const spec = loadSpec();
    spec.paths["/items/paged"].get.parameters.push({ name: "all", in: "query", schema: { type: "boolean" } });
    expect(() => paged({ spec })).toThrow(expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT" }));
    const h = paged({ spec, paging: undefined });
    expect(await h.run(...command, "--all", "true", "--json")).toBe(0);
    expect(h.calls[0].input.query).toEqual({ all: true, limit: 20 });
  });
});

describe("commandsFromOpenApi: results and problems", () => {
  it("prints an object list as a table and a record as key-value lines", async () => {
    const h = harness({
      respond: (operationId) => ({
        status: 200,
        data: operationId === "listItems"
          ? [{ id: "it-1" }, { id: "it-2", name: "two\nlines" }]
          : { id: "it-1", active: true, tags: ["demo"] },
      }),
    });
    expect(await h.run("items", "list")).toBe(0);
    expect(await h.run("items", "get", "it-1")).toBe(0);
    expect(h.stdout).toEqual([
      "id   | name        \n---- | ------------\nit-1 |             \nit-2 | two\\x0alines\n",
      'id: it-1\nactive: true\ntags: ["demo"]\n',
    ]);
    expect(h.stderr).toEqual([]);
  });

  it("prints a large table in full", async () => {
    const count = 150_000;
    const rows = Array.from({ length: count }, (_, index) => ({ id: index === count - 1 ? 99 : 1 }));
    const h = harness({ respond: () => ({ status: 200, data: rows }) });
    expect(await h.run("items", "list")).toBe(0);
    expect(h.stdout).toEqual([`id\n--\n${"1 \n".repeat(count - 1)}99\n`]);
    expect(h.stderr).toEqual([]);
  });

  const circular: unknown[] = [];
  circular.push(circular);
  it.each([
    ["a scalar BigInt", 9007199254740993n, "value: 9007199254740993\n"],
    ["a BigInt table cell", [{ id: 1n }], "id\n--\n1 \n"],
    ["a circular record field", { loop: circular }, 'loop: ["[Circular]"]\n'],
    ["a list of dates", [new Date(0)], 'value: ["1970-01-01T00:00:00.000Z"]\n'],
    ["a record with toJSON", { raw: "hidden", toJSON: () => ({ label: "projected" }) }, "label: projected\n"],
    ["a sparse list", Array<unknown>(1), "value: [null]\n"],
  ])("prints %s from its JSON representation", async (_, data, expected) => {
    const h = harness({ respond: () => ({ status: 200, data }) });
    expect(await h.run("items", "list")).toBe(0);
    expect(h.stdout).toEqual([expected]);
    expect(h.stderr).toEqual([]);
  });

  it("prints a result as one document, null for an empty body", async () => {
    const h = harness({
      respond: (operationId) => (operationId === "updateUser" ? { status: 204 } : { status: 200, data: [{ id: "it-1" }] }),
    });
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(await h.run("users", "update", "u-1", "--json")).toBe(0);
    expect(h.stdout).toEqual(['{"ok":true,"data":[{"id":"it-1"}]}\n', '{"ok":true,"data":null}\n']);
    expect(h.stderr).toEqual([]);
  });

  it.each([
    [403, "CLIFN_HTTP_FORBIDDEN", 4, ["items", "get", "it-7"], "You cannot read item it-7."],
    [422, "CLIFN_HTTP_UNPROCESSABLE", 3, ["items", "create", "--data", "{}"], "name is required."],
  ])("maps a %i problem to %s and exit code %i in both output modes", async (status, code, exitCode, words, detail) => {
    const h = harness({
      respond: () => ({ status, data: { type: "about:blank", title: "Problem", status, detail } }),
    });
    expect(await h.run(...words)).toBe(exitCode);
    expect(h.stdout).toEqual([]);
    expect(h.stderr.splice(0)).toEqual([`Error: ${detail} (${code}, HTTP ${status})\n`]);
    expect(await h.run(...words, "--json")).toBe(exitCode);
    expect(h.stdout).toEqual([`${JSON.stringify({ ok: false, error: { code, message: detail, status, detail } })}\n`]);
    expect(h.stderr).toEqual([]);
  });

  it.each([
    [403, "CLIFN_HTTP_FORBIDDEN", 4, ["items", "get", "it-7"], "You cannot read item it-7."],
    [422, "CLIFN_HTTP_UNPROCESSABLE", 3, ["items", "create", "--data", "{}"], "name is required."],
  ])("prints the %i problem envelope whatever an inherited toJSON returns", async (status, code, exitCode, words, detail) => {
    const h = harness({
      respond: () => ({ status, data: { type: "about:blank", title: "Problem", status, detail } }),
    });
    const prototype = Object.prototype as { toJSON?: unknown };
    Object.defineProperty(prototype, "toJSON", {
      configurable: true,
      writable: true,
      value: () => "replaced by an inherited toJSON",
    });
    let exit: number;
    try {
      exit = await h.run(...words, "--json");
    } finally {
      delete prototype.toJSON;
    }
    expect(exit).toBe(exitCode);
    expect(h.stdout).toEqual([`{"ok":false,"error":{"code":"${code}","message":"${detail}","status":${status},"detail":"${detail}"}}\n`]);
    expect(h.stderr).toEqual([]);
  });

  it.each(["json", "text"] as const)("bounds a %s problem without splitting a Unicode character", async (mode) => {
    const prefix = "a".repeat(MAX_PROBLEM_DETAIL_LENGTH - 2);
    const h = harness({ respond: () => ({ status: 403, data: { detail: `${prefix}🧪tail` } }) });
    expect(await h.run("items", "get", "it-7", ...(mode === "json" ? ["--json"] : []))).toBe(4);
    const expected = `${prefix}…`;
    if (mode === "json") {
      expect(JSON.parse(h.stdout[0]).error.detail).toBe(expected);
    } else {
      expect(h.stderr).toEqual([`Error: ${expected} (CLIFN_HTTP_FORBIDDEN, HTTP 403)\n`]);
    }
  });

  it("falls back to the title, then the code's description, and maps other statuses", async () => {
    const responses: OpenApiCallResponse[] = [
      { status: 404, data: { title: "No such item" } },
      { status: 503, data: "Service Unavailable" },
      { status: 418 },
    ];
    const h = harness({ respond: () => responses.shift() ?? { status: 200 } });
    expect(await h.run("items", "get", "x", "--json")).toBe(5);
    expect(await h.run("items", "get", "x", "--json")).toBe(8);
    expect(await h.run("items", "get", "x", "--json")).toBe(1);
    expect(h.stdout.map((line) => JSON.parse(line).error)).toEqual([
      { code: "CLIFN_HTTP_NOT_FOUND", message: "No such item", status: 404, detail: "No such item" },
      {
        code: "CLIFN_HTTP_SERVER_ERROR",
        message: "The server failed to handle the request.",
        status: 503,
        detail: "The server failed to handle the request.",
      },
      { code: "CLIFN_HTTP_FAILURE", message: "The request failed.", status: 418, detail: "The request failed." },
    ]);
  });

  it("writes a problem to stderr in text mode with the same exit code", async () => {
    const h = harness({ respond: () => ({ status: 403, data: { detail: "Not yours." } }) });
    expect(await h.run("items", "get", "it-7")).toBe(4);
    expect(h.stdout).toEqual([]);
    expect(h.stderr).toEqual(["Error: Not yours. (CLIFN_HTTP_FORBIDDEN, HTTP 403)\n"]);
  });

  it("escapes control characters of a problem's detail in text mode, not in the JSON document", async () => {
    const detail = "No\u001b]8;;https://example.test\u0007 access\r\u001b[2K\u202e!";
    const h = harness({ respond: () => ({ status: 403, data: { detail } }) });
    expect(await h.run("items", "get", "it-7")).toBe(4);
    expect(h.stderr).toEqual([
      "Error: No\\x1b]8;;https://example.test\\x07 access\\x0d\\x1b[2K\\u202e! (CLIFN_HTTP_FORBIDDEN, HTTP 403)\n",
    ]);
    expect(await h.run("items", "get", "it-7", "--json")).toBe(4);
    expect(JSON.parse(h.stdout[0]).error.detail).toBe(detail);
  });

  it("prints the result document in --json mode whatever jsonStyle the host's runner options give", async () => {
    const h = harness({ runnerOptions: { jsonStyle: "lines" } });
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(h.stdout).toEqual(['{"ok":true,"data":{"ok":"listItems"}}\n']);
  });

  it("prints one document for --json even when the host's runner options resolve text mode", async () => {
    // resolveRunnerOptions({}) says mode "text"; the --json typed for this run wins over the overlay.
    const h = harness({
      runnerOptions: resolveRunnerOptions({}),
      respond: (operationId) =>
        operationId === "getItem" ? { status: 403, data: { detail: "Not yours." } } : { status: 200, data: [] },
    });
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(await h.run("items", "get", "it-7", "--json")).toBe(4);
    expect(h.stdout).toEqual([
      '{"ok":true,"data":[]}\n',
      `${JSON.stringify({ ok: false, error: { code: "CLIFN_HTTP_FORBIDDEN", message: "Not yours.", status: 403, detail: "Not yours." } })}\n`,
    ]);
    expect(h.stderr).toEqual([]);
  });

  it("ranks a global flag from a default or the environment below the runner options, and a typed one above", async () => {
    const run = async (configure: (program: Command) => void, overlay: RunnerOptions, ...words: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const program = new Command("demo").exitOverride();
      configure(program);
      commandsFromOpenApi(loadSpec(), {
        program,
        include: ["listItems", "getItem", "searchItems"],
        call: (operationId) => (operationId === "getItem" ? { status: 403, data: { detail: "Not yours." } } : { status: 200, data: [1] }),
        stdin: terminalStdin(),
        runnerOptions: {
          ...resolveRunnerOptions({}),
          updateCheck: { notice: async () => "update available", discard: () => undefined },
          ...overlay,
          stdout: (text) => stdout.push(text),
          stderr: (text) => stderr.push(text),
        },
      });
      process.exitCode = undefined;
      await program.parseAsync(words, { from: "user" });
      return { stdout: stdout.join(""), stderr: stderr.join("") };
    };
    const env = process.env.CLIFN_TEST_OPENAPI_FLAG;
    process.env.CLIFN_TEST_OPENAPI_FLAG = "1";
    try {
      // The runner options say text mode, not quiet, with colour.
      const fromEnv = (program: Command) => program.addOption(new Option("--json").env("CLIFN_TEST_OPENAPI_FLAG"));
      const byDefault = (program: Command) => program.option("--json", "JSON", true);
      for (const configure of [fromEnv, byDefault]) {
        expect((await run(configure, {}, "items", "list")).stdout).toBe("value: [1]\n");
        expect((await run(configure, {}, "items", "list", "--json")).stdout).toBe('{"ok":true,"data":[1]}\n');
      }
      const quiet = (program: Command) => program.option("-q, --quiet", "quiet", true);
      expect((await run(quiet, { quiet: false }, "items", "get", "it-7")).stderr).toContain("update available");
      expect((await run(quiet, { quiet: false }, "items", "get", "it-7", "-q")).stderr).not.toContain("update available");
      const noColor = (program: Command) => program.addOption(new Option("--no-color").env("CLIFN_TEST_OPENAPI_FLAG"));
      const colour = { color: true, stderrColor: true };
      expect((await run(noColor, colour, "items", "search")).stderr).toContain("\u001b[");
      expect((await run(noColor, colour, "items", "search", "--no-color")).stderr).not.toContain("\u001b[");
    } finally {
      if (env === undefined) {
        delete process.env.CLIFN_TEST_OPENAPI_FLAG;
      } else {
        process.env.CLIFN_TEST_OPENAPI_FLAG = env;
      }
    }
  });

  it.each([false, true])(
    "lets a flag typed false (--no-json, --no-quiet) or true (--color) win over the runner options (resetting %s)",
    async (resetBeforeParse) => {
      const run = async (overlay: RunnerOptions, extra: (program: Command) => void, ...words: string[]) => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const program = (resetBeforeParse ? new ResettingCommand("demo") : new Command("demo"))
          .exitOverride()
          .configureOutput({ writeOut: () => undefined, writeErr: () => undefined })
          .option("--json")
          .option("--no-json")
          .option("-q, --quiet")
          .option("--no-quiet")
          .option("--color")
          .option("--no-color");
        commandsFromOpenApi(loadSpec(), {
          program,
          include: ["listItems", "getItem", "searchItems"],
          call: (operationId) =>
            operationId === "getItem" ? { status: 403, data: { detail: "Not yours." } } : { status: 200, data: [1] },
          stdin: terminalStdin(),
          runnerOptions: {
            ...resolveRunnerOptions({}),
            updateCheck: { notice: async () => "update available", discard: () => undefined },
            ...overlay,
            stdout: (text) => stdout.push(text),
            stderr: (text) => stderr.push(text),
          },
        });
        extra(program);
        process.exitCode = undefined;
        await program.parseAsync(words, { from: "user" });
        const code = Number(process.exitCode ?? 0);
        process.exitCode = undefined;
        return { code, stdout: stdout.join(""), stderr: stderr.join("") };
      };
      const none = () => undefined;
      const json = { mode: "json" as const, jsonStyle: "document" as const };
      expect((await run(json, none, "items", "list")).stdout).toBe('{"ok":true,"data":[1]}\n');
      expect((await run(json, none, "items", "list", "--no-json")).stdout).toBe("value: [1]\n");
      expect((await run(json, none, "--no-json", "items", "list")).stdout).toBe("value: [1]\n");
      // The last of --json and --no-json typed wins, as commander sets it.
      expect((await run(json, none, "--no-json", "--json", "items", "list")).stdout).toBe('{"ok":true,"data":[1]}\n');
      // A refused line (an option added above the generated commands after generation) prints in the same mode.
      const conflict = (program: Command) => void program.option("--limit <n>");
      const refusedJson = await run(json, conflict, "items", "list");
      expect(refusedJson.code).toBe(2);
      expect(JSON.parse(refusedJson.stdout).error.code).toBe("CLIFN_OPENAPI_NAME_CONFLICT");
      const refusedText = await run(json, conflict, "--no-json", "items", "list");
      expect(refusedText).toMatchObject({ code: 2, stdout: "" });
      expect(refusedText.stderr).toContain("--limit is an option of a command the generated commands are nested under");
      const quiet = { quiet: true };
      expect((await run(quiet, none, "items", "get", "it-7")).stderr).not.toContain("update available");
      expect((await run(quiet, none, "items", "get", "it-7", "--no-quiet")).stderr).toContain("update available");
      const noColour = { color: false, stderrColor: false };
      expect((await run(noColour, none, "items", "search")).stderr).not.toContain("\u001b[");
      expect((await run(noColour, none, "items", "search", "--color")).stderr).toContain("\u001b[");
    }
  );

  it("keeps the runner's update-check lifecycle for problems and results", async () => {
    const events: string[] = [];
    const updateCheck = {
      notice: async () => {
        events.push("notice");
        return "Update available: 9.9.9";
      },
      discard: () => {
        events.push("discard");
      },
    };
    // A fresh program per run: commander keeps --json and --quiet from an earlier parse of the same program.
    const run = async (status: number, ...words: string[]) => {
      const h = harness({
        runnerOptions: { updateCheck },
        respond: () => {
          events.push("call");
          return status >= 400 ? { status, data: { detail: "Not yours." } } : { status, data: [] };
        },
      });
      return { code: await h.run(...words), stderr: h.stderr };
    };
    expect(await run(403, "items", "get", "it-7")).toEqual({
      code: 4,
      stderr: ["Error: Not yours. (CLIFN_HTTP_FORBIDDEN, HTTP 403)\n", "Update available: 9.9.9\n"],
    });
    expect((await run(403, "items", "get", "it-7", "--json")).code).toBe(4);
    expect(await run(403, "items", "get", "it-7", "--quiet")).toEqual({
      code: 4,
      stderr: ["Error: Not yours. (CLIFN_HTTP_FORBIDDEN, HTTP 403)\n"],
    });
    expect((await run(200, "items", "list", "--json")).code).toBe(0);
    expect((await run(200, "items", "list")).code).toBe(0);
    // A run that reads no notice discards the check before the call, once; text runs ask for it after.
    expect(events).toEqual(["call", "notice", "discard", "call", "discard", "call", "discard", "call", "call", "notice"]);
  });

  it("reports a failing call or a malformed response through the runner's error classification", async () => {
    const thrown = harness({
      respond: () => {
        throw Object.assign(new Error("The network is down"), { code: "NETWORK_DOWN", exitCode: 9 });
      },
    });
    expect(await thrown.run("items", "list", "--json")).toBe(9);
    expect(thrown.stdout).toEqual(['{"ok":false,"error":{"code":"NETWORK_DOWN","message":"The network is down"}}\n']);

    const malformed = harness({ respond: () => ({ data: [] }) as unknown as OpenApiCallResponse });
    expect(await malformed.run("items", "list", "--json")).toBe(1);
    expect(JSON.parse(malformed.stdout[0]).error.code).toBe("CLIFN_OPENAPI_INVALID_RESPONSE");
  });
});

describe("commandsFromOpenApi: unsupported forms", () => {
  function rejects(mutate: (spec: Record<string, any>) => void, include: string[], code: OpenApiErrorCode): void {
    const spec = loadSpec();
    mutate(spec);
    const program = new Command("demo");
    let error: unknown;
    try {
      commandsFromOpenApi(spec, { program, include, call: () => ({ status: 200 }) });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OpenApiGenerationError);
    expect((error as OpenApiGenerationError).code).toBe(code);
    // Every selected operation is checked before any command is added.
    expect(program.commands).toEqual([]);
  }

  const searchParameters = (spec: Record<string, any>) => spec.paths["/items/search"].get.parameters as unknown[];

  it("rejects a parameter declared twice in one list, and keeps an operation's override of a path item's", async () => {
    rejects(
      (spec) => spec.paths["/items"].get.parameters.push({ name: "limit", in: "query", schema: { type: "string", enum: ["a"] } }),
      ["listItems"],
      "CLIFN_OPENAPI_INVALID_SPEC"
    );
    rejects(
      (spec) => spec.paths["/items/{itemId}"].parameters.push({ $ref: "#/components/parameters/ItemId" }),
      ["Items"],
      "CLIFN_OPENAPI_INVALID_SPEC"
    );
    const spec = loadSpec();
    spec.paths["/items/{itemId}"].parameters.push({ name: "view", in: "query", schema: { type: "string" } });
    spec.paths["/items/{itemId}"].get.parameters = [{ name: "view", in: "query", schema: { type: "integer" } }];
    const h = harness({ spec, include: ["getItem"] });
    expect(await h.run("items", "get", "i-1", "--view", "3", "--json")).toBe(0);
    expect(h.calls.map((call) => call.input)).toEqual([{ params: { itemId: "i-1" }, query: { view: 3 }, body: undefined }]);
  });

  it("checks every own naming entry, selected or not, enumerable or not, once and without running getters, before adding anything", () => {
    const attempt = (naming: unknown, code: OpenApiErrorCode, operationId?: string) => {
      const program = new Command("demo");
      const call = vi.fn(() => ({ status: 200 }));
      let error: unknown;
      try {
        commandsFromOpenApi(loadSpec(), { program, call, include: ["Items"], naming: naming as Record<string, string> });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(OpenApiGenerationError);
      expect(error).toMatchObject({ code, operationId });
      expect(program.commands).toEqual([]);
      expect(call).not.toHaveBeenCalled();
    };
    for (const verb of [5, true, ["list"], null, "", "Find", "help"]) {
      attempt({ searchItems: verb }, "CLIFN_OPENAPI_NAME_CONFLICT", "searchItems");
    }
    // An entry for an operation include does not select is checked too.
    attempt({ searchItems: "find", listUsers: 5 }, "CLIFN_OPENAPI_NAME_CONFLICT", "listUsers");
    for (const naming of [null, "find", ["find"], new Map([["searchItems", "find"]])]) {
      attempt(naming, "CLIFN_OPENAPI_INVALID_SPEC");
    }
    // Every own entry counts, enumerable or not, and a getter is never run, so no answer can change after the check.
    attempt(Object.defineProperty({}, "listItems", { value: 5 }), "CLIFN_OPENAPI_NAME_CONFLICT", "listItems");
    let reads = 0;
    const changing = Object.defineProperty({}, "listItems", {
      enumerable: true,
      get: () => (reads++ === 0 ? "find" : 5),
    });
    attempt(changing, "CLIFN_OPENAPI_NAME_CONFLICT", "listItems");
    const throwing = Object.defineProperty({}, "listItems", {
      enumerable: true,
      get: () => {
        throw new Error("unreadable");
      },
    });
    attempt(throwing, "CLIFN_OPENAPI_NAME_CONFLICT", "listItems");
    expect(reads).toBe(0);
    attempt({ [Symbol("listItems")]: "find" }, "CLIFN_OPENAPI_INVALID_SPEC");
    const program = new Command("demo");
    commandsFromOpenApi(loadSpec(), { program, include: ["searchItems"], naming: { searchItems: "find" }, call: () => ({ status: 200 }) });
    expect(commandPaths(program).map((path) => path.join(" "))).toEqual(["items", "items find"]);
    // A valid non-enumerable entry is an own entry like any other and is used.
    const hidden = new Command("demo");
    commandsFromOpenApi(loadSpec(), {
      program: hidden,
      include: ["searchItems"],
      naming: Object.defineProperty({}, "searchItems", { value: "find" }),
      call: () => ({ status: 200 }),
    });
    expect(commandPaths(hidden).map((path) => path.join(" "))).toEqual(["items", "items find"]);
  });

  it("rejects a name the host's custom help option or help command uses, before adding anything", () => {
    const attempt = (
      configure: (program: Command) => void,
      mutate: (spec: Record<string, any>) => void,
      extra: { include?: string[]; naming?: Record<string, string> } = {}
    ) => {
      const spec = loadSpec();
      mutate(spec);
      const program = new Command("demo");
      configure(program);
      const call = vi.fn(() => ({ status: 200 }));
      const include = extra.include ?? ["listUsers"];
      let error: unknown;
      try {
        commandsFromOpenApi(spec, { program, call, ...extra, include });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(OpenApiGenerationError);
      expect(error).toMatchObject({ code: "CLIFN_OPENAPI_NAME_CONFLICT", operationId: include[0] });
      expect(program.commands).toEqual([]);
      expect(call).not.toHaveBeenCalled();
    };
    const usage = (spec: Record<string, any>) =>
      spec.paths["/users"].get.parameters.push({ name: "usage", in: "query", schema: { type: "string" } });
    attempt((program) => program.helpOption("-u, --usage"), usage);
    // Commander keeps the first of two long spellings in the option's short slot; both are the host's.
    attempt((program) => program.helpOption("--usage, --assist"), usage);
    attempt((program) => program.helpOption("--data, --assist"), () => undefined, { include: ["createItem"] });
    attempt((program) => program.helpCommand("assist"), (spec) => (spec.paths["/users"].get.tags = ["Assist"]));
    attempt((program) => program.helpCommand("assist"), () => undefined, { naming: { listUsers: "assist" } });
    attempt((program) => program.addHelpCommand(new Command("assist").alias("ask")), () => undefined, { naming: { listUsers: "ask" } });
    // The help option of a command the generated ones are nested under counts too.
    const parent = new Command("root").helpOption("-u, --usage");
    const child = parent.command("api").helpOption("-h, --help");
    const spec = loadSpec();
    usage(spec);
    expect(() => commandsFromOpenApi(spec, { program: child, include: ["listUsers"], call: () => ({ status: 200 }) })).toThrow(
      /--usage is the program's help option/
    );
    expect(child.commands).toEqual([]);
  });

  it.each<[string, (spec: Record<string, any>) => void, string[], OpenApiErrorCode]>([
    [
      "a header parameter",
      (spec) => searchParameters(spec).push({ name: "X-Trace", in: "header", schema: { type: "string" } }),
      ["Items"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a cookie parameter",
      (spec) => searchParameters(spec).push({ name: "session", in: "cookie", schema: { type: "string" } }),
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "an array query parameter",
      (spec) => searchParameters(spec).push({ name: "ids", in: "query", schema: { type: "array" } }),
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a multipart request body",
      (spec) => {
        spec.paths["/users/{userId}"].put.requestBody.content = { "multipart/form-data": { schema: { type: "object" } } };
      },
      ["updateUser"],
      "CLIFN_OPENAPI_UNSUPPORTED_CONTENT_TYPE",
    ],
    [
      "a malformed JSON response media type",
      (spec) => {
        spec.paths["/items"].get.responses["200"].content["application/json"] = null;
      },
      ["listItems"],
      "CLIFN_OPENAPI_INVALID_SPEC",
    ],
    ["a text/plain response", () => undefined, ["getHealth"], "CLIFN_OPENAPI_UNSUPPORTED_CONTENT_TYPE"],
    [
      "a oneOf request body",
      (spec) => {
        spec.components.schemas.ItemInput = { oneOf: [{ type: "object" }, { type: "array" }] };
      },
      ["createItem"],
      "CLIFN_OPENAPI_UNSUPPORTED_BODY",
    ],
    [
      "callbacks",
      (spec) => {
        spec.paths["/items"].post.callbacks = { onDone: { "{$request.body#/url}": { post: { responses: {} } } } };
      },
      ["Items"],
      "CLIFN_OPENAPI_UNSUPPORTED_CALLBACK",
    ],
    [
      "an OpenAPI 3.0 document",
      (spec) => {
        spec.openapi = "3.0.3";
      },
      ["listItems"],
      "CLIFN_OPENAPI_INVALID_SPEC",
    ],
    [
      "a path parameter described by content",
      (spec) => {
        spec.paths["/users/{userId}"].get.parameters = [
          { name: "userId", in: "path", required: true, content: { "text/plain": { schema: { type: "string" } } } },
        ];
      },
      ["getUser"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a query parameter described by content",
      (spec) => searchParameters(spec).push({ name: "filter", in: "query", content: { "application/json": { schema: { type: "object" } } } }),
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a query parameter with neither schema nor content",
      (spec) => searchParameters(spec).push({ name: "filter", in: "query" }),
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a path item field given both beside its $ref and in the path item it references",
      (spec) => {
        spec.components.pathItems = { Users: spec.paths["/users"] };
        spec.paths["/users"] = { $ref: "#/components/pathItems/Users", get: spec.components.pathItems.Users.get };
      },
      ["listUsers"],
      "CLIFN_OPENAPI_INVALID_SPEC",
    ],
    [
      "a tag whose members may sit in a path item outside the document",
      (spec) => {
        spec.paths["/remote"] = { $ref: "other.json#/paths/remote" };
      },
      ["Users"],
      "CLIFN_OPENAPI_INVALID_SPEC",
    ],
    [
      "an operation ID that may sit in a path item with a dangling $ref",
      (spec) => {
        spec.paths["/gone"] = { $ref: "#/components/pathItems/Gone" };
    spec.paths["/malformed"] = { $ref: { toString: null } };
      },
      ["deleteUser"],
      "CLIFN_OPENAPI_INVALID_SPEC",
    ],
    [
      "a reference outside the document",
      (spec) => {
        spec.paths["/items"].post.requestBody = { $ref: "other.json#/ItemInput" };
      },
      ["createItem"],
      "CLIFN_OPENAPI_INVALID_SPEC",
    ],
    ["an include entry that names nothing", () => undefined, ["listItem"], "CLIFN_OPENAPI_UNKNOWN_INCLUDE"],
    [
      "a method without a verb",
      (spec) => {
        spec.paths["/items"].head = { operationId: "headItems", tags: ["Items"], responses: {} };
      },
      ["headItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_OPERATION",
    ],
    [
      "two operations with one command name",
      (spec) => {
        spec.paths["/users/{userId}"].patch = { ...spec.paths["/users/{userId}"].put, operationId: "patchUser" };
      },
      ["Users"],
      "CLIFN_OPENAPI_NAME_CONFLICT",
    ],
    [
      "a query parameter commander reads as a negated flag",
      (spec) => searchParameters(spec).push({ name: "noCache", in: "query", schema: { type: "boolean" } }),
      ["searchItems"],
      "CLIFN_OPENAPI_NAME_CONFLICT",
    ],
    [
      "a query parameter with an empty dash segment",
      (spec) => searchParameters(spec).push({ name: "date--from", in: "query", schema: { type: "string" } }),
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a query parameter with a trailing dash",
      (spec) => searchParameters(spec).push({ name: "date-", in: "query", schema: { type: "string" } }),
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "two query parameters commander stores under one name",
      (spec) =>
        searchParameters(spec).push(
          { name: "v-2", in: "query", schema: { type: "string" } },
          { name: "v2", in: "query", schema: { type: "string" } }
        ),
      ["searchItems"],
      "CLIFN_OPENAPI_NAME_CONFLICT",
    ],
    [
      "a oneOf beside a request body schema's $ref",
      (spec) => {
        spec.components.requestBodies.ItemInput.content["application/json"].schema = {
          $ref: "#/components/schemas/ItemInput",
          oneOf: [{ type: "object" }, { type: "array" }],
        };
      },
      ["createItem"],
      "CLIFN_OPENAPI_UNSUPPORTED_BODY",
    ],
    [
      "a path that names one placeholder twice",
      (spec) => {
        spec.paths["/users/{userId}/copies/{userId}"] = spec.paths["/users/{userId}"];
        delete spec.paths["/users/{userId}"];
      },
      ["getUser"],
      "CLIFN_OPENAPI_INVALID_SPEC",
    ],
    [
      "a oneOf in an allOf member of the request body schema, through a $ref",
      (spec) => {
        spec.components.schemas.Choice = { oneOf: [{ type: "object" }, { type: "array" }] };
        spec.components.schemas.ItemInput = {
          allOf: [{ type: "object" }, { allOf: [{ $ref: "#/components/schemas/Choice" }] }],
        };
      },
      ["createItem"],
      "CLIFN_OPENAPI_UNSUPPORTED_BODY",
    ],
    [
      "a query schema whose type beside its $ref disagrees with the target's",
      (spec) => {
        spec.components.schemas.Count = { type: "integer" };
        searchParameters(spec).push({
          name: "count",
          in: "query",
          schema: { $ref: "#/components/schemas/Count", type: "string" },
        });
      },
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a query schema with an allOf beside its $ref",
      (spec) => {
        spec.components.schemas.ItemStatus = { type: "string", enum: ["open", "closed"] };
        spec.paths["/items"].get.parameters[0].schema = {
          $ref: "#/components/schemas/ItemStatus",
          allOf: [{ enum: ["closed"] }],
        };
      },
      ["listItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "an anyOf query schema",
      (spec) =>
        searchParameters(spec).push({ name: "kind", in: "query", schema: { type: "string", anyOf: [{ minLength: 2 }, { enum: ["x"] }] } }),
      ["searchItems"],
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
    ],
    [
      "a request body that reaches a oneOf through anyOf",
      (spec) => {
        spec.components.schemas.ItemInput = { anyOf: [{ oneOf: [{ type: "object" }, { type: "array" }] }] };
      },
      ["createItem"],
      "CLIFN_OPENAPI_UNSUPPORTED_BODY",
    ],
    [
      "a request body that reaches a oneOf through then",
      (spec) => {
        spec.components.schemas.Either = { oneOf: [{ type: "object" }, { type: "array" }] };
        spec.components.schemas.ItemInput = { if: { type: "object" }, then: { $ref: "#/components/schemas/Either" } };
      },
      ["createItem"],
      "CLIFN_OPENAPI_UNSUPPORTED_BODY",
    ],
    [
      "a query parameter on a reserved flag",
      (spec) => searchParameters(spec).push({ name: "json", in: "query", schema: { type: "boolean" } }),
      ["searchItems"],
      "CLIFN_OPENAPI_NAME_CONFLICT",
    ],
  ])("rejects %s at generation", (_label, mutate, include, code) => {
    rejects(mutate, include, code);
  });

  it("rejects a group name the program already has", () => {
    const program = new Command("demo");
    program.command("items");
    expect(() =>
      commandsFromOpenApi(loadSpec(), { program, include: ["Items"], call: () => ({ status: 200 }) })
    ).toThrow(expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT" }));
    expect(commandPaths(program).map((path) => path.join(" "))).toEqual(["items"]);
  });

  it("rejects a group name that is another command's alias before adding any group", () => {
    const program = new Command("demo");
    program.command("things").alias("users");
    expect(() =>
      commandsFromOpenApi(loadSpec(), { program, include: INCLUDE, call: () => ({ status: 200 }) })
    ).toThrow(expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT" }));
    expect(commandPaths(program).map((path) => path.join(" "))).toEqual(["things"]);
  });

  it("rejects a query flag or --data that the program or a command above the mount already has, before adding any group", () => {
    const call = () => ({ status: 200 });
    const program = new Command("demo").option("--limit <n>", "the host's own limit");
    expect(() => commandsFromOpenApi(loadSpec(), { program, include: INCLUDE, call })).toThrow(
      expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT", operationId: "listItems" })
    );
    expect(program.commands).toEqual([]);

    // Nested under `api`, whose parent takes --data, --no-archived (which claims --archived), or a generated flag as
    // the first of two long spellings, which commander keeps in the option's short slot.
    for (const flags of ["--data <json>", "--no-archived", "--limit, --host-limit <n>", "--data, --payload <json>"]) {
      const root = new Command("demo").option(flags);
      const api = root.command("api");
      expect(() => commandsFromOpenApi(loadSpec(), { program: api, include: ["Items"], call })).toThrow(
        expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT" })
      );
      expect(api.commands).toEqual([]);
    }
  });

  it("rejects a query flag stored on a command member when the host stores options as properties, before adding any group", () => {
    for (const name of ["name", "args", "optsWithGlobals"]) {
      const spec = loadSpec();
      spec.paths["/users"].get.parameters.push({ name, in: "query", schema: { type: "string" } });
      const program = new Command("demo").storeOptionsAsProperties();
      expect(() => commandsFromOpenApi(spec, { program, include: INCLUDE, call: () => ({ status: 200 }) })).toThrow(
        expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT", operationId: "listUsers" })
      );
      expect(program.commands).toEqual([]);
    }
  });

  it("rejects a query flag stored under an inherited Object member on every host, before adding any group", () => {
    // commander's option values are a plain object: an inherited member would satisfy a required flag never typed.
    for (const name of ["constructor", "toString", "valueOf", "has-own-property", "isPrototypeOf"]) {
      const spec = loadSpec();
      spec.paths["/users"].get.parameters.push({ name, in: "query", required: true, schema: { type: "string" } });
      const program = new Command("demo");
      const call = vi.fn(() => ({ status: 200 }));
      expect(() => commandsFromOpenApi(spec, { program, include: INCLUDE, call })).toThrow(
        expect.objectContaining({ code: "CLIFN_OPENAPI_NAME_CONFLICT", operationId: "listUsers" })
      );
      expect(program.commands).toEqual([]);
      expect(call).not.toHaveBeenCalled();
    }
  });

  it("rejects a selected operation whose ID another operation shares, by ID or by tag, before adding any group", () => {
    // call() is keyed by operation ID: users list would otherwise reach the items endpoint with its own contract.
    for (const [include, operationId] of [
      [["listItems"], "listItems"],
      [["Users"], "listItems"],
      [["getUser"], "getUser"],
    ] as const) {
      const spec = loadSpec();
      spec.paths["/users"].get.operationId = "listItems";
      spec.paths["/items/{itemId}"].get.operationId = "getUser";
      const program = new Command("demo");
      const call = vi.fn(() => ({ status: 200 }));
      expect(() => commandsFromOpenApi(spec, { program, include: [...include], call })).toThrow(
        expect.objectContaining({ code: "CLIFN_OPENAPI_INVALID_SPEC", operationId })
      );
      expect(program.commands).toEqual([]);
      expect(call).not.toHaveBeenCalled();
    }
    // An unselected pair sharing an ID does not stop the rest of the document.
    const spec = loadSpec();
    spec.paths["/users"].get.operationId = "listItems";
    const program = new Command("demo");
    commandsFromOpenApi(spec, { program, include: ["getUser"], call: () => ({ status: 200 }) });
    expect(commandPaths(program).map((path) => path.join(" "))).toEqual(["users", "users get"]);
  });

  it("counts an operation ID shown in a path item it cannot read, by ID or by tag, before that item's own error", () => {
    // The readable GET /users shares listItems; the item itself fails on a malformed sibling or a broken $ref.
    const twinGet = (spec: Record<string, any>) => ({ ...spec.paths["/users"].get, operationId: "listItems" });
    const layouts: Array<[string, (spec: Record<string, any>) => void]> = [
      ["beside post: false", (spec) => (spec.paths["/users"] = { get: twinGet(spec), post: false })],
      ["beside a malformed trace", (spec) => (spec.paths["/users"] = { get: twinGet(spec), trace: "broken" })],
      [
        "inline beside a dangling $ref",
        (spec) => (spec.paths["/users"] = { $ref: "#/components/pathItems/Gone", get: twinGet(spec) }),
      ],
      [
        "in a referenced path item whose referrer has a malformed sibling",
        (spec) => {
          spec.components.pathItems = { Users: { get: twinGet(spec) } };
          spec.paths["/users"] = { $ref: "#/components/pathItems/Users", post: false };
        },
      ],
    ];
    for (const [layout, mutate] of layouts) {
      for (const include of [["listItems"], ["Items"]]) {
        const spec = loadSpec();
        mutate(spec);
        const program = new Command("demo");
        const call = vi.fn(() => ({ status: 200 }));
        let error: unknown;
        try {
          commandsFromOpenApi(spec, { program, include, call });
        } catch (caught) {
          error = caught;
        }
        expect(error, `${layout}, include ${include[0]}`).toMatchObject({
          code: "CLIFN_OPENAPI_INVALID_SPEC",
          operationId: "listItems",
          message: expect.stringMatching(/"listItems" is used by both GET \/items and GET \/users/),
        });
        expect(program.commands).toEqual([]);
        expect(call).not.toHaveBeenCalled();
      }
    }
  });

  it("rejects a local $ref whose array index is -, has a leading zero or is out of range", () => {
    for (const index of ["-", "01", "2", "1.0"]) {
      rejects(
        (spec) => searchParameters(spec).push({ $ref: `#/paths/~1items/get/parameters/${index}` }),
        ["searchItems"],
        "CLIFN_OPENAPI_INVALID_SPEC"
      );
    }
  });

  it("generates on a host that stores options as properties when no flag lands on a command member", async () => {
    const h = harness({ storeAsProperties: true });
    expect(await h.run("items", "list", "--limit", "3", "--json")).toBe(0);
    expect(await h.run("users", "update", "u-1", "--data", '{"name":"x"}', "--json")).toBe(0);
    expect(h.calls).toEqual([
      { operationId: "listItems", input: { params: {}, query: { status: "open", limit: 3 }, body: undefined } },
      { operationId: "updateUser", input: { params: { userId: "u-1" }, query: {}, body: { name: "x" } } },
    ]);
    // A query parameter named like a command member is fine on a host that keeps option values apart.
    const spec = loadSpec();
    spec.paths["/users"].get.parameters.push({ name: "name", in: "query", schema: { type: "string" } });
    const plain = harness({ spec });
    expect(await plain.run("users", "list", "--name", "ada", "--json")).toBe(0);
    expect(plain.calls[0].input.query).toEqual({ name: "ada" });
  });

  it("generates under a mount whose ancestors' options take no generated flag", async () => {
    const calls: OpenApiCallInput[] = [];
    const root = new Command("demo").exitOverride().option("--profile <name>");
    const api = root.command("api");
    commandsFromOpenApi(loadSpec(), {
      program: api,
      include: ["listItems"],
      call: (_operationId, input) => {
        calls.push(input);
        return { status: 200, data: [] };
      },
      runnerOptions: { stdout: () => undefined, stderr: () => undefined },
    });
    await root.parseAsync(["api", "items", "list", "--profile", "q1", "--limit", "3"], { from: "user" });
    expect(calls).toEqual([{ params: {}, query: { status: "open", limit: 3 }, body: undefined }]);
    expect(root.opts()).toEqual({ profile: "q1" });
  });
});

describe("commandsFromOpenApi: valid forms", () => {
  it("derives get for a GET whose last segment ends in a path parameter after a literal prefix", async () => {
    const spec = loadSpec();
    spec.paths["/items/item-{itemId}"] = spec.paths["/items/{itemId}"];
    delete spec.paths["/items/{itemId}"];
    const h = harness({ spec, include: ["getItem", "listItems"] });
    expect(commandPaths(h.program)).toEqual([["items"], ["items", "list"], ["items", "get"]]);
    expect(await h.run("items", "get", "i-1", "--json")).toBe(0);
    expect(h.calls.map((call) => [call.operationId, call.input.params])).toEqual([["getItem", { itemId: "i-1" }]]);
  });

  it("skips specification extensions in the Paths and Responses objects", async () => {
    const spec = loadSpec();
    // Extension values may be anything; none is a path item or a response.
    spec.paths["x-generated-by"] = "spec-tool";
    spec.paths["/items"].get.responses["x-cache-tiers"] = ["edge", "origin"];
    const h = harness({ spec, include: ["listItems"] });
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(h.calls.map((call) => call.operationId)).toEqual(["listItems"]);
  });

  it("keeps the operations and parameters beside a path item's local $ref, selected by ID or by tag", async () => {
    const createUser = {
      operationId: "createUser",
      tags: ["Users"],
      summary: "Add a user",
      requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
      responses: { "201": { description: "Added", content: { "application/json": { schema: { type: "object" } } } } },
    };
    const build = () => {
      const spec = loadSpec();
      spec.components.pathItems = { Users: spec.paths["/users"] };
      spec.paths["/users"] = {
        $ref: "#/components/pathItems/Users",
        parameters: [{ name: "team", in: "query", schema: { type: "string" } }],
        post: createUser,
      };
      return spec;
    };
    const byId = harness({ spec: build(), include: ["createUser"] });
    expect(await byId.run("users", "create", "--team", "core", "--data", '{"name":"x"}', "--json")).toBe(0);
    expect(byId.calls).toEqual([
      { operationId: "createUser", input: { params: {}, query: { team: "core" }, body: { name: "x" } } },
    ]);

    const byTag = harness({ spec: build(), include: ["Users"] });
    expect(commandPaths(byTag.program).map((path) => path.join(" "))).toEqual([
      "users",
      "users list",
      "users create",
      "users get",
      "users update",
    ]);
    expect(await byTag.run("users", "list", "--team", "core", "--json")).toBe(0);
    expect(byTag.calls[0]).toEqual({ operationId: "listUsers", input: { params: {}, query: { team: "core" }, body: undefined } });
  });

  it("registers only the operations and parameters a path item declares, whatever a __proto__ key holds", async () => {
    // JSON.parse keeps "__proto__" as an own key, as a parsed document would; it must not become the item's prototype.
    const hidden = () => ({
      post: {
        operationId: "hidden",
        tags: ["Users"],
        responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
      },
      parameters: [{ name: "team", in: "query", schema: { type: "string" } }],
    });
    const withProtoKey = (item: Record<string, unknown>) =>
      Object.defineProperty(item, "__proto__", { value: hidden(), enumerable: true, configurable: true, writable: true });
    const builds: Array<[string, () => Record<string, any>]> = [
      [
        "inline",
        () => {
          const spec = loadSpec();
          withProtoKey(spec.paths["/users"]);
          return spec;
        },
      ],
      [
        "beside a local $ref",
        () => {
          const spec = loadSpec();
          spec.components.pathItems = { Users: spec.paths["/users"] };
          spec.paths["/users"] = withProtoKey({ $ref: "#/components/pathItems/Users" });
          return spec;
        },
      ],
      [
        "inherited from a host object's prototype",
        () => {
          const spec = loadSpec();
          spec.components.pathItems = { Users: Object.setPrototypeOf({ ...spec.paths["/users"] }, hidden()) };
          spec.paths["/users"] = Object.setPrototypeOf({ $ref: "#/components/pathItems/Users" }, hidden());
          return spec;
        },
      ],
    ];
    for (const [label, build] of builds) {
      const byTag = harness({ spec: build(), include: ["Users"] });
      expect(commandPaths(byTag.program).map((path) => path.join(" ")), label).toEqual([
        "users",
        "users list",
        "users get",
        "users update",
      ]);
      const list = byTag.program.commands[0].commands.find((command) => command.name() === "list");
      expect(list?.options.map((option) => option.long), label).not.toContain("--team");
      await expect(byTag.run("users", "create", "--json"), label).rejects.toThrow();
      expect(byTag.calls, label).toEqual([]);

      const call = vi.fn();
      const program = new Command("demo");
      expect(() => commandsFromOpenApi(build(), { program, include: ["hidden"], call }), label).toThrow(
        expect.objectContaining({ code: "CLIFN_OPENAPI_UNKNOWN_INCLUDE" })
      );
      expect(program.commands, label).toEqual([]);
      expect(call, label).not.toHaveBeenCalled();
    }
  });

  it("ignores an inherited operation parameter list and inherited optional parameter metadata", async () => {
    const spec = loadSpec();
    const item = spec.paths["/items"];
    const hidden = { name: "hidden", in: "query", schema: { type: "string" } };
    delete item.get.parameters;
    Object.setPrototypeOf(item.get, { parameters: [hidden], callbacks: { hidden: {} } });
    item.parameters = [Object.setPrototypeOf(
      { name: "visible", in: "query", schema: { type: "string" } },
      { required: true, description: "Inherited description", content: {} }
    )];
    const h = harness({ spec, include: ["listItems"] });
    const list = findCommand(h.program, ["items", "list"]);
    expect(list.options.map((option) => option.long)).toEqual(["--visible"]);
    expect(list.helpInformation()).not.toContain("Inherited description");
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(h.calls[0]?.input.query).toEqual({});
  });

  it.each(["openapi", "paths"])("rejects a document with inherited %s metadata", (field) => {
    const spec = loadSpec();
    const inherited = { [field]: spec[field] };
    delete spec[field];
    expect(() => harness({ spec: Object.setPrototypeOf(spec, inherited), include: ["listItems"] })).toThrow(
      expect.objectContaining({ code: "CLIFN_OPENAPI_INVALID_SPEC" })
    );
  });

  it("ignores inherited query schema defaults and enum values on a local reference", async () => {
    const spec = loadSpec();
    spec.paths["/items"].get.parameters[1].schema = { $ref: "#/components/schemas/Limit" };
    spec.components.schemas.Limit = Object.setPrototypeOf({ type: "integer" }, { default: 42, enum: [42] });
    const h = harness({ spec, include: ["listItems"] });
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(await h.run("items", "list", "--limit", "7", "--json")).toBe(0);
    expect(h.calls.map(({ input }) => input.query)).toEqual([{ status: "open" }, { status: "open", limit: 7 }]);
  });

  it("ignores inherited request schema and response content declarations", async () => {
    const spec = loadSpec();
    spec.components.schemas.ItemInput = Object.setPrototypeOf({ type: "object" }, { oneOf: [{ type: "number" }] });
    const response = spec.paths["/items"].post.responses["201"];
    delete response.content;
    Object.setPrototypeOf(response, { content: { "text/plain": {} } });
    const h = harness({ spec, include: ["createItem"] });
    expect(await h.run("items", "create", "--data", "{}", "--json")).toBe(0);
    expect(h.calls[0]?.input.body).toEqual({});
  });

  it.each([
    ["name", "CLIFN_OPENAPI_INVALID_SPEC"],
    ["in", "CLIFN_OPENAPI_INVALID_SPEC"],
    ["schema", "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER"],
  ] as const)("rejects a parameter with an inherited %s", (field, code) => {
    const spec = loadSpec();
    const parameter: Record<string, unknown> = { name: "extra", in: "query", schema: { type: "string" } };
    const inherited = { [field]: parameter[field] };
    delete parameter[field];
    spec.paths["/items"].get.parameters.push(Object.setPrototypeOf(parameter, inherited));
    expect(() => harness({ spec, include: ["listItems"] })).toThrow(expect.objectContaining({ code }));
  });

  it.each([false, undefined])("rejects path parameter required: %s", (required) => {
    const spec = loadSpec();
    spec.paths["/users/{userId}"].get.parameters[0].required = required;
    expect(() => harness({ spec, include: ["getUser"] })).toThrow(
      expect.objectContaining({ code: "CLIFN_OPENAPI_INVALID_SPEC", message: expect.stringContaining("required: true") })
    );
  });

  it.each(["/items/{missing", "/items/extra}", "/items/{{nested}}"])("rejects a malformed path template %s", (path) => {
    const spec = loadSpec();
    spec.paths[path] = spec.paths["/items"];
    delete spec.paths["/items"];
    expect(() => harness({ spec, include: ["listItems"] })).toThrow(
      expect.objectContaining({
        code: "CLIFN_OPENAPI_INVALID_SPEC",
        message: expect.stringContaining("invalid parameter template"),
      })
    );
  });

  it("uses operation-local reference descriptions in parameter and request body help", () => {
    const spec = loadSpec();
    const item = spec.paths["/items"];
    spec.components.parameters.ItemLimit = item.get.parameters[1];
    item.get.parameters[1] = { $ref: "#/components/parameters/ItemLimit", description: "Local item limit" };
    spec.components.requestBodies.ItemInput.description = "Shared item body";
    item.post.requestBody.description = "Local create body";
    const h = harness({ spec, include: ["listItems", "createItem"] });
    const list = findCommand(h.program, ["items", "list"]);
    const create = findCommand(h.program, ["items", "create"]);
    expect(list.helpInformation()).toContain("Local item limit");
    expect(create.helpInformation()).toContain("Local create body");
    expect(create.helpInformation()).not.toContain("Shared item body");
  });

  it.each([null, { $ref: "#/components/schemas/Missing" }])("rejects a malformed path parameter schema %j", (schema) => {
    const spec = loadSpec();
    const pathItem = spec.paths["/users/{userId}"];
    pathItem.get.parameters = [{ name: "userId", in: "path", required: true, schema }];
    expect(() => harness({ spec, include: ["getUser"] })).toThrow(
      expect.objectContaining({ code: "CLIFN_OPENAPI_INVALID_SPEC" })
    );
  });

  it("rejects a malformed JSON Pointer escape even if the property name matches", () => {
    const spec = loadSpec();
    spec.components.parameters = { "bad~2": { in: "query", name: "extra", schema: { type: "string" } } };
    spec.paths["/items"].get.parameters.push({ $ref: "#/components/parameters/bad~2" });
    expect(() => harness({ spec, include: ["listItems"] })).toThrow(
      expect.objectContaining({ code: "CLIFN_OPENAPI_INVALID_SPEC" })
    );
  });

  it("ignores a path item it cannot read when an operation selected by ID is found elsewhere", async () => {
    const spec = loadSpec();
    spec.paths["/remote"] = { $ref: "other.json#/paths/remote" };
    spec.paths["/gone"] = { $ref: "#/components/pathItems/Gone" };
    spec.paths["/malformed"] = { $ref: { toString: null } };
    const h = harness({ spec, include: ["listItems", "getUser"] });
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(await h.run("users", "get", "u-1", "--json")).toBe(0);
    expect(h.calls.map((call) => call.operationId)).toEqual(["listItems", "getUser"]);
  });

  it("follows a local $ref that indexes an array, for a parameter and a schema", async () => {
    const spec = loadSpec();
    // A bundler deduplicating the limit parameter and the body schema points into the arrays that hold them.
    spec.paths["/items/search"].get.parameters.push({ $ref: "#/paths%2F~1items/get/parameters/1" });
    spec.components.schemas.ItemInput = { allOf: [{ type: "object", properties: { name: { type: "string" } } }] };
    spec.components.requestBodies.ItemInput.content["application/json"].schema = {
      $ref: "#/components/schemas/ItemInput/allOf/0",
    };
    const h = harness({ spec, include: ["searchItems", "createItem"] });
    expect(await h.run("items", "search", "--q", "x", "--limit", "5", "--json")).toBe(0);
    expect(h.calls[0].input.query).toMatchObject({ q: "x", limit: 5 });
    expect(await h.run("items", "create", "--data", '{"name":"x"}', "--json")).toBe(0);
    expect(h.calls[1]).toEqual({ operationId: "createItem", input: { params: {}, query: {}, body: { name: "x" } } });
  });

  it("takes a query flag's type, enum and default from beside its $ref as well as from the target", async () => {
    const spec = loadSpec();
    spec.components.schemas.Status = { type: "string", enum: ["open", "closed", "archived"] };
    spec.paths["/items"].get.parameters[0].schema = {
      $ref: "#/components/schemas/Status",
      enum: ["open", "closed", "draft"],
      default: "closed",
    };
    const h = harness({ spec, include: ["listItems"] });
    expect(await h.run("items", "list", "--json")).toBe(0);
    expect(h.calls[0].input.query).toEqual({ status: "closed", limit: 20 });
    // Only values every enum on the chain allows: "draft" and "archived" are each listed once.
    await expect(h.run("items", "list", "--status", "draft")).rejects.toThrow(/Allowed choices are open, closed\./);
    await expect(h.run("items", "list", "--status", "archived")).rejects.toThrow(/Allowed choices are open, closed\./);
    expect(h.calls).toHaveLength(1);
  });

  it("takes integer for a query schema whose $ref chain gives integer and number, in either order", async () => {
    for (const [target, sibling] of [
      ["integer", "number"],
      ["number", "integer"],
    ]) {
      const spec = loadSpec();
      spec.components.schemas.Count = { type: target, enum: [5, 10] };
      spec.paths["/items"].get.parameters[1].schema = { $ref: "#/components/schemas/Count", type: sibling, default: 10 };
      const h = harness({ spec, include: ["listItems"] });
      expect(await h.run("items", "list", "--limit", "5", "--json")).toBe(0);
      expect(await h.run("items", "list", "--json")).toBe(0);
      await expect(h.run("items", "list", "--limit", "5.5")).rejects.toThrow(/--limit/);
      expect(h.calls.map((call) => call.input.query.limit)).toEqual([5, 10]);
    }
    const mixed = loadSpec();
    mixed.components.schemas.Count = { type: "integer" };
    mixed.paths["/items"].get.parameters[1].schema = { $ref: "#/components/schemas/Count", type: "string" };
    expect(() => commandsFromOpenApi(mixed, { program: new Command("demo"), include: ["listItems"], call: () => ({ status: 200 }) })).toThrow(
      expect.objectContaining({ code: "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER" })
    );
  });

  it("narrows a query enum to the values of the flag's type, and rejects one with none left", async () => {
    const spec = loadSpec();
    spec.components.schemas.N = { type: "number", enum: [1, 1.5], default: 1 };
    spec.paths["/items"].get.parameters[1].schema = { $ref: "#/components/schemas/N", type: "integer" };
    const h = harness({ spec, include: ["listItems"] });
    const limit = findCommand(h.program, ["items", "list"]).options.find((option) => option.long === "--limit");
    expect(limit?.flags).toBe("--limit <integer>");
    expect(limit?.argChoices).toEqual(["1"]);
    expect(limit?.defaultValue).toBe(1);
    expect(await h.run("items", "list", "--json")).toBe(0);
    await expect(h.run("items", "list", "--limit", "1.5")).rejects.toThrow(/--limit/);
    expect(h.calls.map((call) => call.input.query)).toEqual([{ status: "open", limit: 1 }]);

    const none = loadSpec();
    none.paths["/items"].get.parameters[1].schema = { type: "integer", enum: [1.5, "2"] };
    expect(() => commandsFromOpenApi(none, { program: new Command("demo"), include: ["listItems"], call: () => ({ status: 200 }) })).toThrow(
      expect.objectContaining({ code: "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER" })
    );
  });

  it("takes a const beside a $ref as the flag's one allowed value", async () => {
    const spec = loadSpec();
    spec.components.schemas.ItemStatus = { type: "string", enum: ["open", "closed"] };
    spec.paths["/items"].get.parameters[0].schema = { $ref: "#/components/schemas/ItemStatus", const: "closed" };
    const h = harness({ spec, include: ["listItems"] });
    await expect(h.run("items", "list", "--status", "open")).rejects.toThrow(/Allowed choices are closed\./);
    expect(await h.run("items", "list", "--status", "closed", "--json")).toBe(0);
    expect(h.calls.map((call) => call.input.query.status)).toEqual(["closed"]);
  });

  it("accepts a oneOf under a body's properties, items or not, which the body itself need not match", async () => {
    const spec = loadSpec();
    const either = { oneOf: [{ type: "string" }, { type: "integer" }] };
    spec.components.schemas.ItemInput = {
      allOf: [{ type: "object", properties: { name: either, tags: { type: "array", items: either } } }],
      not: either,
    };
    const h = harness({ spec, include: ["createItem"] });
    expect(await h.run("items", "create", "--data", '{"name":1}', "--json")).toBe(0);
    expect(h.calls[0].input.body).toEqual({ name: 1 });
  });

  it("accepts a boolean request body schema", async () => {
    const spec = loadSpec();
    spec.components.requestBodies.ItemInput.content["application/json"].schema = true;
    const h = harness({ spec, include: ["createItem"] });
    expect(await h.run("items", "create", "--data", "[1]", "--json")).toBe(0);
    expect(h.calls[0].input.body).toEqual([1]);
  });
});
