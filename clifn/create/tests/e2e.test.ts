import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMANDER_VERSION, main } from "../src/create.js";

/**
 * Generates a project under `clifn/create/.tmp/` (gitignored), so Node resolves `@clifn/core` and this package's own
 * `commander` devDependency from it, then builds, tests and runs it as a user would after `npm install`. In the
 * workspace `@clifn/core` is the workspace source; in the release job (`npm install --workspaces=false` in this
 * package) it is the registry copy of the version this package pins.
 *
 * The package is named `my.cli`, so its command is the derived `my-cli`: the update check asks for the package name
 * and everything else uses the command.
 */
const packageDir = fileURLToPath(new URL("..", import.meta.url));
const corePin = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")).dependencies[
  "@clifn/core"
] as string;

let parent: string;
let project: string;
let home: string;
/** `tsc -p` on the generated project, run once before the tests that need its `dist`. */
let compiled: Run;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function spawnRun(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; input?: string }) {
  return new Promise<Run>((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.input ?? "");
  });
}

/** The parent environment without the variables that would change what is tested, with a temporary home. */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // A registry set by npm or the user would change the update-check URL the tests expect.
    if (
      !/^(VITEST|CI$|NO_UPDATE_NOTIFIER$|MY_CLI_NO_UPDATE_CHECK$|NO_COLOR$|FORCE_COLOR$|NODE_OPTIONS$)/.test(key) &&
      key.toLowerCase() !== "npm_config_registry"
    ) {
      env[key] = value;
    }
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    NO_COLOR: "1",
    ...extra,
  };
}

/** Every run but the update-check ones keeps the registry out of reach. */
const quietEnv = () => childEnv({ NO_UPDATE_NOTIFIER: "1" });

function cli(args: string[], env: NodeJS.ProcessEnv = quietEnv(), nodeArgs: string[] = []) {
  return spawnRun(process.execPath, [...nodeArgs, "dist/cli.js", ...args], { cwd: project, env });
}

/** The package.json of `name` that Node's lookup finds from `from`: the nearest `node_modules/<name>` above it. */
function manifestOf(from: string, name: string): { path: string; manifest: Record<string, any> } {
  for (let directory = from; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, "node_modules", name, "package.json");
    if (existsSync(candidate)) {
      return { path: candidate, manifest: JSON.parse(readFileSync(candidate, "utf8")) };
    }
    if (path.dirname(directory) === directory) {
      throw new Error(`${name} is not installed above ${from}`);
    }
  }
}

function binOf(name: string, bin: string): string {
  const { path: manifestPath, manifest } = manifestOf(packageDir, name);
  const relative = typeof manifest.bin === "string" ? manifest.bin : manifest.bin[bin];
  return path.join(path.dirname(manifestPath), relative);
}

beforeAll(async () => {
  const tmpRoot = path.join(packageDir, ".tmp");
  await mkdir(tmpRoot, { recursive: true });
  parent = await mkdtemp(path.join(tmpRoot, "e2e-"));
  project = path.join(parent, "my-cli");
  home = path.join(parent, "home");
  let stdout = "";
  const code = await main(["my-cli", "--yes", "--json", "--name", "my.cli", "--description", "End-to-end starter"], {
    cwd: parent,
    env: { NO_UPDATE_NOTIFIER: "1" },
    streams: { stdin: {}, stdout: {}, stderr: {} },
    stdout: (text) => void (stdout += text),
    stderr: () => undefined,
  });
  expect(code, stdout).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, data: { name: "my.cli", bin: "my-cli" } });
  compiled = await spawnRun(process.execPath, [binOf("typescript", "tsc"), "-p", "tsconfig.json"], {
    cwd: project,
    env: quietEnv(),
  });
});

afterAll(async () => {
  await rm(parent, { recursive: true, force: true });
});

describe("a generated project", () => {
  it("resolves the pinned commander major, and @clifn/core from the workspace or at the pinned version", () => {
    const commander = manifestOf(project, "commander");
    const version = String(commander.manifest.version);
    const pinnedMajor = /^\^(\d+)\./.exec(COMMANDER_VERSION)?.[1];
    // Fails closed: a hoisted commander of another major would test a project users never get.
    expect(pinnedMajor).toBeDefined();
    expect(version.split(".")[0], commander.path).toBe(pinnedMajor);

    // Fails closed too: any other @clifn/core would test a project against a core it does not get.
    const core = manifestOf(project, "@clifn/core");
    const coreDir = realpathSync(path.dirname(core.path));
    const workspaceCore = path.join(packageDir, "..", "core");
    const fromWorkspace = existsSync(workspaceCore) && coreDir === realpathSync(workspaceCore);
    const atPin = coreDir.split(path.sep).includes("node_modules") && core.manifest.version === corePin;
    expect(fromWorkspace || atPin, `${core.path} (${String(core.manifest.version)}, pin ${corePin})`).toBe(true);
  });

  it("compiles with tsc", () => {
    expect(compiled.code, compiled.stdout + compiled.stderr).toBe(0);
    expect(existsSync(path.join(project, "dist", "cli.js"))).toBe(true);
  });

  it("passes its own test suite", async () => {
    const result = await spawnRun(process.execPath, [binOf("vitest", "vitest"), "run"], {
      cwd: project,
      env: quietEnv(),
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Tests\s+15 passed/);
  });

  it("prints one JSON document for hello --json", async () => {
    const result = await cli(["hello", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({ ok: true, data: { message: "Hello, world!" } });
  });

  it("prints a bash completion script that bash parses", async () => {
    const result = await cli(["completion", "bash"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("my-cli");
    const check = await spawnRun("bash", ["-n"], { cwd: project, env: quietEnv(), input: result.stdout });
    expect(check.code, check.stderr).toBe(0);
  });

  describe("update check", () => {
    let stub: string;

    beforeAll(async () => {
      // Pretends stdin and stderr are a terminal (the check runs only there) and records each registry request
      // instead of sending it, so no run of this test reaches the network.
      stub = path.join(parent, "update-check-stub.mjs");
      await writeFile(
        stub,
        [
          'import { appendFileSync } from "node:fs";',
          "for (const stream of [process.stdin, process.stdout, process.stderr]) {",
          '  Object.defineProperty(stream, "isTTY", { value: true, configurable: true });',
          "}",
          "globalThis.fetch = async (url) => {",
          "  appendFileSync(process.env.FETCH_LOG, `${url}\\n`);",
          '  return new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 });',
          "};",
          "",
        ].join("\n"),
      );
    });

    const runWithStub = (env: Record<string, string>) =>
      cli(["hello"], childEnv(env), ["--import", pathToFileURL(stub).href]);

    it("asks the registry for the package's own name and prints the notice in a terminal", async () => {
      const log = path.join(parent, "fetch-terminal.log");
      const result = await runWithStub({ FETCH_LOG: log, XDG_STATE_HOME: path.join(parent, "state-terminal") });

      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toContain("Update available: 0.1.0 → 9.9.9");
      const requests = (await readFile(log, "utf8")).trimEnd().split("\n");
      expect(requests).toEqual(["https://registry.npmjs.org/-/package/my.cli/dist-tags"]);
    });

    it("makes no request with CI=true", async () => {
      const log = path.join(parent, "fetch-ci.log");
      const result = await runWithStub({ FETCH_LOG: log, CI: "true", XDG_STATE_HOME: path.join(parent, "state-ci") });

      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain("Hello, world!");
      expect(result.stderr).not.toContain("Update available");
      expect(existsSync(log)).toBe(false);
    });
  });
});

describe("the published package", () => {
  it("holds dist, the template (with _gitignore) and README.md only", async () => {
    const result = await spawnRun("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: packageDir,
      env: quietEnv(),
    });
    expect(result.code, result.stderr).toBe(0);
    const [pack] = JSON.parse(result.stdout) as [{ files: { path: string }[] }];
    const files = pack.files.map((entry) => entry.path).sort();

    // npm always adds package.json.
    expect(files.filter((file) => !/^(dist|template)\//.test(file))).toEqual(["README.md", "package.json"]);
    expect(files).toContain("dist/index.js");
    expect(files).toContain("template/_gitignore");
    expect(files).toContain("template/src/cli.ts");
    expect(files).not.toContain("template/.gitignore");
    expect(files.filter((file) => /\.test\.ts$/.test(file))).toEqual(["template/test/cli.test.ts"]);
  });
});
