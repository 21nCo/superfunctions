import { existsSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDER_VERSION, DEFAULT_DESCRIPTION, main, USAGE, type CreateOptions } from "../src/create.js";
import { readTemplate } from "../src/template.js";

const corePin = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).dependencies[
  "@clifn/core"
] as string;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "clifn-create-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const tty = { isTTY: true };
/** A terminal where prompts are allowed: TTY streams and no CI. */
const interactive = { env: {}, streams: { stdin: tty, stdout: tty, stderr: tty } } satisfies CreateOptions;
/** No terminal, as in CI or a pipe. */
const piped = { env: {}, streams: { stdin: {}, stdout: {}, stderr: {} } } satisfies CreateOptions;

async function run(argv: string[], options: CreateOptions = piped) {
  let stdout = "";
  let stderr = "";
  const asked: string[] = [];
  const code = await main(argv, {
    cwd: root,
    ...options,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    ...(options.ask
      ? {
          ask: async (label: string) => {
            asked.push(label);
            return await options.ask!(label);
          },
        }
      : {}),
  });
  return { code, stdout, stderr, asked };
}

function parseDocument(stdout: string) {
  const lines = stdout.trimEnd().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]) as { ok: boolean; data?: any; error?: { code: string; message: string } };
}

async function filesUnder(directory: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    files.push(...(entry.isDirectory() ? await filesUnder(directory, relative) : [relative]));
  }
  return files.sort();
}

const templatePaths = (await readTemplate()).map((file) => file.path);

describe("create-clifn", () => {
  it("writes the whole template from flags alone with --yes", async () => {
    const result = await run(["tool", "--yes", "--name", "@acme/tool", "--description", "Deploys things"], interactive);

    expect(result.code).toBe(0);
    expect(result.asked).toEqual([]);
    const directory = path.join(root, "tool");
    expect(await filesUnder(directory)).toEqual(templatePaths);
    expect(templatePaths).toContain(".gitignore");
    expect(templatePaths).not.toContain("_gitignore");

    const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
    expect(manifest).toMatchObject({
      name: "@acme/tool",
      description: "Deploys things",
      bin: { tool: "dist/cli.js" },
      dependencies: { "@clifn/core": `^${corePin}`, commander: COMMANDER_VERSION },
    });
    expect(await readFile(path.join(directory, "src/cli.ts"), "utf8")).toContain('const BIN = "tool";');
    for (const file of templatePaths) {
      expect(await readFile(path.join(directory, file), "utf8"), file).not.toMatch(/\{\{\w+\}\}/);
    }
    expect(result.stdout).toContain("cd tool");
    expect(result.stdout).toContain("npm install");
  });

  it("names the project after the directory and uses the default description without a terminal", async () => {
    const result = await run(["my-cli"]);

    expect(result.code).toBe(0);
    const manifest = JSON.parse(await readFile(path.join(root, "my-cli", "package.json"), "utf8"));
    expect(manifest.name).toBe("my-cli");
    expect(manifest.description).toBe(DEFAULT_DESCRIPTION);
  });

  it("keeps a Windows device name as the package name and gives the command and directory a suffix", async () => {
    const result = await run(["--name", "@acme/con", "--json"]);

    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout).data).toMatchObject({ name: "@acme/con", bin: "con-cli" });
    const manifest = JSON.parse(await readFile(path.join(root, "con-cli", "package.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "@acme/con", bin: { "con-cli": "dist/cli.js" } });
    expect(await readFile(path.join(root, "con-cli", "src/cli.ts"), "utf8")).toContain('const BIN = "con-cli";');
  });

  it("writes into a directory named after the command when only --name is given", async () => {
    const result = await run(["--name", "@acme/deploy"]);

    expect(result.code).toBe(0);
    expect(existsSync(path.join(root, "deploy", "package.json"))).toBe(true);
  });

  it("keeps a dotted package name verbatim and derives the command from it", async () => {
    const result = await run(["--name", "@acme/my.tool", "--json"]);

    expect(result.code).toBe(0);
    const { data } = parseDocument(result.stdout);
    expect(data).toMatchObject({ name: "@acme/my.tool", bin: "my-tool", directory: path.join(root, "my-tool") });
    expect(data.nextSteps).toContain("npm link   # puts the my-tool command on your PATH");
    const manifest = JSON.parse(await readFile(path.join(root, "my-tool", "package.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "@acme/my.tool", bin: { "my-tool": "dist/cli.js" } });
    expect(await readFile(path.join(root, "my-tool", "src/cli.ts"), "utf8")).toContain('const BIN = "my-tool";');
  });

  it("asks for the name and description in an interactive terminal", async () => {
    const answers = new Map([
      ["Package name (my-dir)", "@acme/greeter"],
      [`Description (${DEFAULT_DESCRIPTION})`, "Greets people"],
    ]);
    const result = await run(["my-dir"], {
      ...interactive,
      ask: async (label) => answers.get(label.replace(/: $/, "")) ?? "",
    });

    expect(result.code).toBe(0);
    expect(result.asked).toEqual(["Package name (my-dir): ", `Description (${DEFAULT_DESCRIPTION}): `]);
    const manifest = JSON.parse(await readFile(path.join(root, "my-dir", "package.json"), "utf8"));
    expect(manifest).toMatchObject({
      name: "@acme/greeter",
      description: "Greets people",
      bin: { greeter: "dist/cli.js" },
    });
  });

  it("takes the defaults for empty answers and asks only for what no flag gave", async () => {
    const result = await run(["--description", "From a flag"], { ...interactive, ask: async () => "" });

    expect(result.code).toBe(0);
    expect(result.asked).toEqual(["Package name (my-cli): "]);
    const manifest = JSON.parse(await readFile(path.join(root, "my-cli", "package.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "my-cli", description: "From a flag" });
  });

  it("never prompts in CI even on a terminal", async () => {
    const result = await run([], { ...interactive, env: { CI: "true" }, ask: async () => "asked" });

    expect(result.code).toBe(1);
    expect(result.asked).toEqual([]);
    expect(result.stderr).toContain("Give the project directory");
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses a non-empty directory and leaves it as it was", async () => {
    const directory = path.join(root, "busy");
    await mkdir(directory);
    await writeFile(path.join(directory, "notes.txt"), "keep me");

    const result = await run(["busy", "--json"]);

    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({ ok: false, error: { code: "CLIFN_CREATE_TARGET_NOT_EMPTY" } });
    expect(await filesUnder(directory)).toEqual(["notes.txt"]);
  });

  it("with --force writes the template's files, replacing same-named ones, and leaves every other file untouched", async () => {
    const directory = path.join(root, "busy");
    await mkdir(path.join(directory, "src"), { recursive: true });
    await writeFile(path.join(directory, "notes.txt"), "keep me");
    await writeFile(path.join(directory, "src", "extra.ts"), "export const extra = 1;\n");
    await writeFile(path.join(directory, "README.md"), "old readme");

    const result = await run(["busy", "--force", "--json"]);

    expect(result.code).toBe(0);
    expect(await readFile(path.join(directory, "notes.txt"), "utf8")).toBe("keep me");
    expect(await readFile(path.join(directory, "src", "extra.ts"), "utf8")).toBe("export const extra = 1;\n");
    expect(await readFile(path.join(directory, "README.md"), "utf8")).toContain("# busy");
    expect(await filesUnder(directory)).toEqual([...templatePaths, "notes.txt", "src/extra.ts"].sort());
    expect(parseDocument(result.stdout).data.files).toEqual(templatePaths);
  });

  it("with --force writes nothing when a template path leads out of the directory through a link", async () => {
    const directory = path.join(root, "linked");
    const outside = path.join(root, "outside");
    await mkdir(directory);
    await mkdir(outside);
    await symlink(outside, path.join(directory, "src"), process.platform === "win32" ? "junction" : "dir");

    const result = await run(["linked", "--force", "--json"]);

    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "CLIFN_CREATE_TARGET_CONFLICT", details: { entries: ["src"] } },
    });
    expect(await readdir(outside)).toEqual([]);
    expect((await readdir(directory)).sort()).toEqual(["src"]);
  });

  /** Each case leaves one entry at `entry` in the directory `conflict`; `--force` must refuse it and write nothing. */
  it.each([
    [
      "a dangling link to a path outside the directory",
      "package.json",
      async (entry: string) => symlink(path.join(root, "outside.json"), entry),
    ],
    [
      "a link to another file in the directory",
      "README.md",
      async (entry: string) => {
        await writeFile(path.join(path.dirname(entry), "notes.md"), "keep me");
        await symlink("notes.md", entry);
      },
    ],
    ["a directory where the template has a file", "README.md", async (entry: string) => mkdir(entry)],
    ["a file where the template has a directory", "src", async (entry: string) => writeFile(entry, "keep me")],
    [
      "a file with a second hard link",
      "tsconfig.json",
      async (entry: string) => {
        await writeFile(path.join(root, "shared.json"), "keep me");
        await link(path.join(root, "shared.json"), entry);
      },
    ],
  ])("with --force refuses %s and writes nothing inside or outside the directory", async (_case, entry, make) => {
    const directory = path.join(root, "conflict");
    await mkdir(directory);
    await make(path.join(directory, entry));
    const before = await filesUnder(root);

    const result = await run(["conflict", "--force", "--json"]);

    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "CLIFN_CREATE_TARGET_CONFLICT", details: { entries: [entry] } },
    });
    expect(await filesUnder(root)).toEqual(before);
    expect(existsSync(path.join(root, "outside.json"))).toBe(false);
    // No file's content changed either, through a link or not.
    for (const file of before) {
      if ((await lstat(path.join(root, file))).isFile()) {
        expect(await readFile(path.join(root, file), "utf8")).toBe("keep me");
      }
    }
  });

  /** Each case makes `link` in the working directory a symbolic link; it must be refused with nothing written anywhere. */
  it.each([
    [
      "a link to an empty directory",
      [] as string[],
      async (link: string) => {
        await mkdir(path.join(root, "referent"));
        await symlink(path.join(root, "referent"), link, "dir");
      },
    ],
    [
      "a link to a non-empty directory, with --force",
      ["--force"],
      async (link: string) => {
        await mkdir(path.join(root, "referent"));
        await writeFile(path.join(root, "referent", "README.md"), "keep me");
        await writeFile(path.join(root, "referent", "package.json"), "keep me");
        await symlink(path.join(root, "referent"), link, "dir");
      },
    ],
    [
      "a dangling link, with --force",
      ["--force"],
      async (link: string) => symlink(path.join(root, "referent"), link, "dir"),
    ],
  ])("refuses a project directory that is %s and writes nothing", async (_case, flags, make) => {
    await make(path.join(root, "linked"));
    const before = await filesUnder(root);

    for (const json of [true, false]) {
      const result = await run(["linked", "--yes", ...flags, ...(json ? ["--json"] : [])]);

      expect(result.code).toBe(1);
      if (json) {
        expect(parseDocument(result.stdout)).toMatchObject({
          ok: false,
          error: { code: "CLIFN_CREATE_TARGET_CONFLICT", details: { entries: ["."] } },
        });
      } else {
        expect(result.stderr).toContain("is a symbolic link");
      }
      expect(await filesUnder(root)).toEqual(before);
    }
    expect((await lstat(path.join(root, "linked"))).isSymbolicLink()).toBe(true);
    for (const file of before) {
      if (file.startsWith("referent/")) {
        expect(await readFile(path.join(root, file), "utf8")).toBe("keep me");
      }
    }
  });

  it("reads --json after the -- terminator as a directory, not the flag, when reporting an error", async () => {
    const result = await run(["--colour", "--", "--json"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--colour");
  });

  it("prints a next step that cd cannot read as an option", async () => {
    const result = await run(["--yes", "--name", "tool", "--json", "--", "-P"]);

    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout).data.nextSteps[0]).toBe("cd ./-P");
  });

  it("refuses a target that is a file", async () => {
    await writeFile(path.join(root, "file"), "x");

    const result = await run(["file", "--json"]);

    expect(parseDocument(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "CLIFN_CREATE_TARGET_NOT_DIRECTORY" },
    });
    expect(result.code).toBe(1);
  });

  it.each([
    ["an uppercase name", ["--name", "MyCli"]],
    ["a name with a space", ["--name", "my cli"]],
    ["a name starting with a hyphen", ["--name=-cli"]],
    ["a directory whose name is not a package name", []],
  ])("rejects %s with CLIFN_CREATE_INVALID_NAME and writes nothing", async (_case, flags) => {
    const result = await run(["Bad Dir", ...flags, "--json"]);

    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({ ok: false, error: { code: "CLIFN_CREATE_INVALID_NAME" } });
    expect(await readdir(root)).toEqual([]);
  });

  it("rejects a description that is not one line", async () => {
    const result = await run(["my-cli", "--description", "two\nlines", "--json"]);

    expect(parseDocument(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "CLIFN_CREATE_INVALID_DESCRIPTION" },
    });
    expect(await readdir(root)).toEqual([]);
  });

  it("writes a description with quotes, backslashes and braces exactly as given", async () => {
    const description = 'Say "hi" \\ to {{name}} and {{bin}}';

    const result = await run(["my-cli", "--description", description]);

    expect(result.code).toBe(0);
    const manifest = JSON.parse(await readFile(path.join(root, "my-cli", "package.json"), "utf8"));
    expect(manifest.description).toBe(description);
    expect(await readFile(path.join(root, "my-cli", "README.md"), "utf8")).toContain(description);
  });

  it("prints exactly one JSON document listing the files with --json, and its messages on stderr", async () => {
    const result = await run(["my-cli", "--json"]);

    expect(result.code).toBe(0);
    const document = parseDocument(result.stdout);
    expect(document).toEqual({
      ok: true,
      data: {
        directory: path.join(root, "my-cli"),
        name: "my-cli",
        bin: "my-cli",
        description: DEFAULT_DESCRIPTION,
        files: templatePaths,
        nextSteps: [
          "cd my-cli",
          "npm install",
          "npm run build",
          "node dist/cli.js hello",
          "npm test",
          "npm link   # puts the my-cli command on your PATH",
        ],
      },
    });
    const messages = result.stderr
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(messages.map((message) => message.level)).toEqual(["success", "info"]);
  });

  it("reports an unknown flag as a usage error document", async () => {
    const result = await run(["my-cli", "--colour", "--json"]);

    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({ ok: false, error: { code: "CLIFN_CREATE_USAGE" } });
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses two directories", async () => {
    const result = await run(["one", "two"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Expected one directory");
  });

  it("prints the usage with --help and writes nothing", async () => {
    const result = await run(["my-cli", "--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(USAGE);
    expect(await readdir(root)).toEqual([]);
  });
});
