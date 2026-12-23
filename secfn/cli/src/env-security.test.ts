import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSecFnCli } from "./run.js";

const HTTPS_ENDPOINT = "https://app.test/secfn";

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

/**
 * Runs a child through `env run` and has it compare its own variables with `expected`, where `null` means unset.
 * Only the exit code comes back, so the environment the test run inherited is never written or printed.
 */
async function expectChildEnv(expected: Record<string, string | null>, ...args: string[]): Promise<void> {
  const check =
    "process.exit(Object.entries(JSON.parse(process.argv[1])).every(([name, value]) => (process.env[name] ?? null) === value) ? 0 : 1)";
  await runSecFnCli([
    "env", "run", "--set", "prod", ...args, "--", process.execPath, "-e", check, JSON.stringify(expected),
  ]);
  expect(process.exitCode, `child environment matches ${JSON.stringify(expected)}`).toBe(0);
}

beforeEach(() => {
  vi.stubEnv("SECFN_ENDPOINT", HTTPS_ENDPOINT);
  vi.stubEnv("SECFN_API_KEY", "example-api-key");
  vi.stubEnv("SECFN_ENVIRONMENT", undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  stubSecrets({ SERVICE_PASSWORD: "test-password" });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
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

describe("redirects", () => {
  it.each([302, 307])("refuses a %i for both commands without requesting its target", async (status) => {
    vi.unstubAllGlobals();
    const requested: string[] = [];
    const server = createServer((request, response) => {
      requested.push(request.url ?? "");
      if (request.url?.startsWith("/secfn/")) {
        response.writeHead(status, { location: "/elsewhere" }).end();
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, data: { name: "prod", secrets: { SERVICE_PASSWORD: "test-password" } } }));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      vi.stubEnv("SECFN_ENDPOINT", `http://127.0.0.1:${(server.address() as AddressInfo).port}/secfn`);

      await expect(pull()).rejects.toThrow();
      await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""])).rejects.toThrow();

      expect(requested).toEqual(Array(2).fill("/secfn/runtime/secret-sets/prod/resolve"));
      expect(console.log).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("env run child environment", () => {
  it("passes the resolved secrets but not the CLI's own API key", async () => {
    vi.stubEnv("SECFN_TEST_INHERITED", "kept");

    await expectChildEnv({
      SECFN_API_KEY: null,
      SERVICE_PASSWORD: "test-password",
      SECFN_TEST_INHERITED: "kept",
    });
  });

  it("drops an inherited API key when the flag supplies the key", async () => {
    await expectChildEnv({ SECFN_API_KEY: null }, "--api-key", "example-flag-key");
  });

  it("drops an API key spelled in another case where names ignore case", async () => {
    vi.stubEnv("SecFn_Api_Key", "example-api-key");

    await asPlatform("win32", () => expectChildEnv({ SecFn_Api_Key: null }));
  });

  it("still passes a secret of that name from the set", async () => {
    stubSecrets({ SECFN_API_KEY: "example-key-from-set" });

    await expectChildEnv({ SECFN_API_KEY: "example-key-from-set" });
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
