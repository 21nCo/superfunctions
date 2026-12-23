import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSecFnCli } from "./run.js";

const HTTPS_ENDPOINT = "https://app.test/secfn";

let dir: string;
let fetchMock: ReturnType<typeof vi.fn>;

function stubSecrets(secrets: Record<string, string>): void {
  fetchMock = vi.fn(async () => Response.json({ ok: true, data: { name: "prod", secrets } }));
  vi.stubGlobal("fetch", fetchMock);
}

const pull = (...args: string[]) => runSecFnCli(["env", "pull", "--set", "prod", ...args]);

/** Runs `action` while `process.platform` reads as `value`. */
async function asPlatform<T>(value: NodeJS.Platform, action: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value });
  try {
    return await action();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}

/** Runs a child through `env run` and returns the environment it saw. */
async function childEnv(...args: string[]): Promise<Record<string, string>> {
  const seen = join(dir, "child-env.json");
  await runSecFnCli([
    "env", "run", "--set", "prod", ...args, "--",
    process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.env))", seen,
  ]);
  expect(process.exitCode).toBe(0);
  return JSON.parse(await readFile(seen, "utf8")) as Record<string, string>;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "secfn-env-"));
  vi.stubEnv("SECFN_ENDPOINT", HTTPS_ENDPOINT);
  vi.stubEnv("SECFN_API_KEY", "example-api-key");
  vi.spyOn(console, "log").mockImplementation(() => {});
  stubSecrets({ SERVICE_PASSWORD: "test-password" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("endpoint check", () => {
  const refused = [
    "http://app.test/secfn",
    "http://localhost.app.test",
    "http://127.0.0.1.app.test",
    "http://localhost@app.test",
    "http://128.0.0.1",
    "http://0.0.0.0",
    "http://[::2]",
    "ftp://localhost",
    "app.test/secfn",
  ];

  it.each(refused)("refuses %s for both commands before any request", async (endpoint) => {
    const run = (...args: string[]) =>
      runSecFnCli(["env", "run", "--set", "prod", ...args, "--", process.execPath, "-e", ""]);

    await expect(pull("--endpoint", endpoint)).rejects.toThrow(/https:\/\//);
    await expect(run("--endpoint", endpoint)).rejects.toThrow(/https:\/\//);
    vi.stubEnv("SECFN_ENDPOINT", endpoint);
    await expect(pull()).rejects.toThrow(/https:\/\//);
    await expect(run()).rejects.toThrow(/https:\/\//);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    HTTPS_ENDPOINT,
    "http://localhost:3000/secfn",
    "http://127.0.0.1:3000",
    "http://127.8.9.10",
    "http://[::1]:3000",
  ])("allows %s", async (endpoint) => {
    await pull("--endpoint", endpoint);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0]).startsWith(`${endpoint}/runtime/`)).toBe(true);
  });
});

describe("env run child environment", () => {
  it("passes the resolved secrets but not the CLI's own API key", async () => {
    vi.stubEnv("SECFN_TEST_INHERITED", "kept");

    const env = await childEnv();

    expect(env).not.toHaveProperty("SECFN_API_KEY");
    expect(env).toMatchObject({ SERVICE_PASSWORD: "test-password", SECFN_TEST_INHERITED: "kept" });
  });

  it("drops an inherited API key when the flag supplies the key", async () => {
    expect(await childEnv("--api-key", "example-flag-key")).not.toHaveProperty("SECFN_API_KEY");
  });

  it("drops an API key spelled in another case where names ignore case", async () => {
    vi.stubEnv("SecFn_Api_Key", "example-api-key");

    expect(await asPlatform("win32", () => childEnv())).not.toHaveProperty("SecFn_Api_Key");
  });

  it("still passes a secret of that name from the set", async () => {
    stubSecrets({ SECFN_API_KEY: "example-key-from-set" });

    expect((await childEnv()).SECFN_API_KEY).toBe("example-key-from-set");
  });
});

describe("README", () => {
  it("shows the env commands without an API key argument", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

    expect(readme).not.toMatch(/--api-key[ =]["'$<\w]/);
    expect(readme).toContain("SECFN_API_KEY");
    expect(readme).toContain("SECFN_ENDPOINT");
  });
});
