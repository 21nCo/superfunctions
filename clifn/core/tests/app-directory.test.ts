// The no-follow directory check in each caller of the shared helper (CLI-67). The credential store's own cases are in
// credential-directory.test.ts, the helper's in app-directory.done.mjs.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCliAuth } from "../src/auth/index.js";
import { CliAuthError } from "../src/auth/oauth.js";
import { withSessionLock } from "../src/auth/session-lock.js";
import { createProjectConfig, InvalidConfigError } from "../src/config.js";
import { createCredentialStore } from "../src/credentials.js";
import { ensureAppDir, resolveAppPaths } from "../src/paths.js";
import { settleCacheWrites } from "../src/update-check-cache.js";
import { startUpdateCheck, type UpdateCheckFetch } from "../src/update-check.js";

/** When set, `mkdir` of this path fails with this code, as Windows reports EPERM for a drive root. */
const mkdirFailure = vi.hoisted(() => {
  const failure = { path: "", code: "" };
  return Object.assign(failure, {
    check(path: unknown): void {
      if (path === failure.path) throw Object.assign(new Error(`${failure.code}: test failure`), { code: failure.code });
    },
  });
});
/** The synchronous directory calls made, which would block a command running beside them. */
const syncCalls = vi.hoisted((): unknown[] => []);
/** The files read with `readFile` from `node:fs/promises`, as the update check reads its cache. */
const asyncReads = vi.hoisted((): unknown[] => []);
/** The paths whose `lstat` from `node:fs/promises` has finished, as the update check looks at its directory. */
const asyncLooks = vi.hoisted((): unknown[] => []);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const recorded = <T,>(call: T): T =>
    ((path: unknown, ...rest: unknown[]) => {
      syncCalls.push(path);
      if (call === actual.mkdirSync) mkdirFailure.check(path);
      return (call as (...args: unknown[]) => unknown)(path, ...rest);
    }) as T;
  const mocked = {
    ...actual,
    mkdirSync: recorded(actual.mkdirSync),
    lstatSync: recorded(actual.lstatSync),
    chmodSync: recorded(actual.chmodSync),
  };
  return { ...mocked, default: mocked };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mkdir = (async (path: unknown, ...rest: unknown[]) => {
    mkdirFailure.check(path);
    return (actual.mkdir as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof actual.mkdir;
  const readFile = (async (path: unknown, ...rest: unknown[]) => {
    asyncReads.push(path);
    return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof actual.readFile;
  const lstat = (async (path: unknown, ...rest: unknown[]) => {
    try {
      return await (actual.lstat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    } finally {
      asyncLooks.push(path);
    }
  }) as typeof actual.lstat;
  const mocked = { ...actual, lstat, mkdir, readFile };
  return { ...mocked, default: mocked };
});

// Links use the type "junction", which Windows creates without extra privileges and other systems ignore.
const posix = process.platform !== "win32";
const APP = "my-cli";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clifn-app-directory-"));
});
afterEach(() => {
  mkdirFailure.path = "";
  rmSync(root, { recursive: true, force: true });
});

const appEnv = (base = root) => ({ XDG_CONFIG_HOME: base, APPDATA: base, XDG_STATE_HOME: base, LOCALAPPDATA: base });
const mode = (path: string) => statSync(path).mode & 0o777;

interface Owner {
  name: string;
  /** Prepares `<base>/my-cli` through the owner. */
  use(base: string): Promise<unknown>;
  linked: object;
  occupied: object;
}

const owners: Owner[] = [
  {
    name: "ensureAppDir",
    use: (base) => ensureAppDir(`${base}/${APP}`),
    linked: { code: "CLIFN_APP_DIR_SYMLINK", message: expect.stringContaining("symbolic link") },
    occupied: { code: "ENOTDIR" },
  },
  {
    name: "session lock",
    use: (base) => withSessionLock(`${base}/${APP}/credentials.oauth.lock`, async () => "done"),
    linked: { name: "CliAuthError", code: "credential_directory_symlink" },
    occupied: { name: "CliAuthError", code: "credential_store_error" },
  },
  {
    name: "{ appName } config",
    use: async (base) => createProjectConfig({ appName: APP, env: appEnv(base) }).write({ theme: "dark" }),
    linked: { name: "InvalidConfigError", code: "CLIFN_INVALID_CONFIG", message: expect.stringContaining("symbolic link") },
    occupied: { code: "ENOTDIR" },
  },
];

describe.each(owners)("$name directory", ({ use, linked, occupied }) => {
  it("rejects a link to a directory and creates nothing in the target", async () => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(root, APP), "junction");

    await expect(use(root)).rejects.toMatchObject(linked);
    expect(readdirSync(target)).toEqual([]);
    expect(lstatSync(join(root, APP)).isSymbolicLink()).toBe(true);
  });

  it("rejects a dangling link without creating its target", async () => {
    symlinkSync(join(root, "missing"), join(root, APP), "junction");

    await expect(use(root)).rejects.toMatchObject(linked);
    expect(existsSync(join(root, "missing"))).toBe(false);
  });

  it("accepts a missing directory spelled with // and /./, creating it with mode 0700", async () => {
    await use(`${root}//nested/./base/`);

    const directory = join(root, "nested", "base", APP);
    expect(lstatSync(directory).isDirectory()).toBe(true);
    if (posix) expect(mode(directory)).toBe(0o700);
  });

  it("rejects a file at the path and keeps it", async () => {
    writeFileSync(join(root, APP), "test-content");

    await expect(use(root)).rejects.toMatchObject(occupied);
    expect(readFileSync(join(root, APP), "utf8")).toBe("test-content");
  });

  it.runIf(posix)("keeps the mode of an existing directory", async () => {
    mkdirSync(join(root, APP));
    chmodSync(join(root, APP), 0o750);

    await use(root);
    expect(mode(join(root, APP))).toBe(0o750);
  });

  it("accepts an existing directory when mkdir reports EPERM, as for a Windows drive root", async () => {
    const directory = join(root, APP);
    mkdirSync(directory);
    Object.assign(mkdirFailure, { path: directory, code: "EPERM" });

    await use(root);
    expect(lstatSync(directory).isDirectory()).toBe(true);
  });
});

describe("path spellings that would resolve the link", () => {
  it.each(["/", "/.", "//./"])("ensureAppDir rejects a link followed by %j", async (suffix) => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(root, APP), "junction");

    await expect(ensureAppDir(join(root, APP) + suffix)).rejects.toMatchObject({ code: "CLIFN_APP_DIR_SYMLINK" });
  });

  it.each(["//", "/./"])("the session lock rejects a linked directory spelled with %j before the lock name", async (spelling) => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(root, APP), "junction");
    const operation = vi.fn(async () => undefined);

    const locked = withSessionLock(`${join(root, APP)}${spelling}credentials.oauth.lock`, operation);
    await expect(locked).rejects.toBeInstanceOf(CliAuthError);
    await expect(locked).rejects.toMatchObject({ code: "credential_directory_symlink" });
    expect(operation).not.toHaveBeenCalled();
    expect(readdirSync(target)).toEqual([]);
  });
});

describe("login with a linked credential directory", () => {
  it.each(["browser", "device"] as const)("rejects the %s flow before the profile, the issuer and the user", async (flow) => {
    const target = join(root, "elsewhere");
    // Read through the link, this profile would give `credential_profile_conflict`.
    createCredentialStore(join(target, "credentials")).setProfile("clifn-oauth", {
      backend: "https://example.test",
      key: "test-api-key",
    });
    symlinkSync(target, join(root, APP), "junction");
    const contacts = { fetch: vi.fn<typeof fetch>(), promptDevice: vi.fn(), openBrowser: vi.fn() };
    const auth = createCliAuth({ appName: APP, paths: { env: appEnv() }, keychain: false, ...contacts });

    await expect(
      auth.login({ issuer: "https://issuer.example.test", clientId: "test-client", scopes: ["test:read"], flow }),
    ).rejects.toMatchObject({ name: "CliAuthError", code: "credential_directory_symlink" });
    for (const contact of Object.values(contacts)) expect(contact).not.toHaveBeenCalled();
    expect(readdirSync(target)).toEqual(["credentials"]);
  });
});

describe("{ appName, fileName } subdirectories", () => {
  const store = () => createProjectConfig({ appName: APP, env: appEnv(), fileName: "profiles/team/dev.json" });

  it("creates each directory with mode 0700", () => {
    store().set("theme", "dark");

    expect(store().read()).toEqual({ theme: "dark" });
    if (posix) {
      for (const path of [APP, join(APP, "profiles"), join(APP, "profiles", "team")]) expect(mode(join(root, path))).toBe(0o700);
    }
  });

  it.each([APP, join(APP, "profiles"), join(APP, "profiles", "team")])("rejects a link at %s", (linkedPath) => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    mkdirSync(dirname(join(root, linkedPath)), { recursive: true });
    symlinkSync(target, join(root, linkedPath), "junction");

    expect(() => store().write({ theme: "dark" })).toThrow(InvalidConfigError);
    expect(() => store().set("theme", "dark")).toThrow(InvalidConfigError);
    expect(readdirSync(target)).toEqual([]);
  });

  it.runIf(posix && process.getuid?.() !== 0).each([APP, join(APP, "profiles")])(
    "rejects a link at %s whose target cannot be entered",
    (linkedPath) => {
      const target = join(root, "elsewhere");
      mkdirSync(target);
      mkdirSync(dirname(join(root, linkedPath)), { recursive: true });
      symlinkSync(target, join(root, linkedPath), "junction");
      chmodSync(target, 0o000);
      try {
        expect(() => store().write({ theme: "dark" })).toThrow(InvalidConfigError);
        expect(() => store().set("theme", "dark")).toThrow(InvalidConfigError);
      } finally {
        chmodSync(target, 0o700);
      }
    },
  );

  it("leaves a project-local file's linked directory accepted", () => {
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, "project"), "junction");
    createProjectConfig({ cwd: join(root, "project"), fileName: "local.json" }).write({ ok: true });

    expect(JSON.parse(readFileSync(join(root, "elsewhere", "local.json"), "utf8"))).toEqual({ ok: true });
  });
});

describe("cooperating callers", () => {
  it("ensureAppDir makes no synchronous filesystem call", async () => {
    syncCalls.length = 0;
    await ensureAppDir(join(root, "a", APP));
    await ensureAppDir(join(root, "a", APP));
    expect(syncCalls).toEqual([]);
  });

  it("lets two concurrent ensureAppDir calls create the same directory", async () => {
    const directory = join(root, "a", APP);
    await expect(Promise.all([ensureAppDir(directory), ensureAppDir(directory)])).resolves.toEqual([directory, directory]);
  });

  it("lets two processes take the session lock in a missing directory", async ({ onTestFinished }) => {
    const directory = join(root, "shared", APP);
    const source = fileURLToPath(new URL("../src/auth/session-lock.ts", import.meta.url));
    // Both load the module first and start together, so they race to create the directory.
    const script = `
      import { createJiti } from "jiti";
      const [source, path] = process.argv.slice(1);
      const { withSessionLock } = await createJiti(source, { fsCache: false }).import(source);
      process.once("message", async () => {
        process.exitCode = (await withSessionLock(path, async () => "done")) === "done" ? 0 : 1;
        process.disconnect();
      });
      process.send("ready");
    `;
    const children = [1, 2].map(() => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, source, join(directory, "credentials.oauth.lock")],
        { env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "ignore", "pipe", "ipc"] },
      );
      let stderr = "";
      child.stderr?.on("data", (chunk) => (stderr += chunk));
      const closed = new Promise<{ code: number | null; stderr: string }>((resolve) => {
        child.on("close", (code) => resolve({ code, stderr }));
      });
      const ready = new Promise<void>((resolve) => child.once("message", () => resolve()));
      return { child, closed, ready };
    });
    // Runs after a timeout too, so no worker outlives the test.
    onTestFinished(async () => {
      for (const { child } of children) child.kill();
      await Promise.all(children.map(({ closed }) => closed));
    });
    await Promise.all(children.map(({ ready, closed }) => Promise.race([ready, closed])));
    for (const { child } of children) if (child.connected) child.send("go");

    for (const { closed } of children) expect(await closed).toEqual({ code: 0, stderr: "" });
    expect(readdirSync(directory)).toEqual([]);
    if (posix) expect(mode(directory)).toBe(0o700);
  }, 30_000);
});

describe("update check with a linked state directory", () => {
  const now = Date.UTC(2026, 10, 1);
  const tty = { isTTY: true };

  async function run(timeoutMs?: number) {
    asyncReads.length = 0;
    asyncLooks.length = 0;
    const fetch = vi.fn<UpdateCheckFetch>(async () => new Response(JSON.stringify({ latest: "1.3.0" })));
    const notice = await startUpdateCheck({
      name: APP, currentVersion: "1.2.0", appName: APP, env: appEnv(), fetch, now: () => now, timeoutMs,
      terminal: { stdin: tty, stdout: tty, stderr: tty },
    }).notice();
    await settleCacheWrites();
    // With no time left, notice() answers before the check has looked at the directory: wait for that look, then for the
    // steps that follow it without any further I/O.
    await vi.waitFor(() => expect(asyncLooks).toContain(resolveAppPaths(APP, { env: appEnv() }).state));
    await new Promise((resolve) => setImmediate(resolve));
    return { notice, requests: fetch.mock.calls.length, reads: asyncReads.length };
  }

  it.each(["linked", "dangling"])("skips a %s cache directory and still gives the notice", async (kind) => {
    const target = join(root, "elsewhere");
    const state = resolveAppPaths(APP, { env: appEnv() }).state;
    mkdirSync(dirname(state), { recursive: true });
    symlinkSync(target, state, "junction");
    // A recent entry that would answer the check without a request if it were read through the link.
    const cached = JSON.stringify({ checkedAt: now, latest: "1.2.0" });
    if (kind === "linked") {
      mkdirSync(target);
      writeFileSync(join(target, "update-check.json"), cached);
    }

    expect(await run()).toEqual({ notice: expect.stringContaining("1.2.0 → 1.3.0"), requests: 1, reads: 0 });
    if (kind === "linked") {
      expect(readdirSync(target)).toEqual(["update-check.json"]);
      expect(readFileSync(join(target, "update-check.json"), "utf8")).toBe(cached);
    } else {
      expect(existsSync(target)).toBe(false);
    }
  });

  it("starts no request once the deadline has passed", async () => {
    const target = join(root, "elsewhere");
    const state = resolveAppPaths(APP, { env: appEnv() }).state;
    mkdirSync(target);
    mkdirSync(dirname(state), { recursive: true });
    symlinkSync(target, state, "junction");

    expect(await run(0)).toEqual({ notice: null, requests: 0, reads: 0 });
  });

  it("reads and writes the cache of a real directory", async () => {
    const { reads } = await run();

    expect(reads).toBeGreaterThan(0);
    expect(existsSync(join(resolveAppPaths(APP, { env: appEnv() }).state, "update-check.json"))).toBe(true);
  });
});
