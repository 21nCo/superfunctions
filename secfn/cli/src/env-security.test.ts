import { spawn } from "node:child_process";
import dns from "node:dns";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { Agent, createServer, type RequestListener } from "node:http";
import { connect, type AddressInfo, type TcpSocketConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runSecFnCli } from "./run.js";

const HTTPS_ENDPOINT = "https://app.test/secfn";

let fetchMock: ReturnType<typeof vi.fn>;

function stubSecrets(secrets: Record<string, string>): void {
  fetchMock = vi.fn(async () => Response.json({ ok: true, data: { name: "prod", secrets } }));
  vi.stubGlobal("fetch", fetchMock);
}

const SECRETS_BODY = JSON.stringify({ ok: true, data: { name: "prod", secrets: { SERVICE_PASSWORD: "test-password" } } });
const RESOLVE_PATH = "/secfn/runtime/secret-sets/prod/resolve";

/** Runs `action` with the port of a real server on 127.0.0.1. */
async function withServer(listener: RequestListener, action: (port: number) => Promise<void>): Promise<void> {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await action((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** `address` with a user name, a password or both added, assembled here so that no such address is written in the file. */
function withLogin(address: string, username: string, password: string): string {
  return Object.assign(new URL(address), { username, password }).href;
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
  vi.stubEnv("NODE_DEBUG", undefined);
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
    "http://localhost:0/secfn",
    "http://127.0.0.1:0/secfn",
    "http://[::1]:0/secfn",
  ])("refuses port 0 in %s for both commands before any connection", async (endpoint) => {
    // Nothing here may really connect.
    const createConnection = vi.spyOn(Agent.prototype as unknown as { createConnection: typeof connect }, "createConnection")
      .mockImplementation(() => { throw new Error("a connection was attempted"); });
    vi.stubEnv("SECFN_ENDPOINT", endpoint);

    await expect(pull()).rejects.toThrow(/port 0/);
    await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""])).rejects.toThrow(/port 0/);

    expect(createConnection).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["https://app.test/secfn", "http://127.0.0.1:3000/secfn"].flatMap((address) => [
    { address, part: "a user name", username: "test-user", password: "" },
    { address, part: "a password", username: "", password: "test-password" },
    { address, part: "a user name and a password", username: "test-user", password: "test-password" },
  ]))("refuses $address with $part for both commands before any request", async ({ address, username, password }) => {
    const createConnection = vi.spyOn(Agent.prototype as unknown as { createConnection: typeof connect }, "createConnection")
      .mockImplementation(() => { throw new Error("a connection was attempted"); });
    vi.stubEnv("SECFN_ENDPOINT", withLogin(address, username, password));

    await expect(pull()).rejects.toThrow(/must not contain a user name or a password/);
    await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""]))
      .rejects.toThrow(/must not contain a user name or a password/);

    expect(createConnection).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "http://localhost",
    "http://localhost:3000/secfn",
    "http://LocalHost:3000/secfn",
    "http://localhost.:3000/secfn",
  ])("refuses %s for both commands before any connection and names the addresses to write", async (endpoint) => {
    const createConnection = vi.spyOn(Agent.prototype as unknown as { createConnection: typeof connect }, "createConnection")
      .mockImplementation(() => { throw new Error("a connection was attempted"); });
    vi.stubEnv("SECFN_ENDPOINT", endpoint);
    const refusal = /write http:\/\/127\.0\.0\.1 or http:\/\/\[::1\].*not http:\/\/localhost/;

    await expect(pull()).rejects.toThrow(refusal);
    await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""])).rejects.toThrow(refusal);

    expect(createConnection).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still allows https://localhost", async () => {
    await pull("--endpoint", "https://localhost:3000/secfn");

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["http://127.8.9.10:3000/secfn", "127.8.9.10"],
    ["http://[::1]:3000/secfn", "::1"],
  ])("allows %s for env run", async (endpoint, host) => {
    await withServer((_request, response) => { response.end(SECRETS_BODY); }, async (serverPort) => {
      // Not every machine answers on each address, so the connection is made to the test server.
      const createConnection = vi.spyOn(Agent.prototype as unknown as { createConnection: typeof connect }, "createConnection")
        .mockImplementation(() => connect(serverPort, "127.0.0.1"));

      await expectChildEnv({ SERVICE_PASSWORD: "test-password" }, "--endpoint", endpoint);

      expect(createConnection).toHaveBeenCalledOnce();
      expect(createConnection.mock.calls[0]?.[0]).toMatchObject({ host, port: 3000 });
    });
  });

  it("allows https:// and tells fetch to refuse redirects", async () => {
    await pull("--endpoint", HTTPS_ENDPOINT);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      `${HTTPS_ENDPOINT}/runtime/secret-sets/prod/resolve`,
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it.each([
    ["http://localhost:3000/secfn", "localhost", 3000],
    ["http://127.0.0.1:3000/secfn", "127.0.0.1", 3000],
    ["http://127.8.9.10/secfn", "127.8.9.10", 80],
    ["http://[::1]:3000/secfn", "::1", 3000],
  ])("allows %s", async (endpoint, host, port) => {
    const requested: string[] = [];
    await withServer((request, response) => {
      requested.push(request.url ?? "");
      response.end(SECRETS_BODY);
    }, async (serverPort) => {
      // Not every machine answers on each address, so the connection is made to the test server.
      const createConnection = vi.spyOn(Agent.prototype as unknown as { createConnection: typeof connect }, "createConnection")
        .mockImplementation(() => connect(serverPort, "127.0.0.1"));

      await pull("--endpoint", endpoint);

      expect(createConnection).toHaveBeenCalledOnce();
      expect(createConnection.mock.calls[0]?.[0]).toMatchObject({ host, port });
      expect(requested).toEqual([RESOLVE_PATH]);
      expect(console.log).toHaveBeenCalledWith("SERVICE_PASSWORD=test-password");
    });
  });
});

describe("API key check", () => {
  it.each([
    ["a character outside Latin-1", "example-\u2026-key"],
    ["a line break", "example-\n-key"],
    ["a control character", "example-\u0001-key"],
  ])("refuses a key with %s for both commands before an https:// request", async (_name, apiKey) => {
    await expect(pull("--api-key", apiKey)).rejects.toThrow(/API key contains/);
    vi.stubEnv("SECFN_API_KEY", apiKey);
    await expect(pull()).rejects.toThrow(/API key contains/);
    await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""])).rejects.toThrow(/API key contains/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a key that ends in a line break, which fetch trims", async () => {
    vi.stubEnv("SECFN_API_KEY", "example-api-key\n");

    await pull();

    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("plain HTTP to this machine", () => {
  it("connects to loopback for both commands without fetch or the system resolver", async () => {
    const requests: unknown[] = [];
    await withServer((request, response) => {
      const { method, url, headers, socket } = request;
      requests.push([method, url, headers.authorization, socket.remoteAddress]);
      response.end(SECRETS_BODY);
    }, async (port) => {
      vi.stubEnv("SECFN_ENDPOINT", `http://localhost:${port}/secfn`);
      const lookup = vi.spyOn(dns, "lookup").mockImplementation((() => {
        throw new Error("the system resolver was asked for localhost");
      }) as unknown as typeof dns.lookup);

      await pull();
      await expectChildEnv({ SERVICE_PASSWORD: "test-password" });

      expect(lookup).not.toHaveBeenCalled();
    });

    expect(requests).toEqual(Array(2).fill(["POST", RESOLVE_PATH, "Bearer example-api-key", "127.0.0.1"]));
    expect(console.log).toHaveBeenCalledWith("SERVICE_PASSWORD=test-password");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("tries ::1 before 127.0.0.1 for localhost", async () => {
    await withServer((_request, response) => { response.end(SECRETS_BODY); }, async (serverPort) => {
      // Not every machine has ::1, so this reads the order from the connection options.
      const createConnection = vi.spyOn(Agent.prototype as unknown as { createConnection: typeof connect }, "createConnection")
        .mockImplementation(() => connect(serverPort, "127.0.0.1"));

      await pull("--endpoint", "http://localhost:3000");

      const options = createConnection.mock.calls[0]?.[0] as unknown as TcpSocketConnectOpts;
      expect(options.autoSelectFamily).toBe(true);
      const answer = vi.fn();
      options.lookup?.("localhost", { all: true }, answer);
      expect(answer).toHaveBeenCalledWith(null, [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]);
    });
  });

  it.each([
    ["a character outside Latin-1", "example-\u2026-key"],
    ["a line break", "example-\n-key"],
    ["a control character", "example-\u0001-key"],
  ])("rejects an API key with %s for both commands before any connection", async (_name, apiKey) => {
    const createConnection = vi.spyOn(Agent.prototype as unknown as { createConnection: typeof connect }, "createConnection")
      .mockImplementation(() => { throw new Error("a connection was attempted"); });
    vi.stubEnv("SECFN_ENDPOINT", "http://127.0.0.1:3000/secfn");
    vi.stubEnv("SECFN_API_KEY", apiKey);

    await expect(pull()).rejects.toThrow();
    await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""])).rejects.toThrow();

    expect(createConnection).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("asks for a response that is not compressed", async () => {
    let acceptEncoding: unknown;
    await withServer((request, response) => {
      acceptEncoding = request.headers["accept-encoding"];
      response.end(SECRETS_BODY);
    }, (port) => pull("--endpoint", `http://127.0.0.1:${port}`));

    expect(acceptEncoding).toBe("identity");
  });

  const stalls: Array<[string, RequestListener]> = [
    ["never answers", () => {}],
    ["stops in the middle of its response", (_request, response) => { response.write(SECRETS_BODY.slice(0, 10)); }],
  ];

  it.each(stalls)("stops both commands at the deadline when the server %s", async (_name, listener) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(200));
    await withServer(listener, async (port) => {
      vi.stubEnv("SECFN_ENDPOINT", `http://127.0.0.1:${port}`);

      await expect(pull()).rejects.toThrow(/did not finish its response/);
      await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""]))
        .rejects.toThrow(/did not finish its response/);
    });

    expect(deadline.mock.calls).toEqual([[5 * 60 * 1000], [5 * 60 * 1000]]);
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("fails when nothing listens", async () => {
    let closedPort = 0;
    await withServer(() => {}, async (port) => { closedPort = port; });

    await expect(pull("--endpoint", `http://localhost:${closedPort}`)).rejects.toThrow();
  });
});

describe("plain HTTP connection that ends without a response", () => {
  const endings: Array<[string, RequestListener]> = [
    ["upgrades", (_request, response) => { response.writeHead(101, { connection: "Upgrade", upgrade: "test" }).end(); }],
    ["closes", (request) => { request.socket.destroy(); }],
  ];
  const commands: Array<[string, () => Promise<void>]> = [
    ["pull", () => pull()],
    ["run", () => runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""])],
  ];
  const cases = endings.flatMap(([ending, listener]) =>
    commands.map(([command, action]) => ({ command, ending, listener, action })));

  it.each(cases)("fails env $command when the server $ending the connection", async ({ listener, action }) => {
    await withServer(listener, async (port) => {
      vi.stubEnv("SECFN_ENDPOINT", `http://127.0.0.1:${port}/secfn`);

      await expect(action()).rejects.toThrow(/without sending a response/);

      expect(console.log).not.toHaveBeenCalled();
      // `env run` sets the exit code only once its command has run.
      expect(process.exitCode).toBeUndefined();
    });
  });
});

describe("output of the CLI process", () => {
  let folder: string;

  // These tests read all that the CLI prints, and Node reads NODE_DEBUG only when it starts, so they run it in a process of its own.
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "secfn-cli-process-"));
    const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
    await build({
      config: false,
      silent: true,
      entry: { cli: source("./cli.ts") },
      outDir: folder,
      format: "esm",
      target: "es2022",
      outExtension: () => ({ js: ".mjs" }),
      noExternal: [/^@secfn\//],
      esbuildOptions: (options) => {
        options.alias = {
          "@secfn/core": source("../../core/src/index.ts"),
          "@secfn/runtime": source("../../runtime/src/index.ts"),
        };
      },
    });
  });

  afterAll(() => rm(folder, { recursive: true, force: true }));

  async function runProcess(args: string[], env: NodeJS.ProcessEnv, nodeOptions: string[] = []) {
    const child = spawn(process.execPath, [...nodeOptions, join(folder, "cli.mjs"), "env", ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
    return { code, stdout, stderr };
  }

  it.each([
    ["http", "pull", []],
    ["http", "run", ["--", process.execPath, "-e", ""]],
    ["https", "pull", []],
    ["https", "run", ["--", process.execPath, "-e", ""]],
  ])("refuses an API key with a line break for an %s:// endpoint and env %s with a message of its own", async (scheme, command, rest) => {
    const { code, stdout, stderr } = await runProcess([command, "--set", "prod", ...rest], {
      // Port 9 is never reached: the key is refused before any request.
      SECFN_ENDPOINT: `${scheme}://127.0.0.1:9/secfn`,
      SECFN_API_KEY: "example-first\nsample-second",
    });

    expect(code).toBe(1);
    expect(stderr).toContain("The API key contains a character that cannot be sent");
    expect(stdout + stderr).not.toMatch(/example|first|sample|second/);
  });

  const commands: Array<[string, string[]]> = [
    ["pull", []],
    ["run", ["--", process.execPath, "-e", "console.log('child started')"]],
  ];

  it.each(["https", "http"].flatMap((scheme) => commands.map(([command, rest]) => ({ scheme, command, rest }))))(
    "does not repeat an $scheme:// endpoint with a user name and a password in env $command",
    async ({ scheme, command, rest }) => {
      let requests = 0;
      await withServer((_request, response) => {
        requests += 1;
        response.end(SECRETS_BODY);
      }, async (port) => {
        const { code, stdout, stderr } = await runProcess([command, "--set", "prod", ...rest], {
          SECFN_ENDPOINT: withLogin(`${scheme}://127.0.0.1:${port}/secfn`, "test-user", "test-password"),
        });

        expect({ code, stdout, requests }).toEqual({ code: 1, stdout: "", requests: 0 });
        expect(stderr).toContain("must not contain a user name or a password");
        expect(stderr).not.toMatch(/test-user|test-password|127\.0\.0\.1/);
      });
    },
  );

  it.each([
    ["value", { SERVICE_PASSWORD: "test-password\0tail" }, "SERVICE_PASSWORD"],
    ["name", { "SERVICE\0PASSWORD": "test-password" }, "SERVICE\\u0000PASSWORD"],
  ])("names only the secret when its %s contains a NUL character and starts no command", async (_part, secrets, shown) => {
    await withServer((_request, response) => {
      response.end(JSON.stringify({ ok: true, data: { name: "prod", secrets } }));
    }, async (port) => {
      const result = await runProcess(["run", "--set", "prod", "--", process.execPath, "-e", "console.log('child started')"], {
        SECFN_ENDPOINT: `http://127.0.0.1:${port}/secfn`,
      });

      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: `The secret "${shown}" contains a NUL character and cannot be passed to a command\n`,
      });
    });
  });

  /** Runs `env <command>` with NODE_DEBUG set to `value`, or unset, against a server that counts its requests. */
  async function runWithNodeDebug(value: string | undefined, command: string, rest: string[], nodeOptions?: string[]) {
    let requests = 0;
    let result: Awaited<ReturnType<typeof runProcess>> | undefined;
    await withServer((_request, response) => {
      requests += 1;
      response.end(SECRETS_BODY);
    }, async (port) => {
      result = await runProcess([command, "--set", "prod", ...rest], {
        SECFN_ENDPOINT: `http://127.0.0.1:${port}/secfn`,
        NODE_DEBUG: value,
      }, nodeOptions);
    });
    return { ...result!, requests };
  }

  it.each(["net", "http", "child_process", "*", "unknown-name", ""].flatMap((value) =>
    commands.map(([command, rest]) => ({ value, command, rest }))))(
    "refuses to start env $command with NODE_DEBUG set to '$value'",
    async ({ value, command, rest }) => {
      const { code, stdout, stderr, requests } = await runWithNodeDebug(value, command, rest);

      expect(code).toBe(1);
      expect(stderr).toContain("Clear NODE_DEBUG");
      expect(requests).toBe(0);
      expect(stdout).toBe("");
      expect(stderr).not.toMatch(/example-api-key|test-password/);
    },
  );

  it.each(["http", "child_process"].flatMap((value) =>
    commands.map(([command, rest]) => ({ value, command, rest }))))(
    "refuses to start env $command when Node itself started with NODE_DEBUG=$value",
    async ({ value, command, rest }) => {
      const clear = ["--import", "data:text/javascript,delete process.env.NODE_DEBUG"];
      const { code, stdout, stderr, requests } = await runWithNodeDebug(value, command, rest, clear);

      expect({ code, stdout, requests }).toEqual({ code: 1, stdout: "", requests: 0 });
      expect(stderr).toContain("Clear NODE_DEBUG");
    },
  );

  it.each(commands)("runs env %s when NODE_DEBUG is not set", async (command, rest) => {
    const { code, stdout, stderr, requests } = await runWithNodeDebug(undefined, command, rest);

    expect({ code, stderr, requests }).toEqual({ code: 0, stderr: "", requests: 1 });
    expect(stdout.trim()).toBe(command === "pull" ? "SERVICE_PASSWORD=test-password" : "child started");
  });
});

describe("redirects", () => {
  it.each([302, 307])("refuses a %i for both commands without requesting its target", async (status) => {
    vi.unstubAllGlobals();
    const requested: string[] = [];
    await withServer((request, response) => {
      requested.push(request.url ?? "");
      if (request.url?.startsWith("/secfn/")) {
        // Only the headers are sent: the redirect is refused without waiting for a body.
        response.writeHead(status, { location: "/elsewhere" });
        response.flushHeaders();
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(SECRETS_BODY);
      }
    }, async (port) => {
      vi.stubEnv("SECFN_ENDPOINT", `http://127.0.0.1:${port}/secfn`);

      const refusal = new Error(`The SecFn server answered with a redirect (${status}), which is not followed`);
      await expect(pull()).rejects.toThrow(refusal);
      await expect(runSecFnCli(["env", "run", "--set", "prod", "--", process.execPath, "-e", ""])).rejects.toThrow(refusal);

      expect(requested).toEqual(Array(2).fill(RESOLVE_PATH));
      expect(console.log).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });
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
    // Set directly: on Windows this is the variable stubbed in beforeEach, and a second stub would save the stubbed value as the original.
    process.env.SecFn_Api_Key = "example-api-key";
    try {
      await asPlatform("win32", () => expectChildEnv({ SecFn_Api_Key: null }));
    } finally {
      delete process.env.SecFn_Api_Key;
    }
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

  it("names the addresses to write instead of localhost", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

    expect(readme).toContain("`http://localhost` is refused");
    expect(readme).toContain("http://127.0.0.1:<port>");
    expect(readme).toContain("http://[::1]:<port>");
  });
});
