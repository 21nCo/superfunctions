import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cac } from "cac";
import { Command, Option } from "commander";

import * as core from "../src/index.js";
import {
  CompletionError,
  completionInstructions,
  fromCac,
  fromCommander,
  renderCompletion,
  type CompletionCommand,
  type CompletionOption,
  type CompletionShell,
  type CompletionSkip,
  type CompletionSkipReason,
  type CompletionSpec,
} from "../src/completion.js";
import { createCacCanary } from "./fixtures/cac/index.js";
import { createCommanderCanary } from "./fixtures/commander/index.js";
import { Commander15Command, Commander15Option, commander15Program } from "./fixtures/completion/commander15.js";
import { goldenProgram } from "./fixtures/completion/program.js";

const SHELLS: readonly CompletionShell[] = ["bash", "zsh", "fish"];
const goldenPath = (shell: CompletionShell): string =>
  fileURLToPath(new URL(`./fixtures/completion/demo.${shell}.golden`, import.meta.url));

/**
 * The golden spec: two levels of subcommands, aliases, choice flags and a flag whose value may be left out. It is also
 * what `fromCommander(goldenProgram())` reads, which leaves the program's hidden command and hidden flag out.
 */
const GOLDEN_SPEC: CompletionSpec = {
  name: "demo",
  options: [
    { long: "--verbose", short: "-v", description: "Show debug output", takesValue: false },
    { long: "--format", short: "-f", description: "Output format: text or json", takesValue: true, choices: ["text", "json"] },
    { long: "--config", description: "Read settings from [path]\nSecond line is dropped", takesValue: true },
  ],
  commands: [
    {
      name: "serve",
      description: "Start the server, don't wait",
      aliases: ["s"],
      options: [{ long: "--port", short: "-p", description: "Port to listen on", takesValue: true }],
      commands: [
        {
          name: "start",
          description: "Start it",
          options: [
            { long: "--mode", description: "Run mode", takesValue: true, choices: ["dev", "prod"] },
            {
              long: "--open",
              short: "-o",
              description: "Open a browser",
              takesValue: true,
              choices: ["chrome", "firefox"],
              valueOptional: true,
            },
          ],
        },
        {
          name: "stop",
          description: "Stop it",
          aliases: ["halt"],
          options: [{ long: "--force", description: "Stop without waiting", takesValue: false }],
        },
      ],
    },
    { name: "cache:clear", description: "Clear the cache", options: [] },
  ],
};

function expectCode(run: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CompletionError);
  expect((thrown as CompletionError).code).toBe(code);
}

describe("completion goldens", () => {
  it.each(SHELLS)("renders the %s script for the golden spec byte for byte", (shell) => {
    const { script, skipped } = renderCompletion(GOLDEN_SPEC, shell);

    if (process.env.UPDATE_COMPLETION_GOLDENS === "1") {
      writeFileSync(goldenPath(shell), script);
    }
    expect(script).toBe(readFileSync(goldenPath(shell), "utf8"));
    expect(skipped).toEqual([]);
  });

  it("keeps the bash script to bash 3.2 constructs", () => {
    const forbidden = [
      "mapfile",
      "readarray",
      "declare -A",
      "local -A",
      "typeset -A",
      "declare -n",
      "local -n",
      "compopt",
      "coproc",
      ";;&",
      "|&",
      "&>",
      "${!",
      ",,}",
      "^^}",
      "@Q}",
      "[[ -v",
      "EPOCHSECONDS",
      "wait -n",
    ];
    const scripts = [
      renderCompletion(GOLDEN_SPEC, "bash").script,
      renderCompletion(
        {
          name: "tool",
          options: [{ long: "--format", short: "-f", takesValue: true, choices: ["text", "json"], inherited: false }],
          commands: [{ name: "cache::purge", options: [{ long: "--region", takesValue: true, choices: ["us::east"] }] }],
        },
        "bash",
      ).script,
    ];
    for (const script of scripts) {
      expect(forbidden.filter((token) => script.includes(token))).toEqual([]);
    }
  });
});

describe("bash completion behaviour", () => {
  const DEFAULT_BREAKS = `"'><=;|&(:`;
  let dir: string;
  let goldenScript: string;

  beforeAll(() => {
    const version = spawnSync("bash", ["--version"], { encoding: "utf8" });
    console.log(`bash --version: ${version.stdout.split("\n")[0]}`);
    dir = mkdtempSync(join(tmpdir(), "clifn-completion-"));
    goldenScript = renderCompletion(GOLDEN_SPEC, "bash").script;
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

  interface BashCase {
    words: string[];
    /** COMP_LINE; the words joined by spaces unless given, and unset when `null`. */
    line?: string | null;
    breaks?: string;
  }

  /**
   * Sources the script in `bash --norc` and returns COMPREPLY for each case, with the cursor on the last word, as
   * bash sets COMP_WORDS, COMP_CWORD, COMP_LINE and COMP_POINT for a line ending at the cursor.
   */
  function completeWith(script: string, program: string, cases: readonly BashCase[]): string[][] {
    const scriptPath = join(dir, `${program}.bash`);
    writeFileSync(scriptPath, script);
    const driver = [
      `source ${quote(scriptPath)}`,
      `complete -p ${program}`,
      `run() {`,
      `  COMP_WORDBREAKS="$1"`,
      `  if [ "$2" = unset ]; then unset COMP_LINE COMP_POINT; else COMP_LINE="$3"; COMP_POINT=\${#COMP_LINE}; fi`,
      `  shift 3`,
      `  COMP_WORDS=("$@")`,
      `  COMP_CWORD=$(($# - 1))`,
      `  COMPREPLY=(stale)`,
      `  $(complete -p ${program} | sed 's/.* -F \\([^ ]*\\) .*/\\1/')`,
      `  for reply in "\${COMPREPLY[@]}"; do printf '%s\\t' "$reply"; done`,
      `  printf '\\n'`,
      `}`,
      ...cases.map(({ words, line, breaks }) =>
        [
          "run",
          quote(breaks ?? DEFAULT_BREAKS),
          line === null ? "unset" : "set",
          quote(line ?? words.join(" ")),
          ...words.map(quote),
        ].join(" "),
      ),
    ].join("\n");
    const driverPath = join(dir, "driver.bash");
    writeFileSync(driverPath, driver);
    const result = spawnSync("bash", ["--norc", "--noprofile", driverPath], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const [registration, ...lines] = result.stdout.split("\n");
    expect(registration).toMatch(new RegExp(`^complete -o default -F _clifn_\\w+ ${program}$`));
    return lines.slice(0, cases.length).map((line) => line.split("\t").slice(0, -1));
  }

  const complete = (cases: readonly BashCase[]): string[][] => completeWith(goldenScript, "demo", cases);

  it.each([
    ["an empty line offers the visible subcommands and aliases", ["demo", ""], ["serve", "s", "cache:clear"]],
    ["a partial subcommand", ["demo", "se"], ["serve"]],
    ["a nested subcommand", ["demo", "serve", ""], ["start", "stop", "halt"]],
    ["a partial nested subcommand", ["demo", "serve", "st"], ["start", "stop"]],
    ["an alias leads to the same subcommands", ["demo", "s", ""], ["start", "stop", "halt"]],
    ["a nested alias keeps its own and inherited flags", ["demo", "serve", "halt", "--"], ["--force", "--port", "--verbose", "--format", "--config"]],
    ["a -- prefix offers long flags", ["demo", "--"], ["--verbose", "--format", "--config"]],
    ["a - prefix offers short flags too", ["demo", "-"], ["--verbose", "-v", "--format", "-f", "--config"]],
    ["choice values after a flag", ["demo", "--format", ""], ["text", "json"]],
    ["choice values after a short flag, filtered", ["demo", "-f", "j"], ["json"]],
    ["a nested flag's choices", ["demo", "s", "start", "--mode", ""], ["dev", "prod"]],
    ["a flag value is skipped on the way to a subcommand", ["demo", "--format", "json", "serve", ""], ["start", "stop", "halt"]],
    ["a flag without choices leaves the value to the default completion", ["demo", "--config", ""], []],
    ["nothing after --", ["demo", "--", ""], []],
    ["a leaf subcommand with no subcommands", ["demo", "serve", "start", ""], []],
    ["the choices of a flag whose value may be left out", ["demo", "serve", "start", "--open", ""], ["chrome", "firefox"]],
    ["a flag after a flag whose value may be left out", ["demo", "serve", "start", "-o", "--m"], ["--mode"]],
    ["a flag whose value was left out does not swallow the next flag", ["demo", "serve", "start", "--open", "--mode", ""], ["dev", "prod"]],
  ] as const)("%s", (_label, words, expected) => {
    expect(complete([{ words: [...words] }])).toEqual([expected]);
  });

  it("joins words bash split at '=' and ':' and replies with the text after the split", () => {
    expect(
      complete([
        // demo --format=j, as bash splits it with '=' in COMP_WORDBREAKS.
        { words: ["demo", "--format", "=", "j"], line: "demo --format=j" },
        // demo --format=, with the cursor right after '='.
        { words: ["demo", "--format", "="], line: "demo --format=" },
        // demo --format=j without '=' in COMP_WORDBREAKS: one word, so the reply keeps the flag.
        { words: ["demo", "--format=j"], breaks: `"'><;|&(:` },
        // demo cache:c, split at ':'.
        { words: ["demo", "cache", ":", "c"], line: "demo cache:c" },
        // demo cache:clear --c: the joined word selects the subcommand.
        { words: ["demo", "cache", ":", "clear", "--c"], line: "demo cache:clear --c" },
        // A value given as --format=json does not consume the next word.
        { words: ["demo", "--format", "=", "json", "se"], line: "demo --format=json se" },
        // Without COMP_LINE, parts next to ':' or '=' are joined.
        { words: ["demo", "cache", ":", "c"], line: null },
      ]),
    ).toEqual([["json"], ["text", "json"], ["--format=json"], ["clear"], ["--config"], ["serve"], ["clear"]]);
  });

  it("keeps words that a blank separates apart after a name ending in ':'", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [],
      commands: [
        {
          name: "cache:",
          options: [{ long: "--force", takesValue: false }],
          commands: [{ name: "purge", options: [] }],
        },
      ],
    };
    expect(
      completeWith(renderCompletion(spec, "bash").script, "tool", [
        { words: ["tool", "cache", ":", "--fo"], line: "tool cache: --fo" },
        { words: ["tool", "cache", ":", "pu"], line: "tool cache: pu" },
        { words: ["tool", "cache", ":", ""], line: "tool cache: " },
        // The cursor right after "cache:": the whole word matches, so the reply completes it.
        { words: ["tool", "cache", ":"], line: "tool cache:" },
      ]),
    ).toEqual([["--force"], ["purge"], ["purge"], [""]]);
  });

  it("joins a run of separators bash keeps as one part, but never across a blank", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [],
      commands: [
        {
          name: "cache::purge",
          options: [
            { long: "--force", takesValue: false },
            { long: "--region", takesValue: true, choices: ["us::east", "eu::west"] },
          ],
        },
        { name: "cache:clear", options: [] },
      ],
    };
    expect(
      completeWith(renderCompletion(spec, "bash").script, "tool", [
        // tool cache::pu, which bash splits into cache, :: and pu.
        { words: ["tool", "cache", "::", "pu"], line: "tool cache::pu" },
        // The cursor right after "cache::": readline replaces the text after the last ':'.
        { words: ["tool", "cache", "::"], line: "tool cache::" },
        // tool cache::purge --: the joined word selects the subcommand.
        { words: ["tool", "cache", "::", "purge", "--"], line: "tool cache::purge --" },
        // A choice value holding '::', as the next word and after '='.
        { words: ["tool", "cache", "::", "purge", "--region", "us", "::", "ea"], line: "tool cache::purge --region us::ea" },
        { words: ["tool", "cache", "::", "purge", "--region", "=", "us", "::", "ea"], line: "tool cache::purge --region=us::ea" },
        // Blanks keep the parts apart: none of them is a subcommand.
        { words: ["tool", "cache", "::", "pu"], line: "tool cache :: pu" },
        { words: ["tool", "cache", "::", "purge", "--"], line: "tool cache :: purge --" },
        { words: ["tool", "cache", "::", "pu"], line: "tool cache:: pu" },
        // A single ':' still joins.
        { words: ["tool", "cache", ":", "cl"], line: "tool cache:cl" },
      ]),
    ).toEqual([["purge"], ["purge"], ["--force", "--region"], ["east"], ["east"], [], [], [], ["clear"]]);
  });

  it("reaches a command whose own name is outside the grammar through its aliases", () => {
    const { script } = renderCompletion(
      {
        name: "tool",
        options: [],
        commands: [
          { name: "bad!", aliases: ["good", "gd"], options: [{ long: "--force", takesValue: false }] },
          { name: "über", aliases: ["uber"], options: [], commands: [{ name: "inner", options: [{ long: "--deep", takesValue: false }] }] },
        ],
      },
      "bash",
    );
    expect(script).not.toMatch(/bad!|über/);
    expect(
      completeWith(script, "tool", [
        { words: ["tool", ""] },
        { words: ["tool", "g"] },
        { words: ["tool", "good", "--"] },
        { words: ["tool", "gd", "--"] },
        { words: ["tool", "u"] },
        { words: ["tool", "uber", ""] },
        { words: ["tool", "uber", "inner", "--"] },
      ]),
    ).toEqual([["good", "gd", "uber"], ["good", "gd"], ["--force"], ["--force"], ["uber"], ["inner"], ["--deep"]]);
  });

  it("offers the nearest definition of a flag a subcommand redefines", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--format", short: "-f", takesValue: true, choices: ["text", "json"] }],
      commands: [
        { name: "serve", options: [{ long: "--format", takesValue: true, choices: ["a", "b"] }] },
        { name: "build", options: [{ short: "-f", takesValue: false }] },
        { name: "lint", options: [] },
      ],
    };
    expect(
      completeWith(renderCompletion(spec, "bash").script, "tool", [
        { words: ["tool", "serve", "--format", ""] },
        { words: ["tool", "serve", "-f", ""] },
        { words: ["tool", "lint", "--format", ""] },
        { words: ["tool", "build", "--format", ""] },
        { words: ["tool", "build", "-f", ""] },
        { words: ["tool", "build", "-"] },
      ]),
    ).toEqual([["a", "b"], ["text", "json"], ["text", "json"], ["text", "json"], [], ["-f", "--format"]]);
  });

  describe("one definition per flag name and level", () => {
    // The program's --format/-f pair; serve pairs -f with another long name, build pairs --format with another short
    // name, and lint redefines the pair for itself only, so its subcommand fix keeps the program's.
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--format", short: "-f", takesValue: true, choices: ["text", "json"] }],
      commands: [
        {
          name: "serve",
          options: [{ long: "--force", short: "-f", takesValue: false }],
          commands: [{ name: "start", options: [] }],
        },
        { name: "build", options: [{ long: "--format", short: "-s", takesValue: true, choices: ["a", "b"] }] },
        {
          name: "lint",
          options: [{ long: "--format", short: "-f", takesValue: true, choices: ["c", "d"], inherited: false }],
          commands: [{ name: "fix", options: [] }],
        },
      ],
    };
    // Per level: the words before the cursor, then the flags and what follows --format and -f (a flag's choices, or
    // the subcommands when the flag is a switch).
    const levels = [
      { words: [], flags: ["--format", "-f"], format: ["text", "json"], f: ["text", "json"] },
      { words: ["serve"], flags: ["--force", "-f", "--format"], format: ["text", "json"], f: ["start"] },
      { words: ["serve", "start"], flags: ["--force", "-f", "--format"], format: ["text", "json"], f: [] },
      { words: ["build"], flags: ["--format", "-s", "-f"], format: ["a", "b"], f: ["text", "json"] },
      { words: ["lint"], flags: ["--format", "-f"], format: ["c", "d"], f: ["c", "d"] },
      { words: ["lint", "fix"], flags: ["--format", "-f"], format: ["text", "json"], f: ["text", "json"] },
    ] as const;

    it("bash replies with the definition in effect at each level", () => {
      const replies = completeWith(
        renderCompletion(spec, "bash").script,
        "tool",
        levels.flatMap(({ words }) => [
          { words: ["tool", ...words, "-"] },
          { words: ["tool", ...words, "--format", ""] },
          { words: ["tool", ...words, "-f", ""] },
        ]),
      );
      // bash offers a level's own flags first; the order within a level is not part of this check.
      const sorted = replies.map((reply, index) => (index % 3 === 0 ? [...reply].sort() : reply));
      expect(sorted).toEqual(levels.flatMap(({ flags, format, f }) => [[...flags].sort(), [...format], [...f]]));
    });

    it("zsh lists the definition in effect at each level", () => {
      const zsh = renderCompletion(spec, "zsh").script;
      const specLines = (fn: string): string[] => {
        const body = zsh.slice(zsh.indexOf(`\n${fn}() {\n`) + 1);
        const start = body.indexOf("  _arguments ");
        const call = body.slice(start, body.indexOf(" && ret=0", start));
        return [...call.matchAll(/^ {4}'(.*)'(?: \\)?$/gm)].map((match) => match[1] as string);
      };
      const tf = ["--format=:value:(text json)", "-f:value:(text json)"];
      const command = ["1: :->command", "*:: :->argument"];
      const files = ["*: :_files"];
      const expected: Record<string, string[]> = {
        __clifn_tool: [...tf, ...command],
        __clifn_tool_1: ["--force", "-f", "--format=:value:(text json)", ...command],
        __clifn_tool_1_1: ["--force", "-f", "--format=:value:(text json)", ...files],
        __clifn_tool_2: ["--format=:value:(a b)", "-s:value:(a b)", "-f:value:(text json)", ...files],
        __clifn_tool_3: ["--format=:value:(c d)", "-f:value:(c d)", ...command],
        // lint's pair is not inherited, so fix keeps the program's.
        __clifn_tool_3_1: [...tf, ...files],
      };
      expect(Object.fromEntries(Object.keys(expected).map((fn) => [fn, specLines(fn)]))).toEqual(expected);
    });

    it("fish gates each line on a name whose definition it holds", () => {
      const fish = renderCompletion(spec, "fish").script;
      expect(fish.split("\n").filter((line) => line.startsWith("complete ") && line.includes("_owns "))).toEqual([
        // serve gives -f to another flag, so the program's pair is split into a line per name.
        `complete -c tool -n '__clifn_tool_owns "" --format' -l 'format' -x -a 'text json'`,
        `complete -c tool -n '__clifn_tool_owns "" -f' -s 'f' -x -a 'text json'`,
        `complete -c tool -n '__clifn_tool_owns serve --force' -l 'force' -s 'f'`,
        `complete -c tool -n '__clifn_tool_owns build --format' -l 'format' -s 's' -x -a 'a b'`,
        `complete -c tool -n '__clifn_tool_owns lint --format' -l 'format' -s 'f' -x -a 'c d'`,
      ]);
      // The definer keeps lint's pair to lint and lets serve's -f pass down; fix falls back to the program's pair.
      expect(fish).toContain(`    switch "$path|$argv[2]"\n        case 'lint|--format' 'lint|-f'\n            echo "$path|value"`);
      expect(fish).toContain(
        `            case 'serve|--force' 'serve|-f'\n                echo "$path|none"\n                return 0\n            case '|--format' '|-f' 'build|--format' 'build|-s'\n                echo "$path|value"`,
      );
    });
  });

  it("offers every commander flag spelling, whichever field holds it", () => {
    // commander 12 stores `--verbose, -v` as long `-v` and short `--verbose`, `--ws, --workspace` as short `--ws`, and
    // a lone `-port` as long.
    const program = new Command("tool");
    program.option("--verbose, -v", "Show debug output");
    program.addOption(new Option("--ws, --workspace <name>", "Workspace").choices(["app", "docs"]));
    program.addOption(new Option("--to, --target [name]", "Target").choices(["web"]));
    program.addOption(new Option("-port <p>", "Port").choices(["80", "443"]));
    program.option("-l, -load", "Load");
    const { script, skipped } = renderCompletion(fromCommander(program), "bash");
    expect(skipped).toEqual([]);
    expect(
      completeWith(script, "tool", [
        { words: ["tool", "--w"] },
        { words: ["tool", "--ws", ""] },
        { words: ["tool", "--workspace", "d"] },
        { words: ["tool", "--to", ""] },
        { words: ["tool", "--to", "--verb"] },
        { words: ["tool", "-port", ""] },
        { words: ["tool", "-port", "80", "-l"] },
        { words: ["tool", "-v"] },
        { words: ["tool", "-"] },
      ]),
    ).toEqual([
      ["--workspace", "--ws"],
      ["app", "docs"],
      ["docs"],
      ["web"],
      ["--verbose"],
      ["80", "443"],
      ["-l", "-load"],
      ["-v"],
      ["--verbose", "-v", "--workspace", "--ws", "--target", "--to", "-port", "-l", "-load"],
    ]);
  });

  it("offers a cac default command's flags at the program level and under its aliases only", () => {
    const cli = cac("tool");
    cli.option("--verbose", "Verbose");
    // cac runs the default command for `tool lint --fix` too.
    cli.command("[...files]", "Lint files").alias("lint").alias("l!").option("--fix", "Fix them").option("--verbose");
    cli.command("serve", "Serve it").option("--port <port>", "Port");

    const { script, skipped } = renderCompletion(fromCac(cli), "bash");
    // The alias `l!` has no usable name, so it is left out with the flags it would carry.
    expect(skipped).toEqual([
      { kind: "command", name: "l!", path: [], reason: "invalid-name" },
      { kind: "option", name: "--fix", path: ["l!"], reason: "invalid-name" },
      { kind: "option", name: "--verbose", path: ["l!"], reason: "invalid-name" },
    ]);
    expect(
      completeWith(script, "tool", [
        { words: ["tool", "--"] },
        { words: ["tool", "serve", "--"] },
        { words: ["tool", ""] },
        { words: ["tool", "lint", "--f"] },
      ]),
    ).toEqual([["--fix", "--verbose"], ["--port", "--verbose"], ["lint", "serve"], ["--fix"]]);
  });

  it("projects only the last cac default command at the program level, with the value rules cac checks together", () => {
    const cli = cac("tool");
    cli.option("--out [path]", "Output");
    cli.option("--mode <value>", "Mode");
    // cac parses a bare `tool ...` with the last default command only; `tool --first` is an unknown option.
    cli.command("[file]", "First default").alias("first").option("--first", "First only");
    cli.command("[...files]", "Lint files").alias("lint").option("--out <path>", "Lint output").option("--mode", "Boolean mode").option("--fix");
    cli.command("serve", "Serve it").option("--port <port>");

    // cac rejects a bare `tool --out` and `tool lint --out` (the default requires a value) but accepts `tool first --out`
    // and `tool serve --out`, which check only the global `[path]`; `tool --mode` always needs a value.
    const globalOut = { long: "--out", description: "Output", takesValue: true, valueOptional: true };
    const spec = fromCac(cli);
    expect(spec).toEqual({
      name: "tool",
      options: [
        { long: "--out", description: "Output", takesValue: true, inherited: false },
        { long: "--mode", description: "Mode", takesValue: true },
        { long: "--fix", takesValue: false, inherited: false },
      ],
      commands: [
        { name: "first", description: "First default", options: [{ long: "--first", description: "First only", takesValue: false }, globalOut] },
        {
          name: "lint",
          description: "Lint files",
          options: [
            { long: "--out", description: "Lint output", takesValue: true },
            { long: "--mode", description: "Boolean mode", takesValue: true },
            { long: "--fix", takesValue: false },
          ],
        },
        { name: "serve", description: "Serve it", options: [{ long: "--port", takesValue: true }, globalOut] },
      ],
    });

    const { script, skipped } = renderCompletion(spec, "bash");
    expect(skipped).toEqual([]);
    expect(
      completeWith(script, "tool", [
        { words: ["tool", "--"] },
        { words: ["tool", "--out", "--"] },
        { words: ["tool", "serve", "--out", "--"] },
        { words: ["tool", "first", "--"] },
      ]),
    ).toEqual([["--out", "--fix", "--mode"], [], ["--port", "--out", "--mode"], ["--first", "--out", "--mode"]]);
  });

  describe("cac programs, checked against cac 6.7.14 itself", () => {
    type CacProgram = ReturnType<typeof cac>;
    type Parsed = { takesValue: boolean; valueOptional: boolean; known: boolean };

    /** A fresh program for each parse, since cac keeps parse state, with an action on each command so cac checks it. */
    const program = (build: (cli: CacProgram) => void): CacProgram => {
      const cli = cac("tool");
      build(cli);
      for (const command of cli.commands) {
        command.action(() => {});
      }
      return cli;
    };

    /**
     * How cac parses `flag` after `words`: whether it keeps the next word as the flag's value, and whether it rejects the
     * flag left without one. A flag cac rejects either way is one the spec gives a value (see `fromCac`).
     */
    const cacParse = (build: (cli: CacProgram) => void, words: string[], flag: string): Parsed => {
      const attempt = (argv: string[]): { args?: readonly string[]; error?: string } => {
        try {
          return { args: program(build).parse(["node", "tool", ...argv]).args };
        } catch (error) {
          return { error: (error as Error).message };
        }
      };
      // The place itself must parse, so a rejection below is the flag's.
      expect(attempt(words)).toEqual({ args: expect.any(Array) });
      const next = attempt([...words, flag, "next-word"]);
      const bare = attempt([...words, flag]);
      const consumes = next.args !== undefined && !next.args.includes("next-word");
      const rejected = bare.error !== undefined;
      const known = ![next.error, bare.error].some((error) => error?.startsWith("Unknown option"));
      return { takesValue: consumes || rejected, valueOptional: consumes && !rejected, known };
    };

    /** The entry `renderCompletion` uses for `flag` under `word` (the program level for `undefined`): its own, then inherited. */
    const specParse = (spec: CompletionSpec, word: string | undefined, flag: string): Parsed | undefined => {
      const command = spec.commands.find((entry) => entry.name === word || entry.aliases?.includes(word ?? ""));
      const offered = word === undefined ? spec.options : [...(command?.options ?? []), ...spec.options.filter((entry) => entry.inherited !== false)];
      const entry = offered.find((option) => option.long === flag || option.short === flag);
      return entry && { takesValue: entry.takesValue, valueOptional: entry.valueOptional === true, known: true };
    };

    /** Every flag the spec offers at every place, as the spec describes it and as cac parses it. */
    const compare = (build: (cli: CacProgram) => void): { spec: Record<string, Parsed | undefined>; cac: Record<string, Parsed> } => {
      const spec = fromCac(program(build));
      const places: (string | undefined)[] = [
        // Without a default command cac checks nothing at the program level (see `fromCac`).
        ...(program(build).commands.some((command) => command.name === "") ? [undefined] : []),
        ...spec.commands.flatMap((command) => [command.name, ...(command.aliases ?? [])]),
      ];
      const result = { spec: {} as Record<string, Parsed | undefined>, cac: {} as Record<string, Parsed> };
      for (const word of places) {
        const own = word === undefined ? spec.options : (spec.commands.find((entry) => entry.name === word || entry.aliases?.includes(word))?.options ?? []);
        const offered = word === undefined ? own : [...own, ...spec.options.filter((entry) => entry.inherited !== false)];
        for (const flag of new Set(offered.flatMap((entry) => [entry.long, entry.short].filter((name): name is string => name !== undefined)))) {
          const key = `${word ?? "(program)"} ${flag}`;
          result.spec[key] = specParse(spec, word, flag);
          result.cac[key] = cacParse(build, word === undefined ? [] : [word], flag);
        }
      }
      return result;
    };

    const caseA = (cli: CacProgram): void => {
      cli.option("-o, --out [path]", "Output");
      cli.command("lint").option("--out <path>", "Lint output").option("--fix");
      cli.command("serve").option("--port <port>");
    };
    const caseB = (cli: CacProgram): void => {
      cli.option("--out [path]", "Output");
      cli.command("[...files]").alias("check").option("--out", "Boolean out");
      cli.command("serve").option("--port <port>");
    };
    const caseC = (cli: CacProgram): void => {
      cli.option("--out-path [path]", "Output");
      cli.command("[...files]").alias("check").option("--outPath <path>");
      cli.command("serve");
    };
    const roundTwo = (cli: CacProgram): void => {
      cli.option("--out [path]", "Output");
      cli.option("--mode <value>", "Mode");
      cli.command("[file]").alias("first").option("--first");
      cli.command("[...files]").alias("lint").option("--out <path>").option("--mode", "Boolean mode").option("--fix");
      cli.command("serve").option("--port <port>");
    };

    it.each([
      ["a global -o, --out [path] that a command requires as --out", caseA],
      ["a global --out [path] that the default command declares boolean", caseB],
      ["a global --out-path [path] that the default command requires as --outPath", caseC],
      ["two default commands and a required global that the last default declares boolean", roundTwo],
      [
        "hyphenated and negated flags and value markers",
        (cli: CacProgram): void => {
          cli.option("-d, --dry-run", "Dry run");
          cli.option("--no-cache", "No cache");
          cli.option("--pair [first] <second>");
          cli.command("[...files]").alias("check").option("--cache [dir]").option("--range [from] [to]");
          cli.command("serve").option("--keep-alive [seconds]");
        },
      ],
      [
        "a default command aliased go declared before a named go",
        (cli: CacProgram): void => {
          cli.command("[...files]").alias("go").alias("check").option("--fix");
          cli.command("go").option("--port <port>");
        },
      ],
      [
        "a named go declared before a default command aliased go",
        (cli: CacProgram): void => {
          cli.command("go").option("--port <port>");
          cli.command("[...files]").alias("go").option("--fix");
        },
      ],
      [
        "two named commands called go",
        (cli: CacProgram): void => {
          cli.command("go").alias("g").option("--a");
          cli.command("go").option("--b");
        },
      ],
    ])("describes each flag of %s as cac parses it", (_label, build) => {
      const { spec, cac: parsed } = compare(build);
      expect(Object.keys(spec).length).toBeGreaterThan(0);
      expect(spec).toEqual(parsed);
    });

    it("gives each colliding command name or alias to the last command cac dispatches it to", () => {
      const defaultFirst = fromCac(
        program((cli) => {
          cli.command("[...files]").alias("go").alias("check").option("--fix");
          cli.command("go").option("--port <port>");
        }),
      );
      expect(defaultFirst.commands).toEqual([
        { name: "check", options: [{ long: "--fix", takesValue: false }] },
        { name: "go", options: [{ long: "--port", takesValue: true }] },
      ]);
      const namedFirst = fromCac(
        program((cli) => {
          cli.command("go").option("--port <port>");
          cli.command("[...files]").alias("go").option("--fix");
        }),
      );
      expect(namedFirst.commands).toEqual([{ name: "go", options: [{ long: "--fix", takesValue: false }] }]);
      const twoNamed = fromCac(
        program((cli) => {
          cli.command("go").alias("g").alias("x").option("--a");
          cli.command("go").option("--b");
        }),
      );
      expect(twoNamed.commands).toEqual([
        { name: "g", aliases: ["x"], options: [{ long: "--a", takesValue: false }] },
        { name: "go", options: [{ long: "--b", takesValue: false }] },
      ]);
      expect(renderCompletion(defaultFirst, "bash").skipped).toEqual([]);
      expect(
        completeWith(renderCompletion(defaultFirst, "bash").script, "tool", [{ words: ["tool", "go", "--"] }, { words: ["tool", "check", "--"] }]),
      ).toEqual([["--port"], ["--fix"]]);
    });

    it("follows cac's value rules in bash, where an inherited spelling's rule changes", () => {
      // (a): cac rejects `tool lint -o --fix`, so `-o` waits for its value in lint and is optional in serve.
      const a = renderCompletion(fromCac(program(caseA)), "bash");
      expect(a.skipped).toEqual([]);
      // (b): the default command's boolean `--out` makes `tool --out x` a flag and a word; serve keeps the global `[path]`.
      const b = renderCompletion(fromCac(program(caseB)), "bash");
      expect(b.skipped).toEqual([]);
      expect([
        ...completeWith(a.script, "tool", [{ words: ["tool", "lint", "-o", "--f"] }, { words: ["tool", "serve", "-o", "--p"] }]),
        ...completeWith(b.script, "tool", [{ words: ["tool", "--out", ""] }, { words: ["tool", "serve", "--out", "--p"] }]),
      ]).toEqual([[], ["--port"], ["check", "serve"], ["--port"]]);
    });
  });

  describe("commander programs, checked against commander 12 itself", () => {
    type Parsed = { takesValue: boolean; valueOptional: boolean; accepts: string[]; known: boolean };
    const WRONG = "not-a-choice";

    /** A fresh program for each parse, since commander keeps parse state; each command gets an action and throws instead of exiting. */
    const program = (build: (root: Command) => void, onAction: (command: Command) => void = () => {}): Command => {
      const root = new Command("tool");
      build(root);
      const prepare = (command: Command): void => {
        command.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
        command.action(function (this: Command) {
          onAction(this);
        });
        command.commands.forEach(prepare);
      };
      prepare(root);
      return root;
    };

    /** Every choice any declaration of `flag` lists in the program, plus one none of them lists. */
    const candidates = (build: (root: Command) => void, flag: string): string[] => {
      const all = new Set<string>();
      const walk = (command: Command): void => {
        for (const option of command.options) {
          if (option.long === flag || option.short === flag) {
            option.argChoices?.forEach((choice) => all.add(choice));
          }
        }
        command.commands.forEach(walk);
      };
      walk(program(build));
      return [...all, WRONG];
    };

    /**
     * How commander parses `flag` after `words`: whether the command that runs gets the next word as an argument, whether
     * a bare flag is rejected, and which values it accepts.
     */
    const commanderParse = (build: (root: Command) => void, words: string[], flag: string): Parsed => {
      const attempt = (argv: string[]): { args?: readonly string[]; error?: string } => {
        let ran: Command | undefined;
        try {
          program(build, (command) => {
            ran = command;
          }).parse(argv, { from: "user" });
          return { args: ran?.args ?? [] };
        } catch (error) {
          return { error: (error as Error).message };
        }
      };
      // The place itself must parse, so a rejection below is the flag's.
      expect(attempt(words)).toEqual({ args: expect.any(Array) });
      const next = attempt([...words, flag, "next-word"]);
      const bare = attempt([...words, flag]);
      const consumes = next.error?.includes("Allowed choices") === true || (next.args !== undefined && !next.args.includes("next-word"));
      const rejected = bare.error !== undefined;
      const takesValue = consumes || rejected;
      const accepts = takesValue
        ? candidates(build, flag).filter((value) => {
            const result = attempt([...words, flag, value]);
            return result.args !== undefined && !result.args.includes(value);
          })
        : [];
      const known = ![next.error, bare.error].some((error) => error?.includes("unknown option"));
      return { takesValue, valueOptional: consumes && !rejected, accepts, known };
    };

    /** The command levels on `words` in the spec, from the program down. */
    const levels = (spec: CompletionSpec, words: string[]): { options: readonly CompletionOption[]; commands?: readonly CompletionCommand[] }[] => {
      const found: { options: readonly CompletionOption[]; commands?: readonly CompletionCommand[] }[] = [spec];
      for (const word of words) {
        const command = found.at(-1)?.commands?.find((entry) => entry.name === word || entry.aliases?.includes(word));
        if (command === undefined) {
          throw new Error(`no command ${word}`);
        }
        found.push(command);
      }
      return found;
    };

    /** The entries offered after `words`: the level's own, then each ancestor's inherited ones, nearest first. */
    const offeredAt = (spec: CompletionSpec, words: string[]): CompletionOption[] => {
      const path = levels(spec, words);
      return [...(path.at(-1)?.options ?? []), ...path.slice(0, -1).reverse().flatMap((level) => level.options.filter((entry) => entry.inherited !== false))];
    };

    const compare = (build: (root: Command) => void): { spec: Record<string, Parsed>; commander: Record<string, Parsed> } => {
      const spec = fromCommander(program(build));
      const places: string[][] = [[]];
      const visit = (commands: readonly CompletionCommand[] | undefined, path: string[]): void => {
        for (const command of commands ?? []) {
          for (const word of [command.name, ...(command.aliases ?? [])]) {
            places.push([...path, word]);
            visit(command.commands, [...path, word]);
          }
        }
      };
      visit(spec.commands, []);
      const result = { spec: {} as Record<string, Parsed>, commander: {} as Record<string, Parsed> };
      for (const words of places) {
        const offered = offeredAt(spec, words);
        for (const flag of new Set(offered.flatMap((entry) => [entry.long, entry.short].filter((name): name is string => name !== undefined)))) {
          const key = `${["tool", ...words].join(" ")} ${flag}`;
          const entry = offered.find((option) => option.long === flag || option.short === flag);
          const all = candidates(build, flag);
          result.spec[key] = {
            takesValue: entry?.takesValue === true,
            valueOptional: entry?.valueOptional === true,
            accepts: entry?.takesValue === true ? (entry.choices ? all.filter((value) => entry.choices?.includes(value)) : all) : [],
            known: true,
          };
          result.commander[key] = commanderParse(build, words, flag);
        }
      }
      return result;
    };

    const sameFlag = (root: Command): void => {
      root.addOption(new Option("--format <type>", "Format").choices(["json", "text"]));
      const serve = root.command("serve").alias("s");
      serve.addOption(new Option("--format <type>", "Serve format").choices(["html", "xml"]));
      serve.option("--port <port>", "Port");
    };
    const hiddenAncestor = (root: Command): void => {
      root.addOption(new Option("--format <type>", "Format").choices(["json", "text"]).hideHelp());
      root.command("serve").addOption(new Option("--format <type>", "Serve format").choices(["html", "xml"])).option("--port <port>", "Port");
    };
    const shortCollision = (root: Command): void => {
      root.option("-f, --force", "Force");
      root.command("serve").option("-f, --file <path>", "File");
    };
    const nested = (root: Command): void => {
      root.addOption(new Option("--level <n>", "Level").choices(["1", "2"]));
      const serve = root.command("serve");
      serve.addOption(new Option("--mode <m>", "Mode").choices(["dev", "prod"]));
      const start = serve.command("start").alias("st");
      start.addOption(new Option("--mode [m]", "Start mode").choices(["a", "b"]));
      start.addOption(new Option("--level <n>", "Start level").choices(["3"]));
      start.option("--watch", "Watch");
    };
    const singleDash = (root: Command): void => {
      root.option("-p", "Pretty");
      root.command("serve").addOption(new Option("-port <p>", "Port").choices(["80", "443"]));
    };

    it.each([
      ["a subcommand flag the program declares too", sameFlag],
      ["a subcommand flag the program declares hidden", hiddenAncestor],
      ["a short spelling the program declares for another flag", shortCollision],
      ["flags redeclared two levels down, behind an alias", nested],
      ["a single-dash spelling that starts with a short the program declares", singleDash],
    ])("describes each flag of %s as commander parses it", (_label, build) => {
      const { spec, commander } = compare(build);
      expect(Object.keys(spec).length).toBeGreaterThan(0);
      expect(spec).toEqual(commander);
    });

    it("leaves out a subcommand's spelling that an ancestor parses, keeping the spellings the ancestor does not declare", () => {
      expect(fromCommander(program(sameFlag)).commands).toEqual([
        { name: "serve", aliases: ["s"], options: [{ long: "--port", description: "Port", takesValue: true }] },
      ]);
      expect(fromCommander(program(hiddenAncestor))).toEqual({
        name: "tool",
        options: [],
        commands: [{ name: "serve", options: [{ long: "--port", description: "Port", takesValue: true }] }],
      });
      expect(fromCommander(program(shortCollision)).commands).toEqual([
        { name: "serve", options: [{ long: "--file", description: "File", takesValue: true }] },
      ]);
      expect(fromCommander(program(nested)).commands[0]?.commands).toEqual([
        { name: "start", aliases: ["st"], options: [{ long: "--watch", description: "Watch", takesValue: false }] },
      ]);
      expect(fromCommander(program(singleDash)).commands).toEqual([{ name: "serve", options: [] }]);
      // commander reads `-port` below the program as its `-p` followed by `-ort`.
      expect(() => program(singleDash).parse(["serve", "-port", "80"], { from: "user" })).toThrow("unknown option '-ort'");
      // The hidden ancestor still parses the spelling, with its own choices.
      expect(() => program(hiddenAncestor).parse(["serve", "--format", "html"], { from: "user" })).toThrow("Allowed choices are json, text");
    });

    it("offers the ancestor's choices in bash where it parses the spelling", () => {
      const { script, skipped } = renderCompletion(fromCommander(program(sameFlag)), "bash");
      expect(skipped).toEqual([]);
      expect(
        completeWith(script, "tool", [{ words: ["tool", "serve", "--format", ""] }, { words: ["tool", "s", "--format", ""] }, { words: ["tool", "serve", "--"] }]),
      ).toEqual([["json", "text"], ["json", "text"], ["--port", "--format"]]);
    });
  });

  it("compares quoted and escaped words by their value and never evaluates them", () => {
    const marker = join(dir, "evaluated");
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--format", short: "-f", takesValue: true, choices: ["text", "json"] }],
      commands: [
        { name: "serve", options: [{ long: "--mode", takesValue: true, choices: ["dev", "prod"] }] },
        { name: "cache:clear", options: [], commands: [{ name: "purge", options: [] }] },
      ],
    };
    expect(
      completeWith(renderCompletion(spec, "bash").script, "tool", [
        { words: ["tool", '"serve"', "--mo"] },
        { words: ["tool", "'serve'", "--mode", ""] },
        { words: ["tool", '"cache:clear"', "pu"] },
        { words: ["tool", "cache\\:clear", "pu"] },
        { words: ["tool", '"--format"', ""] },
        // A quoted flag's value is skipped on the way to the subcommand.
        { words: ["tool", "'-f'", "json", "se"] },
        { words: ["tool", `$(touch ${marker})`, "se"] },
        { words: ["tool", `\`touch ${marker}\``, "--format", ""] },
      ]),
    ).toEqual([["--mode"], ["dev", "prod"], ["purge"], ["purge"], ["text", "json"], ["serve"], ["serve"], ["text", "json"]]);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("fish completion script", () => {
  const golden = renderCompletion(GOLDEN_SPEC, "fish").script;
  const lines = golden.split("\n");
  /** The body of one function of the golden script, without its closing `end`. */
  const fn = (name: string): string => {
    const start = golden.indexOf(`function __clifn_demo_${name} `);
    return golden.slice(start, golden.indexOf("\nend\n", start));
  };

  it("does not let a flag whose value may be left out swallow a following flag", () => {
    // `demo serve start --open --m`: without -r (or -x, which is -r -f), fish completes the word at the cursor as a
    // flag, so --mode is offered.
    expect(lines.filter((line) => line.includes(" -l 'open' "))).toEqual([
      `complete -c demo -n '__clifn_demo_owns serve/start --open' -l 'open' -s 'o' -f -a 'chrome firefox' -d 'Open a browser'`,
    ]);
    expect(lines).toContain(`complete -c demo -n '__clifn_demo_owns serve/start --mode' -l 'mode' -x -a 'dev prod' -d 'Run mode'`);
    // `demo serve start --open `: the value line offers the choices after a separate --open or -o, and holds only while
    // the word at the cursor does not start with -.
    expect(lines).toContain(`complete -c demo -n '__clifn_demo_value serve/start --open -o' -f -a 'chrome firefox' -d 'Open a browser'`);
    // In each reading (commander c, cac/mri m), the word at the cursor is a value of --open only when it does not start
    // with -; one commander requires is the value whatever it starts with.
    expect(fn("value").split("\n").slice(1)).toEqual([
      "    set -l cur (commandline -ct)",
      "    for reading in c m",
      "        set -l state (__clifn_demo_path $reading); or continue",
      `        test $state[2] = value; or begin; test $state[2] = optional; and not string match -q -- '-*' "$cur"; end; or continue`,
      "        for flag in $state[3..-1]",
      `            contains -- "$flag" $argv[2..-1]; and string match -q -- "$argv[1]|*" (__clifn_demo_definer "$state[1]" "$flag"); and return 0`,
      "        end",
      "    end",
      "    return 1",
    ]);
    // The path walk reads a word after --open as its value unless it starts with -, and reports --open as the flag
    // whose value is at the cursor only when it is the last word before it.
    const path = fn("path");
    expect(path).toContain(`        if test $skip = value; or begin; test $skip = optional; and not string match -q -- '-*' "$word"; end\n            set skip none\n            continue\n        end\n        set skip none\n`);
    expect(path).toContain(`        end\n    end\n    printf '%s\\n' "$path" $skip $flags`);
    // So a subcommand is offered only where some reading does not read the word at the cursor as a value.
    expect(fn("at").split("\n").slice(1)).toEqual([
      "    for reading in c m",
      "        set -l state (__clifn_demo_path $reading); or continue",
      `        test "$state[1]" = "$argv[1]"; and test $state[2] = none; and return 0`,
      "    end",
      "    return 1",
    ]);
  });

  it("hands a flag that fish's echo would read as its own option, such as -n or -e, to the value line intact", () => {
    const flags = ["-n", "-e", "-s", "-E"];
    const { script } = renderCompletion(
      { name: "tool", options: flags.map((short) => ({ short, takesValue: true, choices: ["dev"], valueOptional: true })), commands: [] },
      "fish",
    );
    for (const flag of flags) {
      expect(script).toContain(`complete -c tool -n '__clifn_tool_value "" ${flag}' -f -a 'dev'\n`);
    }
    // `echo -n` prints nothing and `echo -e` an empty line, so a user-typed word never reaches echo.
    expect(script).toContain(`    printf '%s\\n' "$path" $skip $flags\n`);
    expect(script).not.toMatch(/echo[^\n]*\$(flag|flags)\b/);
  });

  it("completes files after a flag without choices and gives every flag with a value a value line", () => {
    const { script } = renderCompletion(
      {
        name: "tool",
        options: [
          { long: "--log", takesValue: true, valueOptional: true },
          { long: "--target", short: "-tg", takesValue: true, choices: ["web"], valueOptional: true },
          { short: "-port", takesValue: true, choices: ["80", "443"], valueOptional: true },
          { long: "--out", takesValue: true },
        ],
        commands: [],
      },
      "fish",
    );
    expect(script.split("\n").filter((line) => line.startsWith("complete "))).toEqual([
      `complete -c tool -n '__clifn_tool_ended' -F`,
      `complete -c tool -n '__clifn_tool_owns "" --log' -l 'log' -F`,
      `complete -c tool -n '__clifn_tool_value "" --log' -F`,
      // fish offers an old-style option's values after it without -r, and fish drops the same value offered twice, so
      // the value line may name -tg and -port too: it is what offers them after a group such as -vtg.
      `complete -c tool -n '__clifn_tool_owns "" --target' -l 'target' -o 'tg' -f -a 'web'`,
      `complete -c tool -n '__clifn_tool_value "" --target -tg' -f -a 'web'`,
      `complete -c tool -n '__clifn_tool_owns "" -port' -o 'port' -f -a '80 443'`,
      `complete -c tool -n '__clifn_tool_value "" -port' -f -a '80 443'`,
      // A flag whose value is required: fish reads the value after --out itself, the value line after -v-out.
      `complete -c tool -n '__clifn_tool_owns "" --out' -l 'out' -r -F`,
      `complete -c tool -n '__clifn_tool_value "" --out' -F`,
    ]);
  });

  it("keeps a redefined flag to its nearest definition", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--format", short: "-f", takesValue: true, choices: ["text", "json"] }],
      commands: [
        { name: "serve", options: [{ long: "--format", takesValue: true, choices: ["a", "b"] }] },
        { name: "lint", options: [] },
      ],
    };
    const fish = renderCompletion(spec, "fish").script;
    // --format is split from -f because serve defines it alone; each line holds only where its level is the nearest definer.
    expect(fish).toContain(`complete -c tool -n '__clifn_tool_owns "" --format' -l 'format' -x -a 'text json'\n`);
    expect(fish).toContain(`complete -c tool -n '__clifn_tool_owns "" -f' -s 'f' -x -a 'text json'\n`);
    expect(fish).toContain(`complete -c tool -n '__clifn_tool_owns serve --format' -l 'format' -x -a 'a b'\n`);
    expect(fish).toContain(`            case '|--format' '|-f' 'serve|--format'\n                echo "$path|value"`);
  });

  it("splits only the definition a level redefines in part, below a full redefinition too", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--format", short: "-f", takesValue: true, choices: ["text", "json"] }],
      commands: [
        {
          name: "build",
          options: [{ long: "--format", short: "-f", takesValue: true, choices: ["x"] }],
          commands: [{ name: "deep", options: [{ short: "-f", takesValue: false }] }],
        },
        { name: "lint", options: [] },
      ],
    };
    const script = renderCompletion(spec, "fish").script;
    expect(script.split("\n").filter((line) => line.startsWith("complete ") && line.includes("_owns "))).toEqual([
      // build redefines both names, so the program's flag keeps one line.
      `complete -c tool -n '__clifn_tool_owns "" --format' -l 'format' -s 'f' -x -a 'text json'`,
      // deep redefines only -f, so build's flag gets a line per name.
      `complete -c tool -n '__clifn_tool_owns build --format' -l 'format' -x -a 'x'`,
      `complete -c tool -n '__clifn_tool_owns build -f' -s 'f' -x -a 'x'`,
      `complete -c tool -n '__clifn_tool_owns build/deep -f' -s 'f'`,
    ]);
  });

  it.each([
    { name: "--format", passes: "--format" },
    { name: "-f", passes: "-f" },
  ])("splits a flag a level passes down only in part, for its flagless child ($passes passes down)", ({ passes }) => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--format", short: "-f", takesValue: true, choices: ["a"] }],
      commands: [
        {
          name: "m",
          options: [
            { long: "--format", takesValue: true, choices: ["b"], inherited: passes === "--format" },
            { short: "-f", takesValue: false, inherited: passes === "-f" },
          ],
          commands: [{ name: "c", options: [] }],
        },
      ],
    };
    const script = renderCompletion(spec, "fish").script;
    // At m both names are m's own, but at c only the one m passes down is m's: the other is still the program's.
    expect(script.split("\n").filter((line) => line.startsWith("complete ") && line.includes("_owns "))).toEqual([
      `complete -c tool -n '__clifn_tool_owns "" --format' -l 'format' -x -a 'a'`,
      `complete -c tool -n '__clifn_tool_owns "" -f' -s 'f' -x -a 'a'`,
      `complete -c tool -n '__clifn_tool_owns m --format' -l 'format' -x -a 'b'`,
      `complete -c tool -n '__clifn_tool_owns m -f' -s 'f'`,
    ]);
  });

  it("splits exactly the flags some but not all of whose names resolve to them at some level", () => {
    // Oracle: resolve every name at every level (the level's own definition, else the nearest one passed down) and
    // split a flag wherever the names resolving to it at a level are some but not all of its names.
    const shapes: CompletionOption[] = [
      { long: "--format", short: "-f", takesValue: true },
      { long: "--format", takesValue: false },
      { short: "-f", takesValue: true },
      { long: "--mode", short: "-m", takesValue: false },
      { long: "--mode", short: "-f", takesValue: true },
      { long: "--format", short: "-m", takesValue: false },
      { short: "-m", takesValue: false },
    ];
    let seed = 7;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const options = (): CompletionOption[] => {
      const picked: CompletionOption[] = [];
      const used = new Set<string>();
      for (let tries = random(4); tries > 0; tries -= 1) {
        const option = { ...shapes[random(shapes.length)]!, inherited: random(3) !== 0 };
        const names = [option.long, option.short].filter((name): name is string => name !== undefined);
        if (names.every((name) => !used.has(name))) {
          names.forEach((name) => used.add(name));
          picked.push(option);
        }
      }
      return picked;
    };
    const command = (name: string, depth: number): CompletionCommand => ({
      name,
      options: options(),
      commands: depth === 3 ? [] : ["a", "b"].slice(0, random(3)).map((child) => command(child, depth + 1)),
    });
    const optionNames = (option: CompletionOption): string[] =>
      [option.long, option.short].filter((name): name is string => name !== undefined);
    for (let round = 0; round < 300; round += 1) {
      const root = command("tool", 0);
      const spec: CompletionSpec = { name: "tool", options: root.options, commands: root.commands ?? [] };
      const split = new Set<CompletionOption>();
      const visit = (level: CompletionCommand, key: string, passedDown: ReadonlyMap<string, CompletionOption>): void => {
        const resolved = new Map(passedDown);
        level.options.forEach((option) => optionNames(option).forEach((name) => resolved.set(name, option)));
        const counts = new Map<CompletionOption, number>();
        resolved.forEach((option) => counts.set(option, (counts.get(option) ?? 0) + 1));
        counts.forEach((count, option) => count !== optionNames(option).length && split.add(option));
        const passed = new Map(passedDown);
        level.options
          .filter((option) => option.inherited !== false)
          .forEach((option) => optionNames(option).forEach((name) => passed.set(name, option)));
        (level.commands ?? []).forEach((child) => visit(child, key === "" ? child.name : `${key}/${child.name}`, passed));
      };
      visit(root, "", new Map());
      const expected: string[] = [];
      const collect = (level: CompletionCommand, key: string): void => {
        for (const option of level.options) {
          const names = optionNames(option);
          for (const name of split.has(option) ? names : names.slice(0, 1)) {
            expected.push(`${key === "" ? '""' : key} ${name}`);
          }
        }
        (level.commands ?? []).forEach((child) => collect(child, key === "" ? child.name : `${key}/${child.name}`));
      };
      collect(root, "");
      const rendered = renderCompletion(spec, "fish");
      expect(rendered.skipped).toEqual([]);
      const owns = rendered.script
        .split("\n")
        .filter((line) => line.startsWith("complete "))
        .flatMap((line) => /-n '__clifn_tool_owns (\S+ \S+)'/.exec(line)?.[1] ?? []);
      expect(owns, JSON.stringify(spec)).toEqual(expected);
    }
  });

  it("reads the command line as commander and as cac/mri do, and offers what either reading would", () => {
    // The spec does not say which parser built it, so each condition holds where either reading does. Commander reads
    // a group's first letter, when a flag without a value, and then the rest of the word again whole (-p in -vp, a
    // declared -op in -vop, --out in -v-out), by the level that defines the letter or one below it, never an ancestor;
    // a letter that takes a value or that the spec does not hold there (-p80, a hidden -x in -xp) ends the reading, and
    // a required value is the next word whatever it starts with. cac/mri read every letter of a single-dash word as a
    // flag, the last, like any flag mri does not know, taking the next word that does not start with - unless it is a
    // switch. So, checked in fish 4.9.3: `demo serve -vp start --m` completes as `demo serve -p start --m`;
    // `demo -v-config -- se` offers serve (commander reads -- as --config's value) and files (mri ends the flags there);
    // `demo -v-config --label serve --` offers serve's flags (commander) and the program's (mri reads serve as the value
    // of an unknown --label); `demo -v-format ` and `demo -vf ` offer text and json; `demo serve start -v- --mo`
    // offers --mode, and a declared old-style name such as -port still matches whole first.
    expect(fn("group").split("\n").slice(1)).toEqual([
      "    set -l path $argv[1]",
      "    set -l rest $argv[2]",
      "    set -l from ''",
      `    while string match -qr -- '^-[^-].' "$rest"`,
      `        set -l kind (__clifn_demo_definer "$path" -(string sub -s 2 -l 1 -- "$rest"))`,
      `        test -z "$from"; or string match -q -- "$from|*" "$kind"; or string match -q -- "$from/*" "$kind"; or return 1`,
      `        string match -q -- '*|none' "$kind"; or return 1`,
      `        set from (string replace -r -- '[|][^|]*$' '' "$kind")`,
      `        set rest -(string sub -s 3 -- "$rest")`,
      `        set -l found (__clifn_demo_definer "$path" "$rest")`,
      `        if test -n "$found"; and begin; test -z "$from"; or string match -q -- "$from|*" "$found"; or string match -q -- "$from/*" "$found"; end`,
      `            printf '%s\\n' "$rest" "$found"`,
      "            return 0",
      "        end",
      "    end",
      "    return 1",
    ]);
    // Only a literal standalone -- ends a reading.
    expect(golden.match(/'--'/g)).toEqual(["'--'"]);
    expect(fn("path")).toContain(
      [
        `        if test "$word" = '--'`,
        `            return 1`,
        `        end`,
        `        if string match -q -- '-*' "$word"`,
        `            set flags "$word"`,
        `            set -l found (__clifn_demo_definer "$path" "$word")`,
        `            if test $argv[1] = m; and string match -qr -- '^-+no-' "$word"`,
        `                set found ''`,
        `            else if test -n "$found"`,
        `            else if test $argv[1] = c`,
        `                set -l read (__clifn_demo_group "$path" "$word"); and set flags $read[1]; and set found $read[2]`,
        `            else if not string match -q -- '*=*' "$word"`,
        `                string match -qr -- '^-[^-]' "$word"; and set flags -(string sub -s -1 -- "$word")`,
        `                set found (__clifn_demo_definer "$path" "$flags"); or set found '|optional'`,
        `            end`,
        `            string match -q -- '*|value' "$found"; and set skip value`,
        `            string match -q -- '*|optional' "$found"; and set skip optional`,
        `            test $argv[1] = m; and test $skip = value; and set skip optional`,
        `            continue`,
        `        end`,
      ].join("\n"),
    );
    // A flag line, a subcommand line and a value line hold where either reading does.
    expect(fn("owns").split("\n").slice(1)).toEqual([
      "    for reading in c m",
      "        set -l state (__clifn_demo_path $reading); or continue",
      `        string match -q -- "$argv[1]|*" (__clifn_demo_definer "$state[1]" "$argv[2]"); and return 0`,
      "    end",
      "    return 1",
    ]);
    // mri reads --no-color and -no-color as a negation that takes no value, even when declared with one: `tool
    // --no-color run --ro` does not offer a program-only --root. A required value keeps -r (-x), so fish offers no group that runs past it (-fv).
    expect(lines).toContain(`complete -c demo -n '__clifn_demo_owns "" --format' -l 'format' -s 'f' -x -a 'text json' -d 'Output format: text or json'`);
    // The value lines offer --format's, --port's and --mode's values after a group names them.
    expect(lines).toContain(`complete -c demo -n '__clifn_demo_value "" --format -f' -f -a 'text json' -d 'Output format: text or json'`);
    expect(lines).toContain(`complete -c demo -n '__clifn_demo_value serve --port -p' -F -d 'Port to listen on'`);
    expect(lines).toContain(`complete -c demo -n '__clifn_demo_value serve/start --mode' -f -a 'dev prod' -d 'Run mode'`);
    // The definer answers -v, -p and -o at the path a group reaches, as it does for the separate flags.
    expect(fn("definer")).toContain(`'|--verbose' '|-v' 'serve/stop|--force'\n                echo "$path|none"`);
    expect(fn("definer")).toContain(`'serve|--port' 'serve|-p'`);
    expect(fn("definer")).toContain(`'serve/start|--open' 'serve/start|-o'`);
  });

  it("gives a declared old-style flag reached through a group its values, as after the flag itself", () => {
    const { script } = renderCompletion(
      {
        name: "tool",
        options: [
          { short: "-v", takesValue: false },
          { short: "-o", takesValue: false },
          { short: "-op", takesValue: true, choices: ["a1", "a2"] },
          { short: "-p", takesValue: true, choices: ["b1"] },
          { long: "--out", takesValue: true, choices: ["json", "table"] },
        ],
        commands: [{ name: "run", options: [] }],
      },
      "fish",
    );
    // `tool -vop ` (commander: -v -op; cac: -v -o -p) offers a1 a2 and b1, while `tool -op ` offers a1 a2 and
    // `tool -p ` b1; `tool -v-out ` (commander: -v --out) offers json table; `tool -vop run` reads run as a value.
    // Checked in fish 4.9.3: with -x on the -p line, fish read -vop as -v -o -p itself and offered b1 alone, so -p,
    // which ends the old-style -op, has no -r; -op and --out keep it.
    expect(script).toContain(`complete -c tool -n '__clifn_tool_owns "" -op' -o 'op' -x -a 'a1 a2'\n`);
    expect(script).toContain(`complete -c tool -n '__clifn_tool_value "" -op' -f -a 'a1 a2'\n`);
    expect(script).toContain(`complete -c tool -n '__clifn_tool_owns "" -p' -s 'p' -f -a 'b1'\n`);
    expect(script).toContain(`complete -c tool -n '__clifn_tool_value "" -p' -f -a 'b1'\n`);
    expect(script).toContain(`complete -c tool -n '__clifn_tool_value "" --out' -f -a 'json table'\n`);
    expect(script).toContain(`complete -c tool -n '__clifn_tool_at ""' -f -a 'run'\n`);
    // Only where the two can meet: a long alias keeps -r on its own line, and an -op in a sibling, kept to its own
    // level, or below a child that redefines the short name (c's -s and -os) leaves the short name alone.
    const scoped = renderCompletion(
      {
        name: "tool",
        options: [
          { short: "-v", takesValue: false },
          { long: "--port", short: "-p", takesValue: true, choices: ["dev"] },
          { long: "--root", short: "-r", takesValue: true, inherited: false },
          { short: "-s", takesValue: true },
        ],
        commands: [
          { name: "near", options: [{ short: "-op", takesValue: true }] },
          { name: "a", options: [{ long: "--peer", short: "-q", takesValue: true }] },
          { name: "c", options: [{ short: "-s", takesValue: false }, { short: "-os", takesValue: true }] },
          { name: "b", options: [{ short: "-oq", takesValue: true }, { short: "-xr", takesValue: true }] },
        ],
      },
      "fish",
    ).script;
    expect(scoped.split("\n").filter((line) => line.startsWith("complete ") && line.includes("_owns "))).toEqual([
      `complete -c tool -n '__clifn_tool_owns "" -v' -s 'v'`,
      `complete -c tool -n '__clifn_tool_owns "" --port' -l 'port' -x -a 'dev'`,
      `complete -c tool -n '__clifn_tool_owns "" -p' -s 'p' -f -a 'dev'`,
      `complete -c tool -n '__clifn_tool_owns "" --root' -l 'root' -s 'r' -r -F`,
      `complete -c tool -n '__clifn_tool_owns "" -s' -s 's' -r -F`,
      `complete -c tool -n '__clifn_tool_owns near -op' -o 'op' -r -F`,
      `complete -c tool -n '__clifn_tool_owns a --peer' -l 'peer' -s 'q' -r -F`,
      `complete -c tool -n '__clifn_tool_owns c -s' -s 's'`,
      `complete -c tool -n '__clifn_tool_owns c -os' -o 'os' -r -F`,
      `complete -c tool -n '__clifn_tool_owns b -oq' -o 'oq' -r -F`,
      `complete -c tool -n '__clifn_tool_owns b -xr' -o 'xr' -r -F`,
    ]);
  });

  it("offers no flags, subcommands or choices after a standalone --, leaving fish's default file completion", () => {
    expect(fn("path")).toContain(`        if test "$word" = '--'\n            return 1\n        end`);
    const completeLines = lines.filter((candidate) => candidate.startsWith("complete "));
    expect(completeLines.length).toBeGreaterThan(0);
    for (const line of completeLines) {
      expect(line).toMatch(/^complete -c demo -n '__clifn_demo_(at|owns|value|ended)[ ']/);
    }
    // Like bash's complete -o default: no line turns files off unconditionally or after --, so fish still offers them,
    // and where only one reading has passed a -- (`demo -v-config -- se`), -F keeps them beside the other's serve.
    expect(golden).not.toMatch(/^complete -c demo( -[a-zA-Z])* -f\b/m);
    expect(completeLines[0]).toBe(`complete -c demo -n '__clifn_demo_ended' -F`);
    expect(fn("ended")).toContain("    not __clifn_demo_path c >/dev/null; or not __clifn_demo_path m >/dev/null");
    // Every other line's condition fails once both readings do.
    for (const name of ["at", "owns", "value"]) {
      expect(fn(name)).toContain("        set -l state (__clifn_demo_path $reading); or continue\n");
      expect(fn(name)).toMatch(/\n    return 1$/);
    }
  });
});

describe("zsh completion script", () => {
  const golden = renderCompletion(GOLDEN_SPEC, "zsh").script;
  /** The body of the zsh function `fn`, from its first line to its closing brace. */
  const zshFunction = (script: string, fn: string): string => {
    const start = script.indexOf(`\n${fn}() {\n`) + 1;
    return script.slice(start, script.indexOf("\n}\n", start) + 2);
  };
  const definedFunctions = (script: string): string[] => [...script.matchAll(/^(\S+)\(\) \{$/gm)].map((match) => match[1] as string);
  const hasZsh = spawnSync("zsh", ["-c", "exit 0"]).status === 0;

  it("ends _arguments' own switches with a standalone : so the first spec is always a flag", () => {
    // _arguments has switches of its own (-n, -M <matcher>, -s, -w, ...): without the `:`, zsh 5.9 reads a first spec
    // -n as `_arguments -n` and `-Mode:value:(purple)` as -M with the matcher `ode:value:(purple)`.
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ short: "-n", description: "Dry run", takesValue: false }],
      commands: [{ name: "go", options: [{ short: "-Mode", takesValue: true, choices: ["purple"] }] }],
    };
    const zsh = renderCompletion(spec, "zsh").script;
    expect(zsh).toContain(`  _arguments -C -A '-*' : \\\n    '-n[Dry run]' \\\n`);
    expect(zsh).toContain(`  _arguments -C : \\\n    '-Mode:value:(purple)' \\\n    '-n[Dry run]' \\\n`);
    for (const script of [zsh, golden]) {
      const calls = script.split("\n").filter((line) => line.includes("_arguments"));
      expect(calls.length).toBeGreaterThan(1);
      expect(calls.every((line) => /^ {2}_arguments -C(?: -A '-\*')? : \\$/.test(line))).toBe(true);
    }
  });

  it("keeps a trailing - in a flag name, which _arguments would read as a value in the same word", () => {
    // `-x-:value:...` or `-x-[help]` registers -x taking a value in the same word. A `+` after the name keeps the -
    // (an `=` would be inserted with the name, and `\-` would keep the backslash in it); a bare name keeps it as it is,
    // where a `+` or `=` with nothing after it would become part of the name.
    const spec: CompletionSpec = {
      name: "tool",
      options: [
        { short: "-x-", description: "Pick", takesValue: true, choices: ["aa", "bb"] },
        { long: "--dry-run-", description: "Dry", takesValue: true, choices: ["cc"] },
        { short: "-y-", takesValue: true, choices: ["yy"], valueOptional: true },
        { long: "--quiet-", short: "-q-", description: "Quiet", takesValue: false },
        { long: "--bare-", short: "-b-", takesValue: false },
        { long: "--dry-run", short: "-d", description: "No trailing dash", takesValue: false },
        { short: "-o", takesValue: true, choices: ["a-"] },
      ],
      commands: [],
    };
    const { script, skipped } = renderCompletion(spec, "zsh");
    expect(skipped).toEqual([]);
    expect(script).toContain(
      [
        `    '-x-+[Pick]:value:(aa bb)' \\`,
        `    '--dry-run-=[Dry]:value:(cc)' \\`,
        `    '-y-+::value:(yy)' \\`,
        `    '--quiet-+[Quiet]' \\`,
        `    '-q-+[Quiet]' \\`,
        `    '--bare-' \\`,
        `    '-b-' \\`,
        `    '--dry-run[No trailing dash]' \\`,
        `    '-d[No trailing dash]' \\`,
        `    '-o:value:(a-)' \\`,
      ].join("\n"),
    );
  });

  it("escapes descriptions and names for POSIX single quotes and _arguments and _describe fields", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [
        { long: "--a", description: "it's a [b]: c\\d $HOME (x)", takesValue: true, choices: ["x:y"] },
        { long: "--b:c", short: "-e:", takesValue: false },
      ],
      commands: [{ name: "run:all", description: "it's: [x]\\", aliases: ["r:a"], options: [] }],
    };
    const zsh = renderCompletion(spec, "zsh").script;
    expect(zsh).toContain(`    '--a=[it'\\''s a \\[b\\]\\: c\\\\d $HOME (x)]:value:(x\\:y)' \\\n`);
    expect(zsh).toContain(`    '--b\\:c' \\\n    '-e\\:' \\\n`);
    expect(zsh).toContain(`        'run\\:all:it'\\''s\\: \\[x\\]\\\\'\n        'r\\:a:it'\\''s\\: \\[x\\]\\\\'\n`);
    // `case` patterns are quoted words, not fields, so they keep the names as they are.
    expect(zsh).toContain(`        'run:all'|'r:a')\n          __clifn_tool_1 && ret=0\n`);
  });

  it("shows the first line of a description, at most 80 characters, without control characters", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--a", description: `${"x".repeat(79)}yz\nsecond`, takesValue: false }],
      commands: [
        { name: "run", description: "first\r\nsecond", options: [] },
        { name: "ansi", description: "\u001b[31mred\u0007", options: [] },
        { name: "wide", description: `${"é".repeat(81)}`, options: [] },
        { name: "bare", options: [] },
      ],
    };
    const zsh = renderCompletion(spec, "zsh").script;
    expect(zsh).toContain(`    '--a[${"x".repeat(79)}y]' \\\n`);
    expect(zsh).toContain(`        'run:first'\n        'ansi:\\[31mred'\n        'wide:${"é".repeat(80)}'\n        'bare'\n      )\n`);
    expect(zsh).not.toMatch(/second|\u001b|\u0007|\r/);
  });

  it("keeps a redefined flag to its nearest definition and a flag that is not inherited to its own level", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--format", short: "-f", takesValue: true, choices: ["text", "json"] }],
      commands: [
        { name: "serve", options: [{ long: "--format", takesValue: true, choices: ["a", "b"] }] },
        {
          name: "lint",
          options: [{ long: "--fix", takesValue: false, inherited: false }],
          commands: [{ name: "all", options: [] }],
        },
      ],
    };
    const zsh = renderCompletion(spec, "zsh").script;
    expect(zshFunction(zsh, "__clifn_tool_1")).toContain(
      `  _arguments -C : \\\n    '--format=:value:(a b)' \\\n    '-f:value:(text json)' \\\n    '*: :_files' && ret=0\n`,
    );
    expect(zshFunction(zsh, "__clifn_tool_2")).toContain(`  _arguments -C -A '-*' : \\\n    '--fix' \\\n    '--format=:value:(text json)' \\\n`);
    expect(zshFunction(zsh, "__clifn_tool_2_1")).toContain(`  _arguments -C : \\\n    '--format=:value:(text json)' \\\n    '-f:value:(text json)' \\\n`);
  });

  describe("a standalone --", () => {
    /** The `case` that reads the words before the cursor in `fn`, from `case` to `esac`. */
    const scan = (fn: string): string => {
      const body = zshFunction(golden, fn);
      return body.slice(body.indexOf("  for (( i = 2; i < CURRENT; i++ )); do\n"), body.indexOf("  done\n") + 7);
    };
    const filesAfterDashes = `      --)\n        _files && ret=0\n        return ret\n        ;;\n`;

    it("offers only files after a -- that ends the options, at every level, before _arguments runs", () => {
      const functions = definedFunctions(golden);
      expect(functions).toEqual(["__clifn_demo", "__clifn_demo_1", "__clifn_demo_1_1", "__clifn_demo_1_2", "__clifn_demo_2"]);
      for (const fn of functions) {
        const body = zshFunction(golden, fn);
        expect(scan(fn)).toContain(filesAfterDashes);
        expect(body.indexOf("  for (( i = 2; i < CURRENT; i++ )); do\n")).toBeLessThan(body.indexOf("  _arguments "));
      }
      // -S would end the options at a -- that is a flag's value (`demo --format -- `), so the words are read instead.
      expect(golden).not.toMatch(/_arguments[^\n]* -S/);
    });

    it("skips a flag's value as bash reads it, so a -- read as that value ends nothing", () => {
      // demo --format -- <TAB> still offers subcommands, while demo serve start --open -- <TAB> (a value that may be
      // left out, which a following word that starts with - never fills) offers files, as does
      // demo serve start --open chrome -- <TAB>.
      expect(scan("__clifn_demo")).toBe(
        [
          "  for (( i = 2; i < CURRENT; i++ )); do",
          "    case $words[i] in",
          "      --)",
          "        _files && ret=0",
          "        return ret",
          "        ;;",
          "      '--format'|'-f'|'--config')",
          "        (( i++ ))",
          "        ;;",
          "      -?*)",
          "        ;;",
          "      *)",
          "        break",
          "        ;;",
          "    esac",
          "  done\n",
        ].join("\n"),
      );
      expect(scan("__clifn_demo_1_1")).toContain(`      '--mode'|'--port'|'-p'|'--format'|'-f'|'--config')\n        (( i++ ))\n`);
      expect(scan("__clifn_demo_1_1")).toContain(
        `      '--open'|'-o')\n        if [[ $words[i+1] != -* ]]; then\n          (( i++ ))\n        fi\n        ;;\n    esac\n`,
      );
      expect(scan("__clifn_demo")).not.toContain("--open");
      expect(scan("__clifn_demo_1_2")).toContain(`      '--port'|'-p'|'--format'|'-f'|'--config')\n`);
    });

    it("stops reading at the subcommand word where there are subcommands and reads every word at the last level", () => {
      // demo serve -- start --mo<TAB>: the program stops at serve and hands the words from serve on to serve's
      // function, whose own reading finds the --. A level without subcommands has no word after which the options stop.
      for (const fn of ["__clifn_demo", "__clifn_demo_1"]) {
        expect(scan(fn)).toContain("      -?*)\n        ;;\n      *)\n        break\n        ;;\n");
      }
      for (const fn of ["__clifn_demo_1_1", "__clifn_demo_1_2", "__clifn_demo_2"]) {
        expect(scan(fn)).not.toContain("break");
      }
      // cache:clear takes no flag with a value, so it has only the -- case.
      expect(scan("__clifn_demo_2")).toBe(
        `  for (( i = 2; i < CURRENT; i++ )); do\n    case $words[i] in\n${filesAfterDashes}      '--format'|'-f'|'--config')\n        (( i++ ))\n        ;;\n    esac\n  done\n`,
      );
      const bare = renderCompletion({ name: "tool", options: [], commands: [] }, "zsh").script;
      expect(bare).toContain(`    case $words[i] in\n${filesAfterDashes}    esac\n`);
    });
  });

  it("reads the words before the cursor by their value once, in the program's function", () => {
    // demo '--' ser<TAB>, demo 'serve' -- start --mo<TAB> and demo '--format' <TAB> complete as without the quotes:
    // _arguments, the reading of -- and the dispatch on $line[1] compare the words as they are.
    const unquote = `  words[2,CURRENT-1]=("\${(@Q)words[2,CURRENT-1]}")\n`;
    expect(zshFunction(golden, "__clifn_demo")).toContain(`  typeset -A opt_args\n${unquote}  for (( i = 2;`);
    // The subcommands' functions get the words already read; reading them again would remove a second level.
    expect(golden.split(unquote)).toHaveLength(2);
  });

  describe("function names and the file on fpath", () => {
    const nested = (name: string): CompletionSpec => ({
      name,
      options: [{ long: "--format", takesValue: true }],
      commands: [{ name: "a", options: [], commands: [{ name: "b", options: [] }] }],
    });

    it("defines only __clifn_<identifier(name)> functions, numbered by position for subcommands", () => {
      expect(definedFunctions(renderCompletion(nested("demo"), "zsh").script)).toEqual(["__clifn_demo", "__clifn_demo_1", "__clifn_demo_1_1"]);
      // identifier turns _ into _5f, so this program's functions never meet demo's subcommand functions.
      expect(definedFunctions(renderCompletion(nested("clifn_demo_1"), "zsh").script)).toEqual([
        "__clifn_clifn_5fdemo_5f1",
        "__clifn_clifn_5fdemo_5f1_1",
        "__clifn_clifn_5fdemo_5f1_1_1",
      ]);
      expect(definedFunctions(renderCompletion(nested("my-cli:x"), "zsh").script)[0]).toBe("__clifn_my_2dcli_3ax");
    });

    it.each([
      ["arguments", "__clifn_arguments"],
      ["describe", "__clifn_describe"],
      ["files", "__clifn_files"],
      ["values", "__clifn_values"],
      // On a case-insensitive file system (the macOS default) _Files and _FILES are the file _files.
      ["Files", "__clifn_Files"],
      ["FILES", "__clifn_FILES"],
      ["SUSEconfig", "__clifn_SUSEconfig"],
      ["suseconfig", "__clifn_suseconfig"],
      // The file keeps the name as it is; only the functions the script defines encode it.
      ["all_labels", "__clifn_all_5flabels"],
      ["alsa-utils", "__clifn_alsa_2dutils"],
    ])("neither defines nor shadows zsh's own completion function for a program named %s", (name, own) => {
      const zsh = renderCompletion(nested(name), "zsh").script;
      const file = `__clifn_${name}`;
      expect(definedFunctions(zsh)).toEqual([own, `${own}_1`, `${own}_1_1`]);
      expect(zsh.split("\n")[0]).toBe(`#compdef ${name}`);
      // Autoloaded from the file __clifn_<name> it runs itself; sourced, it registers itself for the program.
      expect(
        zsh.endsWith(`\nif [ "$funcstack[1]" = '${file}' ] && [ "\${zsh_eval_context[-1]}" != file ]; then\n  ${own} "$@"\nelse\n  compdef ${own} ${name}\nfi\n`),
      ).toBe(true);
      // The helpers it calls are zsh's own.
      expect(zsh).toContain("  _arguments -C -A '-*' : \\\n");
      expect(zsh).toContain("      _describe -t commands ");
      expect(zsh).toContain("        _files && ret=0\n");
      expect(completionInstructions(name, "zsh")).toEqual([
        `To load ${name} completions in zsh, save the script as ${file} (not _${name}, which would replace zsh's own _${name}) in a directory on your fpath:`,
        "  mkdir -p ~/.zfunc",
        `  ${name} completion zsh > ~/.zfunc/${file}`,
        "Then add these lines to ~/.zshrc, before any existing compinit call, and start a new shell:",
        "  fpath=(~/.zfunc $fpath)",
        "  autoload -Uz compinit && compinit",
      ]);
    });

    it("keeps the _<name> file for a program zsh has no helper of that name for", () => {
      // Sourced as `source _demo` from its directory, funcstack[1] is _demo too, so the evaluation context tells it
      // apart from autoloading.
      expect(
        golden.endsWith(
          `\nif [ "$funcstack[1]" = '_demo' ] && [ "\${zsh_eval_context[-1]}" != file ]; then\n  __clifn_demo "$@"\nelse\n  compdef __clifn_demo demo\nfi\n`,
        ),
      ).toBe(true);
      const git = renderCompletion(nested("git"), "zsh").script;
      expect(definedFunctions(git)).toEqual(["__clifn_git", "__clifn_git_1", "__clifn_git_1_1"]);
      expect(git).toContain(`if [ "$funcstack[1]" = '_git' ] && `);
      expect(completionInstructions("Demo", "zsh")[0]).toBe("To load Demo completions in zsh, save the script as _Demo in a directory on your fpath:");
      expect(completionInstructions("git", "zsh").slice(0, 3)).toEqual([
        "To load git completions in zsh, save the script as _git in a directory on your fpath:",
        "  mkdir -p ~/.zfunc",
        "  git completion zsh > ~/.zfunc/_git",
      ]);
    });
  });

  // The Ubuntu runner has no zsh; where a zsh binary is present, every script must parse. Completing in an
  // interactive zsh is checked by CLI-8.
  it.runIf(hasZsh)("writes scripts zsh parses (zsh -n)", () => {
    const dir = mkdtempSync(join(tmpdir(), "clifn-zsh-"));
    try {
      const specs: CompletionSpec[] = [
        GOLDEN_SPEC,
        { name: "files", options: [{ short: "-x-", description: "it's [x]: y\\", takesValue: true, choices: ["a:b"] }], commands: [] },
        {
          name: "tool",
          options: [],
          commands: [{ name: "run:all", aliases: ["r"], options: [{ long: "--q-", short: "-q-", takesValue: false }, { short: "-y-", takesValue: true }] }],
        },
      ];
      specs.forEach((spec, index) => {
        const path = join(dir, `script-${index}.zsh`);
        writeFileSync(path, renderCompletion(spec, "zsh").script);
        const result = spawnSync("zsh", ["-n", path], { encoding: "utf8" });
        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("completion adapters", () => {
  it("reads the golden commander 12 program, leaving hidden commands and flags out", () => {
    const spec = fromCommander(goldenProgram());
    expect(spec).toEqual(GOLDEN_SPEC);
    expect(renderCompletion(spec, "bash")).toEqual({ script: readFileSync(goldenPath("bash"), "utf8"), skipped: [] });
  });

  it("validates a hidden command's subtree and a hidden option, then leaves both out", () => {
    const child = { _hidden: false, name: () => "child", aliases: () => [], description: () => "", options: [commanderOption()], commands: [] };
    const program = programWithHidden({ options: [commanderOption({ long: "--secret", hidden: true })], commands: [child] }) as { options: unknown[] };
    program.options = [commanderOption({ long: "--quiet", hidden: true }), commanderOption({ long: "--shown" })];
    expect(fromCommander(program)).toEqual({ name: "x", commands: [], options: [{ long: "--shown", takesValue: false }] });
  });

  it("reads the same spec from a structural commander 15 program", () => {
    expect(fromCommander(commander15Program())).toEqual(GOLDEN_SPEC);
    expect(renderCompletion(fromCommander(commander15Program()), "bash").script).toBe(readFileSync(goldenPath("bash"), "utf8"));
  });

  it("reads commander flag spellings by their dashes: reversed, dual long and single-dash", () => {
    const program = new Command("tool");
    program.option("--verbose, -v", "Show debug output");
    program.addOption(new Option("--ws, --workspace <name>", "Workspace").choices(["app", "docs"]));
    program.addOption(new Option("--to, --target [name]", "Target").choices(["web"]));
    program.addOption(new Option("-port <p>", "Port").choices(["80", "443"]));
    program.option("-l, -load", "Load");
    // commander 12 keeps each spelling in the field its position gives it, not the one its dashes give it.
    expect(program.options.map(({ long, short }) => [long, short])).toEqual([
      ["-v", "--verbose"],
      ["--workspace", "--ws"],
      ["--target", "--to"],
      ["-port", undefined],
      ["-load", "-l"],
    ]);
    const workspace = { description: "Workspace", takesValue: true, choices: ["app", "docs"] };
    const target = { description: "Target", takesValue: true, choices: ["web"], valueOptional: true };
    const spellings = [
      { long: "--verbose", short: "-v", description: "Show debug output", takesValue: false },
      { long: "--workspace", ...workspace },
      { long: "--ws", ...workspace },
      { long: "--target", ...target },
      { long: "--to", ...target },
    ];
    expect(fromCommander(program).options).toEqual([
      ...spellings,
      { short: "-port", description: "Port", takesValue: true, choices: ["80", "443"] },
      { short: "-l", description: "Load", takesValue: false },
      { short: "-load", description: "Load", takesValue: false },
    ]);
    expect(renderCompletion(fromCommander(program), "bash").skipped).toEqual([]);

    // commander 13 to 15 keep `--verbose, -v` in its fields and store the dual long's first spelling as `short`.
    const program15 = new Commander15Command("tool");
    program15.option("--verbose, -v", "Show debug output");
    program15.addOption(new Commander15Option("--ws, --workspace <name>", "Workspace").choices(["app", "docs"]));
    program15.addOption(new Commander15Option("--to, --target [name]", "Target").choices(["web"]));
    expect(program15.options.map(({ long, short }) => [long, short])).toEqual([
      ["--verbose", "-v"],
      ["--workspace", "--ws"],
      ["--target", "--to"],
    ]);
    expect(fromCommander(program15).options).toEqual(spellings);
  });

  it("reads a commander command object that appears twice, or in a cycle, as one spec command", () => {
    const program = new Command("tool");
    const shared = new Command("shared").description("Shared");
    program.addCommand(shared);
    const loop = program.command("loop");
    loop.addCommand(shared);
    // A cycle commander itself cannot build: the command lists its own parent.
    loop.commands.push(loop);

    const spec = fromCommander(program);
    const [sharedSpec, loopSpec] = spec.commands;
    expect(sharedSpec).toEqual({ name: "shared", description: "Shared", options: [] });
    expect(loopSpec?.commands?.[0]).toBe(sharedSpec);
    expect(loopSpec?.commands?.[1]).toBe(loopSpec);
    expect(renderCompletion(spec, "bash").skipped).toContainEqual({
      kind: "command",
      name: "loop",
      path: ["loop", "loop", "loop"],
      reason: "too-deep",
    });

    let chain = new Command("tool");
    const deep = chain;
    for (let i = 0; i < 40; i += 1) {
      chain = chain.command(`c${i}`);
    }
    expectCode(() => fromCommander(deep), "CLIFN_COMPLETION_INVALID_SPEC");
  });

  it("reads a command object shared under ancestors that declare different spellings once for each", () => {
    const program = new Command("tool");
    const shared = new Command("shared");
    shared.addOption(new Option("--format <type>", "Format").choices(["html"]));
    const parsing = new Command("parsing").option("--format <type>", "Parsing format");
    // commander keeps one parent per command object; the adapter reads the lists as they are.
    program.commands.push(shared, parsing);
    parsing.commands.push(shared);

    const [sharedSpec, parsingSpec] = fromCommander(program).commands;
    expect(sharedSpec).toEqual({ name: "shared", options: [{ long: "--format", description: "Format", takesValue: true, choices: ["html"] }] });
    expect(parsingSpec?.commands).toEqual([{ name: "shared", options: [] }]);

    // A command listed under itself is read again below its own spellings, then reused.
    const loop = new Command("loop").option("--x");
    loop.commands.push(loop);
    const [outer] = fromCommander({ name: () => "tool", options: [], commands: [loop] }).commands;
    expect(outer?.options).toEqual([{ long: "--x", takesValue: false }]);
    expect(outer?.commands?.[0]?.options).toEqual([]);
    expect(outer?.commands?.[0]?.commands?.[0]).toBe(outer?.commands?.[0]);
  });

  it("keeps apart the ancestor spellings a shared command is read under when a spelling holds a newline", () => {
    const option = (long: string): unknown => ({ long, short: undefined, description: "", required: false, optional: false, hidden: false, argChoices: undefined });
    const command = (name: string, options: unknown[], commands: unknown[] = []): unknown => ({
      _hidden: false,
      name: () => name,
      aliases: () => [],
      description: () => "",
      options,
      commands,
    });
    const child = command("child", [option("--port")]);
    const split = command("split", [option("--port"), option("--quiet")], [child]);
    const joined = command("joined", [option("--port\n--quiet")], [child]);
    for (const commands of [[split, joined], [joined, split]]) {
      const spec = fromCommander({ name: () => "tool", options: [], commands });
      const childOptions = Object.fromEntries(spec.commands.map((entry) => [entry.name, entry.commands?.[0]?.options]));
      expect(childOptions).toEqual({ split: [], joined: [{ long: "--port", takesValue: false }] });
    }
  });

  const forged = (property: "call" | "apply" | "bind", value: unknown): (() => never) =>
    Object.assign(
      (): never => {
        throw new Error("the real method fails");
      },
      { [property]: () => value },
    );
  const commandWith = (method: "name" | "aliases" | "description", replacement: unknown): unknown => ({
    _hidden: false,
    name: () => "y",
    aliases: () => [],
    description: () => "",
    options: [],
    commands: [],
    [method]: replacement,
  });

  it.each(
    (["call", "apply", "bind"] as const).flatMap((property) => [
      [`name() with its own ${property}`, () => fromCommander({ name: forged(property, "fake-name"), options: [], commands: [] })],
      [`a command's name() with its own ${property}`, () => fromCommander({ name: () => "x", options: [], commands: [commandWith("name", forged(property, "fake"))] })],
      [`aliases() with its own ${property}`, () => fromCommander({ name: () => "x", options: [], commands: [commandWith("aliases", forged(property, []))] })],
      [`description() with its own ${property}`, () => fromCommander({ name: () => "x", options: [], commands: [commandWith("description", forged(property, ""))] })],
    ]),
  )("calls the parser's own method rather than %s, so a failing one throws CLIFN_COMPLETION_UNSUPPORTED_PARSER", (_label, run) => {
    expectCode(run, "CLIFN_COMPLETION_UNSUPPORTED_PARSER");
  });

  it("reads the commander parser canary", () => {
    expect(fromCommander(createCommanderCanary())).toEqual({
      name: "clifn-commander-canary",
      options: [
        { long: "--quiet", description: "Suppress non-error output", takesValue: false },
        { long: "--verbose", description: "Show debug output", takesValue: false },
        { long: "--json", description: "Emit newline-terminated JSON", takesValue: false },
        { long: "--no-color", description: "Disable colour", takesValue: false },
      ],
      commands: [
        { name: "greet", options: [{ long: "--name", description: "Name to greet", takesValue: true }] },
        {
          name: "status",
          options: [
            { long: "--name", description: "Name to report", takesValue: true },
            { long: "--fail", description: "Fail the status check", takesValue: false },
          ],
        },
      ],
    });
  });

  it("reads the cac parser canary", () => {
    expect(fromCac(createCacCanary())).toEqual({
      name: "clifn-cac-canary",
      options: [
        { long: "--quiet", description: "Suppress non-error output", takesValue: false },
        { long: "--verbose", description: "Show debug output", takesValue: false },
        { long: "--json", description: "Emit newline-terminated JSON", takesValue: false },
      ],
      commands: [
        { name: "greet", options: [{ long: "--name", description: "Name to greet", takesValue: true }] },
        {
          name: "status",
          options: [
            { long: "--name", description: "Name to report", takesValue: true },
            { long: "--fail", description: "Fail the status check", takesValue: false },
          ],
        },
      ],
    });
  });

  it("reads cac aliases, declared flag spellings, omitted descriptions, optional values, the default command and help and version flags", () => {
    const cli = cac("tool");
    cli.option("--verbose, -V", "Verbose");
    cli.option("--x");
    cli.option("-l, -load", "Load");
    cli.command("[...files]", "Lint files").alias("lint").alias("check").option("--fix", "Fix them").option("-V");
    cli.command("serve [dir]", "Serve it").alias("s").option("-p, --port <port>", "Port").option("--host [host]");
    cli.help();
    cli.version("1.0.0");

    const lint = [
      { long: "--fix", description: "Fix them", takesValue: false },
      { short: "-V", takesValue: false },
    ];
    expect(fromCac(cli)).toEqual({
      name: "tool",
      options: [
        { long: "--verbose", short: "-V", description: "Verbose", takesValue: false },
        { long: "--x", takesValue: false },
        { short: "-l", description: "Load", takesValue: false },
        { short: "-load", description: "Load", takesValue: false },
        { long: "--help", short: "-h", description: "Display this message", takesValue: false },
        { long: "--version", short: "-v", description: "Display version number", takesValue: false },
        { long: "--fix", description: "Fix them", takesValue: false, inherited: false },
      ],
      commands: [
        { name: "lint", description: "Lint files", options: lint },
        { name: "check", description: "Lint files", options: lint },
        {
          name: "serve",
          description: "Serve it",
          aliases: ["s"],
          options: [
            { long: "--port", short: "-p", description: "Port", takesValue: true },
            { long: "--host", takesValue: true, valueOptional: true },
          ],
        },
      ],
    });
  });

  it("reads a cac value as required when its rawName has a `<` anywhere, as cac does", () => {
    const cli = cac("tool");
    cli.option("--pair [first] <second>", "Pair");
    cli.option("--range [from] [to]", "Range");
    expect(fromCac(cli).options).toEqual([
      { long: "--pair", description: "Pair", takesValue: true },
      { long: "--range", description: "Range", takesValue: true, valueOptional: true },
    ]);
  });

  it.each(["--out\n<path>", "--out <\npath>", "-o, --out\r[path]", "--out, -o [path\nmore], --to"])(
    "cuts a cac rawName at its first bracket on that bracket's line, as cac does: %j",
    (rawName) => {
      const cli = cac("tool");
      cli.option(rawName, "Out");
      const names = cli.globalCommand.options[0]?.names ?? [];
      const spellings = fromCac(cli)
        .options.flatMap((option) => [option.long, option.short])
        .filter((flag): flag is string => flag !== undefined)
        .map((flag) => flag.replace(/^-{1,2}/, ""));
      expect(spellings.sort()).toEqual([...names].sort());
    },
  );

  it("reads a cac value declared on the line after its flag as cac does", () => {
    const cli = cac("tool");
    cli.option("--out\n<path>", "Out");
    expect(cli.parse(["node", "tool", "--out", "x"], { run: false }).options.out).toBe("x");
    expect(fromCac(cli).options).toEqual([{ long: "--out", description: "Out", takesValue: true }]);
  });

  const throwing = (): never => {
    throw new Error("boom");
  };

  it.each([
    ["an empty object", () => fromCommander({})],
    ["null", () => fromCommander(null)],
    ["a cac program", () => fromCommander(createCacCanary())],
    ["an option without required", () => fromCommander({ name: () => "x", options: [{ long: "--a", description: "" }], commands: [] })],
    [
      "a command without _hidden",
      () => fromCommander({ name: () => "x", options: [], commands: [{ name: () => "y", aliases: () => [], description: () => "", options: [], commands: [] }] }),
    ],
    ["a throwing getter", () => fromCommander({ name: () => "x", get options(): unknown[] { return throwing(); }, commands: [] })],
    ["a throwing method", () => fromCommander({ name: throwing, options: [], commands: [] })],
    ["a sparse option list", () => fromCommander({ name: () => "x", options: new Array(1), commands: [] })],
    ["a revoked proxy as the option list", () => fromCommander({ name: () => "x", options: revokedArray(), commands: [] })],
    ["an option list whose iterator skips an entry", () => fromCommander({ name: () => "x", options: skippingArray([commanderOption(), {}]), commands: [] })],
    ["an option whose getter throws a CompletionError", () => fromCommander({ name: () => "x", options: throwingEntry(invalidSpecError()), commands: [] })],
    ["an option whose getter throws a revoked proxy", () => fromCommander({ name: () => "x", options: throwingEntry(revokedArray()), commands: [] })],
    ["an option list whose length reads undefined", () => fromCommander({ name: () => "x", options: lengthless(), commands: [] })],
    ["a name method that throws a CompletionError", () => fromCommander({ name: () => { throw invalidSpecError(); }, options: [], commands: [] })],
    ["a hidden option with neither spelling", () => fromCommander({ name: () => "x", options: [commanderOption({ long: undefined, hidden: true })], commands: [] })],
    ["a hidden command whose commands getter throws", () => fromCommander(programWithHidden({ get commands(): unknown[] { return throwing(); } }))],
    ["a hidden command with a sparse command list", () => fromCommander(programWithHidden({ commands: new Array(1) }))],
    ["a hidden command with a malformed subcommand", () => fromCommander(programWithHidden({ commands: [{ name: () => "z" }] }))],
  ])("fromCommander rejects %s with CLIFN_COMPLETION_UNSUPPORTED_PARSER", (_label, run) => {
    expectCode(run, "CLIFN_COMPLETION_UNSUPPORTED_PARSER");
  });

  it.each([
    ["an empty object", () => fromCac({})],
    ["undefined", () => fromCac(undefined)],
    ["a commander program", () => fromCac(new Command("x"))],
    ["an option without rawName", () => fromCac({ name: "x", commands: [], globalCommand: { options: [{ description: "" }] } })],
    ["a command without aliasNames", () => fromCac({ name: "x", globalCommand: { options: [] }, commands: [{ name: "y", description: "", options: [] }] })],
    ["an option description that is not a string", () => fromCac({ name: "x", commands: [], globalCommand: { options: [{ rawName: "--a", description: 1 }] } })],
    ["a throwing getter", () => fromCac({ get name(): string { return throwing(); }, commands: [], globalCommand: { options: [] } })],
    ["a sparse option list", () => fromCac({ name: "x", commands: [], globalCommand: { options: new Array(1) } })],
    [
      "an option list whose iterator skips an entry",
      () => fromCac({ name: "x", commands: [], globalCommand: { options: skippingArray([{ rawName: "--a", description: "" }, {}]) } }),
    ],
    ["an option whose getter throws a CompletionError", () => fromCac({ name: "x", commands: [], globalCommand: { options: throwingEntry(invalidSpecError()) } })],
    ["an option whose getter throws a revoked proxy", () => fromCac({ name: "x", commands: [], globalCommand: { options: throwingEntry(revokedArray()) } })],
    ["an option list whose length reads undefined", () => fromCac({ name: "x", commands: [], globalCommand: { options: lengthless() } })],
  ])("fromCac rejects %s with CLIFN_COMPLETION_UNSUPPORTED_PARSER", (_label, run) => {
    expectCode(run, "CLIFN_COMPLETION_UNSUPPORTED_PARSER");
  });
});

/** A commander option shape with every field the adapter reads; `overrides` replaces some of them. */
function commanderOption(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { long: "--a", short: undefined, description: "", required: false, optional: false, hidden: false, argChoices: undefined, ...overrides };
}

/** A commander program shape with one well-formed hidden command, whose own fields `command` adds to or replaces. */
function programWithHidden(command: object): unknown {
  const hidden = { _hidden: true, name: () => "secret", aliases: () => [], description: () => "", options: [] };
  return { name: () => "x", options: [], commands: [Object.defineProperties(hidden, Object.getOwnPropertyDescriptors(command))] };
}

/** A dense array whose `Symbol.iterator` yields only its first entry, so a reader that iterates it misses the rest. */
function skippingArray(items: unknown[]): unknown[] {
  const array = [...items];
  Object.defineProperty(array, Symbol.iterator, {
    value: function* first(this: unknown[]) {
      yield this[0];
    },
  });
  return array;
}

/** A one-entry array whose entry is a getter that throws `thrown`, which the adapters must neither rethrow nor inspect. */
function throwingEntry(thrown: unknown): unknown[] {
  return Object.defineProperty([undefined], 0, {
    get(): never {
      throw thrown;
    },
  });
}

/** An error of the adapters' own class but a different code, as parser code could throw. */
function invalidSpecError(): CompletionError {
  return new CompletionError("CLIFN_COMPLETION_INVALID_SPEC", "thrown by the parser");
}

/** A proxy over a one-hole array whose `length` reads `undefined`, so a loop up to it would read nothing. */
function lengthless(): unknown[] {
  return new Proxy<unknown[]>(new Array(1), { get: (target, key) => (key === "length" ? undefined : Reflect.get(target, key)) });
}

/** An array proxy whose revocation makes `Array.isArray` throw. */
function revokedArray(): unknown[] {
  const { proxy, revoke } = Proxy.revocable<unknown[]>([], {});
  revoke();
  return proxy;
}

describe("completion names and descriptions", () => {
  it("leaves names outside the grammar, duplicates and commands below the third level out and reports them", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [
        { long: "--ok", takesValue: true, choices: ["a", "b c", "-x", "a"] },
        { long: "--bad flag", short: "-x", takesValue: false },
        { long: "ok2", takesValue: false },
        { takesValue: false },
        { long: "--ok", takesValue: false },
      ],
      commands: [
        {
          name: "good",
          aliases: ["g", "g", "bad alias", "good"],
          options: [],
          commands: [{ name: "l2", options: [], commands: [{ name: "l3", options: [], commands: [{ name: "l4", options: [] }] }] }],
        },
        { name: "bad name", options: [] },
        { name: "-dash", options: [] },
        { name: "good", options: [] },
        { name: "g", options: [] },
        { name: "über", options: [] },
      ],
    };

    for (const shell of SHELLS) {
      const { script, skipped } = renderCompletion(spec, shell);
      expect(skipped).toEqual([
        { kind: "choice", name: "b c", path: [], reason: "invalid-name" },
        { kind: "choice", name: "-x", path: [], reason: "invalid-name" },
        { kind: "option", name: "--bad flag", path: [], reason: "invalid-name" },
        { kind: "option", name: "ok2", path: [], reason: "invalid-name" },
        { kind: "option", name: "", path: [], reason: "invalid-name" },
        { kind: "option", name: "--ok", path: [], reason: "duplicate" },
        { kind: "alias", name: "g", path: ["good"], reason: "duplicate" },
        { kind: "alias", name: "bad alias", path: ["good"], reason: "invalid-name" },
        { kind: "alias", name: "good", path: ["good"], reason: "duplicate" },
        { kind: "command", name: "l4", path: ["good", "l2", "l3"], reason: "too-deep" },
        { kind: "command", name: "bad name", path: [], reason: "invalid-name" },
        { kind: "command", name: "-dash", path: [], reason: "invalid-name" },
        { kind: "command", name: "good", path: [], reason: "duplicate" },
        { kind: "command", name: "g", path: [], reason: "duplicate" },
        { kind: "command", name: "über", path: [], reason: "invalid-name" },
      ]);
      expect(script).toContain("l3");
      expect(script).not.toMatch(/l4|bad name|bad alias|bad flag|b c|ok2|über|-dash/);
    }
  });

  it("completes a command whose own name is outside the grammar under its first usable alias", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [],
      commands: [
        { name: "keep", options: [] },
        { name: "bad!", aliases: ["no way", "keep", "good", "good", "gd"], options: [{ long: "--force", takesValue: false }] },
        { name: "über", aliases: ["uber"], options: [], commands: [{ name: "inner", options: [{ long: "--deep", takesValue: false }] }] },
        { name: "nö", aliases: ["nein!"], options: [], commands: [{ name: "lost", options: [] }] },
      ],
    };
    const { script, skipped } = renderCompletion(spec, "bash");
    expect(skipped).toEqual([
      { kind: "command", name: "bad!", path: [], reason: "invalid-name" },
      { kind: "alias", name: "no way", path: ["good"], reason: "invalid-name" },
      { kind: "alias", name: "keep", path: ["good"], reason: "duplicate" },
      { kind: "alias", name: "good", path: ["good"], reason: "duplicate" },
      { kind: "command", name: "über", path: [], reason: "invalid-name" },
      { kind: "command", name: "nö", path: [], reason: "invalid-name" },
      { kind: "alias", name: "nein!", path: ["nö"], reason: "invalid-name" },
      { kind: "command", name: "lost", path: ["nö"], reason: "invalid-name" },
    ]);
    expect(script).toContain("'') words='keep good gd uber' ;;");
    expect(script).toContain("'|good'|'|gd') path='good' ;;");
    expect(script).toContain("'|uber') path='uber' ;;");
    expect(script).toContain("'uber|inner') path='uber/inner' ;;");
    expect(script).not.toMatch(/bad!|über|nö|nein|no way|lost/);
  });

  it("reports each alias of a command left out as a duplicate or below the third level", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [],
      commands: [
        { name: "build", options: [] },
        { name: "build", aliases: ["b", "b!"], options: [{ long: "--fast", takesValue: false }] },
        {
          name: "l1",
          options: [],
          commands: [{ name: "l2", options: [], commands: [{ name: "l3", options: [], commands: [{ name: "l4", aliases: ["four", "4!"], options: [] }, { name: "ü4", aliases: ["u4"], options: [] }] }] }],
        },
      ],
    };
    const { script, skipped } = renderCompletion(spec, "bash");
    expect(skipped).toEqual([
      { kind: "command", name: "build", path: [], reason: "duplicate" },
      { kind: "alias", name: "b", path: ["build"], reason: "duplicate" },
      { kind: "alias", name: "b!", path: ["build"], reason: "invalid-name" },
      { kind: "option", name: "--fast", path: ["build"], reason: "duplicate" },
      { kind: "command", name: "l4", path: ["l1", "l2", "l3"], reason: "too-deep" },
      { kind: "alias", name: "four", path: ["l1", "l2", "l3", "l4"], reason: "too-deep" },
      { kind: "alias", name: "4!", path: ["l1", "l2", "l3", "l4"], reason: "invalid-name" },
      { kind: "command", name: "ü4", path: ["l1", "l2", "l3"], reason: "invalid-name" },
      { kind: "alias", name: "u4", path: ["l1", "l2", "l3", "ü4"], reason: "too-deep" },
    ]);
    expect(script).not.toMatch(/'b'|--fast|l4|four|u4/);
  });

  it("reports every grammar-valid name inside a command left out, without emitting any of them", () => {
    const subtree = (): CompletionCommand[] => [
      {
        name: "child",
        aliases: ["c", "c?"],
        options: [{ long: "--deep", short: "-d", takesValue: true, choices: ["x"] }],
        commands: [{ name: "grand", aliases: ["g"], options: [{ long: "--bad flag", takesValue: false }] }],
      },
    ];
    const flags = (): CompletionOption[] => [{ long: "--force", short: "-f", takesValue: false }, { long: "--force", takesValue: false }];
    const inside = (path: string[], reason: CompletionSkipReason): CompletionSkip[] => [
      { kind: "option", name: "--force", path, reason: "duplicate" },
      { kind: "option", name: "--force", path, reason },
      { kind: "option", name: "-f", path, reason },
      { kind: "command", name: "child", path, reason },
      { kind: "alias", name: "c", path: [...path, "child"], reason },
      { kind: "alias", name: "c?", path: [...path, "child"], reason: "invalid-name" },
      { kind: "option", name: "--deep", path: [...path, "child"], reason },
      { kind: "option", name: "-d", path: [...path, "child"], reason },
      { kind: "command", name: "grand", path: [...path, "child"], reason },
      { kind: "alias", name: "g", path: [...path, "child", "grand"], reason },
      { kind: "option", name: "--bad flag", path: [...path, "child", "grand"], reason: "invalid-name" },
    ];
    const cases: { commands: CompletionCommand[]; expected: CompletionSkip[] }[] = [
      {
        // No usable alias: the command's own name is outside the grammar and so is its only alias.
        commands: [{ name: "bad!", aliases: ["bad?"], options: flags(), commands: subtree() }],
        expected: [
          { kind: "command", name: "bad!", path: [], reason: "invalid-name" },
          { kind: "alias", name: "bad?", path: ["bad!"], reason: "invalid-name" },
          ...inside(["bad!"], "invalid-name"),
        ],
      },
      {
        commands: [{ name: "dup", options: [] }, { name: "dup", aliases: ["d2"], options: flags(), commands: subtree() }],
        expected: [
          { kind: "command", name: "dup", path: [], reason: "duplicate" },
          { kind: "alias", name: "d2", path: ["dup"], reason: "duplicate" },
          ...inside(["dup"], "duplicate"),
        ],
      },
      {
        commands: [{ name: "l1", options: [], commands: [{ name: "l2", options: [], commands: [{ name: "l3", options: [], commands: [{ name: "l4", options: flags(), commands: subtree() }] }] }] }],
        expected: [
          { kind: "command", name: "l4", path: ["l1", "l2", "l3"], reason: "too-deep" },
          ...inside(["l1", "l2", "l3", "l4"], "too-deep"),
        ],
      },
    ];
    for (const { commands, expected } of cases) {
      const { script, skipped } = renderCompletion({ name: "tool", options: [], commands }, "bash");
      expect(skipped).toEqual(expected);
      expect(script).not.toMatch(/--force|-f\b|child|'c'|--deep|grand|bad|d2|l4/);
    }
  });

  it("reports a cyclic subtree inside a command left out once and stops", () => {
    const loop: { name: string; aliases: string[]; options: CompletionOption[]; commands: unknown[] } = {
      name: "loop",
      aliases: ["lp!"],
      options: [{ long: "--again", takesValue: false }],
      commands: [],
    };
    const inner = { name: "inner", options: [], commands: [loop] };
    loop.commands.push(inner);
    const { skipped } = renderCompletion({ name: "tool", options: [], commands: [{ name: "bad!", options: [], commands: [loop] }] } as CompletionSpec, "bash");
    expect(skipped).toEqual([
      { kind: "command", name: "bad!", path: [], reason: "invalid-name" },
      { kind: "command", name: "loop", path: ["bad!"], reason: "invalid-name" },
      { kind: "alias", name: "lp!", path: ["bad!", "loop"], reason: "invalid-name" },
      { kind: "option", name: "--again", path: ["bad!", "loop"], reason: "invalid-name" },
      { kind: "command", name: "inner", path: ["bad!", "loop"], reason: "invalid-name" },
    ]);
  });

  it("reports a deep chain inside a command left out and rejects one nested more than 32 commands deep", () => {
    const chain = (length: number): CompletionCommand => {
      let node: CompletionCommand = { name: `n${length - 1}`, options: [] };
      for (let index = length - 2; index >= 0; index -= 1) {
        node = { name: `n${index}`, options: [], commands: [node] };
      }
      return node;
    };
    const parents = (length: number): CompletionCommand[][] => [
      [{ name: "bad!", options: [], commands: [chain(length)] }],
      [{ name: "dup", options: [] }, { name: "dup", options: [], commands: [chain(length)] }],
    ];
    // `bad!` and `dup` are the first level, so a chain of 31 reaches the 32nd.
    for (const commands of parents(31)) {
      const { script, skipped } = renderCompletion({ name: "tool", options: [], commands }, "bash");
      expect(script).toContain("-F _clifn_tool tool");
      expect(skipped).toHaveLength(32);
      expect(skipped.at(-1)?.path).toHaveLength(31);
    }
    for (const length of [32, 3001]) {
      for (const commands of parents(length)) {
        expect(() => renderCompletion({ name: "tool", options: [], commands }, "bash")).toThrow(
          expect.objectContaining({ code: "CLIFN_COMPLETION_INVALID_SPEC", message: expect.stringContaining("at most 32 commands deep") }),
        );
      }
    }
  });

  it("reports a command object reused inside commands left out at each place it appears", () => {
    const shared: CompletionCommand = {
      name: "shared",
      aliases: ["alt"],
      options: [{ long: "--deep", short: "-d", takesValue: false }],
      commands: [{ name: "inner", options: [] }],
    };
    const at = (path: string[], reason: CompletionSkipReason): CompletionSkip[] => [
      { kind: "command", name: "shared", path, reason },
      { kind: "alias", name: "alt", path: [...path, "shared"], reason },
      { kind: "option", name: "--deep", path: [...path, "shared"], reason },
      { kind: "option", name: "-d", path: [...path, "shared"], reason },
      { kind: "command", name: "inner", path: [...path, "shared"], reason },
    ];
    const { skipped } = renderCompletion(
      {
        name: "tool",
        options: [],
        commands: [
          { name: "bad!", options: [], commands: [shared] },
          { name: "odd?", options: [], commands: [shared] },
          { name: "l1", options: [], commands: [{ name: "l2", options: [], commands: [{ name: "l3", options: [], commands: [shared] }] }] },
        ],
      },
      "bash",
    );
    expect(skipped).toEqual([
      { kind: "command", name: "bad!", path: [], reason: "invalid-name" },
      ...at(["bad!"], "invalid-name"),
      { kind: "command", name: "odd?", path: [], reason: "invalid-name" },
      ...at(["odd?"], "invalid-name"),
      ...at(["l1", "l2", "l3"], "too-deep"),
    ]);
  });

  it("cuts a cycle inside a command left out where it repeats and rejects a spec that would list too many names", () => {
    const graph = (size: number): { name: string; options: never[]; commands: unknown[] }[] => {
      const nodes = Array.from({ length: size }, (_, index) => ({ name: `n${index}`, options: [] as never[], commands: [] as unknown[] }));
      for (const node of nodes) node.commands.push(...nodes);
      return nodes;
    };
    const spec = (size: number) => ({ name: "tool", options: [], commands: [{ name: "bad!", options: [], commands: graph(size) }] }) as CompletionSpec;
    // Every node lists all three, so each path stops at the first node it would repeat: 3 + 3·2 + 3·2·1 commands.
    const { skipped } = renderCompletion(spec(3), "bash");
    expect(skipped).toHaveLength(1 + 15);
    expect(skipped).toContainEqual({ kind: "command", name: "n0", path: ["bad!", "n2", "n1"], reason: "invalid-name" });
    expect(skipped.some((entry) => new Set(entry.path).size !== entry.path.length)).toBe(false);
    // Ten nodes would give about ten million paths, so the walk stops at the bound instead.
    expect(() => renderCompletion(spec(10), "bash")).toThrow(
      expect.objectContaining({ code: "CLIFN_COMPLETION_INVALID_SPEC", message: expect.stringContaining("at most 100000 entries") }),
    );
  });

  it("cuts a command left out where it leads back to a kept command above it", () => {
    type Node = { name: string; options: CompletionOption[]; commands: Node[] };
    // c1, c2 and c3 are kept, c4 is too deep and c5 to c32 are reported inside it.
    const chain = (): Node[] => {
      const nodes: Node[] = Array.from({ length: 32 }, (_, index) => ({ name: `c${index + 1}`, options: [], commands: [] }));
      nodes.forEach((node, index) => node.commands.push(...nodes.slice(index + 1, index + 2)));
      return nodes;
    };
    const plain = chain();
    const looped = chain();
    looped[31]!.commands.push(looped[0]!);
    const render = (nodes: Node[]) => renderCompletion({ name: "tool", options: [], commands: [nodes[0]!] } as CompletionSpec, "bash");
    const expected = render(plain);
    expect(expected.skipped).toHaveLength(29);
    expect(render(looped)).toEqual(expected);
  });

  it("cuts a command with no usable name where it leads back to the kept command it sits under", () => {
    type Node = { name: string; options: CompletionOption[]; commands: Node[] };
    const kept: Node = { name: "kept", options: [{ long: "--x", takesValue: false } as CompletionOption], commands: [] };
    kept.commands.push({ name: "bad!", options: [], commands: [kept] });
    expect(renderCompletion({ name: "tool", options: [], commands: [kept] } as CompletionSpec, "bash").skipped).toEqual([
      { kind: "command", name: "bad!", path: ["kept"], reason: "invalid-name" },
    ]);
  });

  it("does not list a kept command again inside a too-deep command of a two-command cycle", () => {
    type Node = { name: string; options: CompletionOption[]; commands: Node[] };
    // a and b list each other: a, b and a are kept, b is too deep there and a is not listed again inside it.
    const a: Node = { name: "a", options: [{ long: "--x", takesValue: false } as CompletionOption], commands: [] };
    const b: Node = { name: "b", options: [], commands: [a] };
    a.commands.push(b);
    expect(renderCompletion({ name: "tool", options: [], commands: [a] } as CompletionSpec, "bash").skipped).toEqual([
      { kind: "command", name: "b", path: ["a", "b", "a"], reason: "too-deep" },
    ]);
  });

  it("stops at the third level of a cyclic hand-written spec", () => {
    const loop: { name: string; options: never[]; commands: unknown[] } = { name: "loop", options: [], commands: [] };
    loop.commands.push(loop);
    const { skipped } = renderCompletion({ name: "tool", options: [], commands: [loop] } as CompletionSpec, "bash");
    expect(skipped).toEqual([{ kind: "command", name: "loop", path: ["loop", "loop", "loop"], reason: "too-deep" }]);
  });

  it("shows the first line of a description in fish, at most 80 characters, without control characters", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--a", description: `${"x".repeat(79)}yz\nsecond`, takesValue: false }],
      commands: [
        { name: "run", description: "first\r\nsecond", options: [] },
        { name: "ansi", description: "\u001b[31mred\u0007", options: [] },
        { name: "wide", description: `${"é".repeat(81)}`, options: [] },
      ],
    };
    const fish = renderCompletion(spec, "fish").script;
    expect(fish).toContain(`-l 'a' -d '${"x".repeat(79)}y'\n`);
    expect(fish).toContain(`-a 'run' -d 'first'\n`);
    expect(fish).toContain(`-a 'ansi' -d '[31mred'\n`);
    expect(fish).toContain(`-a 'wide' -d '${"é".repeat(80)}'\n`);
    expect(fish).not.toMatch(/second|\u001b|\u0007|\r/);
  });

  it("escapes \\ and ' in fish single quotes", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--a", description: "it's a [b]: c\\d $HOME (x)", takesValue: true, choices: ["x:y"] }],
      commands: [{ name: "run:all", description: "it's: [x]\\", options: [] }],
    };
    const fish = renderCompletion(spec, "fish").script;
    expect(fish).toContain(`-l 'a' -x -a 'x:y' -d 'it\\'s a [b]: c\\\\d $HOME (x)'\n`);
    expect(fish).toContain(`-a 'run:all' -d 'it\\'s: [x]\\\\'\n`);
  });

  it("names every fish function __clifn_<identifier(name)>_", () => {
    const fish = renderCompletion({ ...GOLDEN_SPEC, name: "my-cli:x" } as CompletionSpec, "fish").script;
    const defined = [...fish.matchAll(/^\s*function\s+(\S+)/gm)].map((match) => match[1]);
    expect(defined).toEqual(["definer", "group", "path", "at", "owns", "value", "ended"].map((part) => `__clifn_my_2dcli_3ax_${part}`));
    expect(fish.match(/__clifn_\w+/g)?.every((name) => name.startsWith("__clifn_my_2dcli_3ax_"))).toBe(true);
    expect(fish).toContain("complete -c my-cli:x ");
  });

  it("validates descriptions but writes none into the bash script", () => {
    const spec: CompletionSpec = {
      name: "tool",
      options: [{ long: "--a", description: "it's a [b]: c\\d\nsecond", takesValue: true, choices: ["x:y"] }],
      commands: [{ name: "run:all", description: "it's: [x]\u001b[31m", options: [] }],
    };
    const { script, skipped } = renderCompletion(spec, "bash");
    expect(skipped).toEqual([]);
    expect(script).not.toMatch(/it'|second|\u001b/);
    expectCode(
      () => renderCompletion({ name: "x", options: [], commands: [{ name: "a", description: 1, options: [] }] } as never, "bash"),
      "CLIFN_COMPLETION_INVALID_SPEC",
    );
  });

  it("rejects a malformed spec, a program name outside the grammar and an unknown shell", () => {
    expectCode(() => renderCompletion({ name: "bad name", options: [], commands: [] }, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion({ name: "", options: [], commands: [] }, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion({ name: "x", options: [], commands: "nope" } as never, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion({ name: "x", options: [{ long: "--a" }], commands: [] } as never, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion(null as never, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion({ name: "x", options: [], commands: [{ name: "a", aliases: new Array(1), options: [] }] }, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion({ name: "x", options: new Array(1), commands: [] }, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion({ name: "x", options: [{ long: "--a", takesValue: true, valueOptional: "yes" }], commands: [] } as never, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion({ name: "x", options: [{ long: "--a", takesValue: false, inherited: 0 }], commands: [] } as never, "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
    expectCode(() => renderCompletion(GOLDEN_SPEC, "powershell" as CompletionShell), "CLIFN_COMPLETION_UNSUPPORTED_SHELL");
  });
});

describe("completion instructions and the completion command", () => {
  it("tells the user where bash looks for the script", () => {
    expect(completionInstructions("demo", "bash")).toEqual([
      "To load demo completions in every new bash shell (with bash-completion 2), save the script:",
      "  mkdir -p ~/.local/share/bash-completion/completions",
      "  demo completion bash > ~/.local/share/bash-completion/completions/demo",
      "Or source it from ~/.bashrc:",
      '  eval "$(demo completion bash)"',
    ]);
    expect(completionInstructions("demo", "bash", { command: "demo shell-completion bash" })[2]).toBe(
      "  demo shell-completion bash > ~/.local/share/bash-completion/completions/demo",
    );
    expectCode(() => completionInstructions("demo", "tcsh" as CompletionShell), "CLIFN_COMPLETION_UNSUPPORTED_SHELL");
    expectCode(() => completionInstructions("de mo", "bash"), "CLIFN_COMPLETION_INVALID_SPEC");
  });

  it("tells the user where zsh looks for the script", () => {
    expect(completionInstructions("demo", "zsh", { command: "demo shell-completion zsh" })).toEqual([
      "To load demo completions in zsh, save the script as _demo in a directory on your fpath:",
      "  mkdir -p ~/.zfunc",
      "  demo shell-completion zsh > ~/.zfunc/_demo",
      "Then add these lines to ~/.zshrc, before any existing compinit call, and start a new shell:",
      "  fpath=(~/.zfunc $fpath)",
      "  autoload -Uz compinit && compinit",
    ]);
    expect(completionInstructions("demo", "zsh")[2]).toBe("  demo completion zsh > ~/.zfunc/_demo");
    expectCode(() => completionInstructions("de mo", "zsh"), "CLIFN_COMPLETION_INVALID_SPEC");
  });

  it("tells the user where fish looks for the script", () => {
    expect(completionInstructions("demo", "fish", { command: "demo shell-completion fish" })).toEqual([
      "To load demo completions in fish, save the script:",
      "  mkdir -p ~/.config/fish/completions",
      "  demo shell-completion fish > ~/.config/fish/completions/demo.fish",
    ]);
    expect(completionInstructions("demo", "fish")[2]).toBe("  demo completion fish > ~/.config/fish/completions/demo.fish");
    expectCode(() => completionInstructions("de mo", "fish"), "CLIFN_COMPLETION_INVALID_SPEC");
  });

  it("adds a completion <shell> command to a program in a few lines", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command("demo").exitOverride();
    program
      .command("completion")
      .argument("<shell>")
      .action((shell: CompletionShell) => {
        stdout.push(renderCompletion(GOLDEN_SPEC, shell).script);
        stderr.push(...completionInstructions(GOLDEN_SPEC.name, shell).map((line) => `${line}\n`));
      });

    await program.parseAsync(["completion", "bash"], { from: "user" });

    expect(stdout.join("")).toBe(readFileSync(goldenPath("bash"), "utf8"));
    expect(stderr[0]).toBe("To load demo completions in every new bash shell (with bash-completion 2), save the script:\n");

    stdout.length = 0;
    stderr.length = 0;
    await program.parseAsync(["completion", "fish"], { from: "user" });
    expect(stdout.join("")).toBe(readFileSync(goldenPath("fish"), "utf8"));
    expect(stderr[0]).toBe("To load demo completions in fish, save the script:\n");

    stdout.length = 0;
    stderr.length = 0;
    await program.parseAsync(["completion", "zsh"], { from: "user" });
    expect(stdout.join("")).toBe(readFileSync(goldenPath("zsh"), "utf8"));
    expect(stderr[0]).toBe("To load demo completions in zsh, save the script as _demo in a directory on your fpath:\n");
  });

  it("is exported from the package root", () => {
    expect(core.renderCompletion).toBe(renderCompletion);
    expect(core.completionInstructions).toBe(completionInstructions);
    expect(core.CompletionError).toBe(CompletionError);
    expect(core.fromCommander).toBe(fromCommander);
    expect(core.fromCac).toBe(fromCac);
  });
});
