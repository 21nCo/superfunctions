import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ConfigLoaderError, loadConfig, type ConfigLoaderOptions } from "../src/config-loader.js";
import { terminalSafe } from "../src/openapi/problems.js";

/** JSON the loader reads without a file on disk: Windows cannot store a name with an escape code. */
const jsonFiles = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  // Every path counts as found, so a path without a file reaches the read and fails there.
  existsSync: () => true,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = async (file: string, encoding: "utf8") => jsonFiles.get(file) ?? actual.readFile(file, encoding);
  return { ...actual, readFile };
});

const RED = "\u001b[31mred";
const VISIBLE_RED = "\\x1b[31mred";
/** Any control character except a line break or a tab. */
const RAW_CONTROL = /[^\P{Cc}\n\t]/u;

describe("loadConfig message safety", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(path.resolve(os.tmpdir()), "clifn-config-message-"));
  });

  afterEach(async () => {
    jsonFiles.clear();
    await rm(cwd, { recursive: true, force: true });
  });

  async function loadFailure(options: ConfigLoaderOptions<unknown>): Promise<ConfigLoaderError> {
    const error: unknown = await loadConfig({ ...options, cwd }).catch((reason: unknown) => reason);
    if (!(error instanceof ConfigLoaderError)) {
      throw new Error("Expected loadConfig to reject with a ConfigLoaderError");
    }
    return error;
  }

  function validateFailure(thrown: unknown, configPath = "tool.json"): Promise<ConfigLoaderError> {
    jsonFiles.set(path.join(cwd, configPath), "{}");
    return loadFailure({
      configPath,
      validate: () => {
        throw thrown;
      },
    });
  }

  it("escapes the whole unsupported extension", async () => {
    const error = await loadFailure({ configPath: `tool.a\n\tb${RED}` });

    expect(error.code).toBe("CLIFN_CONFIG_UNSUPPORTED");
    expect(error.message).toBe(`Unsupported config extension: .a\\x0a\\x09b${VISIBLE_RED}`);
  });

  it("escapes the path in a failed read", async () => {
    const error = await loadFailure({ configPath: `${RED}.json` });

    expect(error.code).toBe("CLIFN_CONFIG_INVALID");
    expect(error.message).toContain(`${VISIBLE_RED}.json`);
    expect(error.message).not.toMatch(RAW_CONTROL);
  });

  it("escapes the file text in a failed JSON parse", async () => {
    jsonFiles.set(path.join(cwd, "tool.json"), RED);

    const error = await loadFailure({ configPath: "tool.json" });

    expect(error.code).toBe("CLIFN_CONFIG_INVALID");
    expect(error.message).toContain(VISIBLE_RED);
    expect(error.message).not.toMatch(RAW_CONTROL);
  });

  it.each([
    { step: "module load", source: `throw new Error(${JSON.stringify(RED)});\n` },
    { step: "config function", source: `export default () => { throw new Error(${JSON.stringify(RED)}); };\n` },
  ])("escapes the message of a failed $step", async ({ source }) => {
    await writeFile(path.join(cwd, "tool.config.mjs"), source, "utf8");

    const error = await loadFailure({ configPath: "tool.config.mjs" });

    expect(error).toMatchObject({ code: "CLIFN_CONFIG_INVALID", message: VISIBLE_RED });
  });

  it("escapes the message of a failed validate call", async () => {
    expect(await validateFailure(new Error(RED))).toMatchObject({
      code: "CLIFN_CONFIG_INVALID",
      message: VISIBLE_RED,
    });
  });

  it("escapes the whole path when the thrown value is not an Error", async () => {
    const error = await validateFailure("not an Error", `a\n\t${RED}.json`);

    expect(error).toMatchObject({
      code: "CLIFN_CONFIG_INVALID",
      message: `Config loading failed for ${terminalSafe(cwd + path.sep)}a\\x0a\\x09${VISIBLE_RED}.json`,
    });
  });

  it("keeps the lines and tabs of a taken-over message and turns CRLF into LF", async () => {
    const error = await validateFailure(new Error(`first\r\n\tsecond\n${RED}\rend`));

    expect(error.message).toBe(`first\n\tsecond\n${VISIBLE_RED}\\x0dend`);
  });

  it("leaves an ordinary validate message unchanged", async () => {
    const message = 'Expected "count" to be a number in C:\\app\\tool.json – got "två"';

    expect(await validateFailure(new Error(message))).toMatchObject({ code: "CLIFN_CONFIG_INVALID", message });
  });

  it("keeps the message empty when the original message is undefined", async () => {
    const thrown = Object.assign(new Error("replaced"), { message: undefined });

    expect(await validateFailure(thrown)).toMatchObject({ code: "CLIFN_CONFIG_INVALID", message: "" });
  });

  it("passes on the caller's own ConfigLoaderError untouched", async () => {
    const own = new ConfigLoaderError("CLIFN_CONFIG_UNSUPPORTED", RED);

    expect(await validateFailure(own)).toBe(own);
    expect(own.message).toBe(RED);
  });
});
