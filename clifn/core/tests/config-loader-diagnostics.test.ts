import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig, type ConfigLoaderOptions } from "../src/config-loader.js";

/** Files that exist only for the loader: Windows cannot store a name with a newline or an escape code. */
const virtualFiles = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (file: Parameters<typeof actual.existsSync>[0]) =>
      virtualFiles.has(String(file)) || actual.existsSync(file),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) =>
      virtualFiles.get(String(args[0])) ?? (await actual.readFile(...args)),
  };
});

const UNSAFE = "bad\n\u001b[31mname";
const ESCAPED = "bad\\x0a\\x1b[31mname";

describe("loadConfig diagnostics", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "clifn-config-diagnostics-"));
  });

  afterEach(async () => {
    virtualFiles.clear();
    await rm(cwd, { recursive: true, force: true });
  });

  it("loads an explicit JSON path without reading the candidate list", async () => {
    await writeFile(path.join(cwd, "tool.config.json"), JSON.stringify({ source: "json" }), "utf8");

    const loaded = await loadConfig({
      cwd,
      configPath: "tool.config.json",
      get candidates(): readonly string[] {
        throw new Error("candidates must not be read");
      },
    });

    expect(loaded).toEqual({ config: { source: "json" }, path: path.join(cwd, "tool.config.json") });
  });

  it("returns the path of a loaded config unescaped", async () => {
    const configPath = path.join(cwd, `${UNSAFE}.json`);
    virtualFiles.set(configPath, JSON.stringify({ source: "json" }));

    expect(await loadConfig({ cwd, configPath })).toEqual({ config: { source: "json" }, path: configPath });
  });

  it.each<{ name: string; file?: string; options: ConfigLoaderOptions<unknown>; code: string; message: string }>([
    {
      name: "an untrusted explicit path",
      options: { configPath: `${UNSAFE}.ts`, policy: "data-only" },
      code: "CLIFN_CONFIG_UNTRUSTED",
      message:
        `Refusing to run executable config ${ESCAPED}.ts: the data-only config policy loads JSON only. ` +
        "Use a .json config, or rerun with the CLI's explicit trust option to run this file.",
    },
    {
      name: "an untrusted discovered candidate",
      file: `${UNSAFE}.ts`,
      options: { candidates: [`${UNSAFE}.ts`], policy: "data-only" },
      code: "CLIFN_CONFIG_UNTRUSTED",
      message:
        `Found executable config ${ESCAPED}.ts but the data-only config policy loads JSON only. ` +
        "Convert it to a .json config, or pass it as the explicit config path with the CLI's explicit trust option.",
    },
    {
      name: "a missing explicit path",
      options: { configPath: `${UNSAFE}.json` },
      code: "CLIFN_CONFIG_NOT_FOUND",
      message: `Config file not found: ${ESCAPED}.json`,
    },
    {
      name: "the list of checked candidates",
      options: { candidates: [`${UNSAFE}.json`, "plain.json"] },
      code: "CLIFN_CONFIG_NOT_FOUND",
      message: `Config file not found. Checked: ${ESCAPED}.json, plain.json`,
    },
  ])("keeps $name on one line with control characters escaped", async ({ file, options, code, message }) => {
    if (file) {
      virtualFiles.set(path.join(cwd, file), "export default {};\n");
    }

    await expect(loadConfig({ ...options, cwd })).rejects.toMatchObject({ code, message });
  });
});
