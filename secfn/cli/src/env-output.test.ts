import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, readdirSync, renameSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSecFnCli } from "./run.js";

// Real file operations, wrapped so a test can observe them or make one fail.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open), writeFile: vi.fn(actual.writeFile) };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

// `promisify(execFile)` uses this function, so it is the one to observe.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(actual.execFile.bind(null), {
    [promisify.custom]: vi.fn(Reflect.get(actual.execFile, promisify.custom)),
  });
  return { ...actual, execFile };
});

const PULLED = "SERVICE_PASSWORD=test-password";

let dir: string;
let output: string;

const pull = (...args: string[]) => runSecFnCli(["env", "pull", "--set", "prod", ...args]);

/** The pull's own listeners for `signal`: the test runner may have others, given in `before`. */
const addedListeners = (signal: NodeJS.Signals, before: NodeJS.SignalsListener[]) =>
  process.listeners(signal).filter((listener) => !before.includes(listener));

/** Runs `action` while the process reports `platform` as its own. */
async function onPlatform(platform: NodeJS.Platform, action: () => Promise<void>): Promise<void> {
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...real, value: platform });
  try {
    await action();
  } finally {
    Object.defineProperty(process, "platform", real);
  }
}

/** Calls `action` once the last check of the destination has read it, just before the pull goes on. */
async function atLastCheck(action: () => void): Promise<void> {
  const { lstat: realLstat } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const lastCheck = (async (path: string) => {
    try {
      return await realLstat(path);
    } finally {
      action();
    }
  }) as typeof lstat;
  vi.mocked(lstat).mockImplementationOnce(realLstat).mockImplementationOnce(lastCheck);
}

/** Starts a pull that stops with part of the secrets written; `finish` lets it go on. */
async function pullPausedMidWrite() {
  const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let finish!: () => void;
  const paused = new Promise<void>((done) => { finish = done; });
  let result!: Promise<unknown>;
  await new Promise<void>((midWrite, fail) => {
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        await handle.write("SERVICE_");
        midWrite();
        await paused;
        await handle.write(PULLED.slice("SERVICE_".length));
      });
      return handle;
    });
    result = pull("--output", output).catch((error: unknown) => { fail(error); return error; });
  });
  return { finish, result };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "secfn-env-"));
  output = join(dir, ".env");
  vi.stubEnv("SECFN_ENDPOINT", "https://app.test/secfn");
  vi.stubEnv("SECFN_API_KEY", "example-api-key");
  vi.stubEnv("SECFN_ENVIRONMENT", undefined);
  vi.stubEnv("NODE_DEBUG", undefined);
  vi.stubGlobal("fetch", async () =>
    Response.json({ ok: true, data: { name: "prod", secrets: { SERVICE_PASSWORD: "test-password" } } }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("env pull --output", () => {
  it("creates an owner-only file", async () => {
    vi.mocked(open).mockClear();

    await pull("--output", output);

    // The mode at creation: a later change would leave the file open to others for a moment.
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(".secfn-"), "wx", 0o600);
    expect(await readFile(output, "utf8")).toBe(PULLED);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("replaces a world-readable file with an owner-only one", async () => {
    await writeFile(output, "OLD=1");
    await chmod(output, 0o644);
    // A reader that opened the old file must not see the new contents.
    const reader = await open(output, "r");
    try {
      await pull("--output", output);

      expect(await reader.readFile("utf8")).toBe("OLD=1");
    } finally {
      await reader.close();
    }
    expect(await readFile(output, "utf8")).toBe(PULLED);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it.each(["existing", "missing"])("refuses a symlink (%s target)", async (kind) => {
    const target = join(dir, "target");
    if (kind === "existing") await writeFile(target, "OLD=1");
    await symlink(target, output);

    await expect(pull("--output", output)).rejects.toThrow(/not a regular file/);

    expect(await readlink(output)).toBe(target);
    expect((await readdir(dir)).sort()).toEqual(kind === "existing" ? [".env", "target"] : [".env"]);
    if (kind === "existing") expect(await readFile(target, "utf8")).toBe("OLD=1");
  });

  it("refuses a directory", async () => {
    await mkdir(output);

    await expect(pull("--output", output)).rejects.toThrow(/not a regular file/);

    expect((await lstat(output)).isDirectory()).toBe(true);
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("refuses a special file", async () => {
    const server = createServer();
    await new Promise<void>((done, fail) => server.once("error", fail).listen(output, done));
    try {
      await expect(pull("--output", output)).rejects.toThrow(/not a regular file/);

      expect((await lstat(output)).isSocket()).toBe(true);
      expect(await readdir(dir)).toEqual([".env"]);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("keeps the old file and removes the temporary one when the write fails part-way", async () => {
    await writeFile(output, "OLD=1");
    const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        await handle.write("SERVICE_");
        throw new Error("disk full");
      });
      return handle;
    });

    await expect(pull("--output", output)).rejects.toThrow("disk full");

    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("refuses a drive that does not keep the owner-only mode", async () => {
    await writeFile(output, "OLD=1");
    const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const written = vi.fn();
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realChmod = handle.chmod.bind(handle);
      vi.spyOn(handle, "chmod").mockImplementationOnce(() => realChmod(0o604));
      vi.spyOn(handle, "writeFile").mockImplementation(written);
      return handle;
    });

    await expect(pull("--output", output)).rejects.toThrow(/do not keep the owner-only mode/);

    expect(written).not.toHaveBeenCalled();
    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("keeps the old file and removes the temporary one when the rename fails", async () => {
    await writeFile(output, "OLD=1");
    vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error("rename failed"); });

    await expect(pull("--output", output)).rejects.toThrow("rename failed");

    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("refuses a destination that becomes a symlink during the write", async () => {
    const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      await symlink("elsewhere", output);
      return realOpen(...args);
    });

    await expect(pull("--output", output)).rejects.toThrow(/not a regular file/);

    expect(await readlink(output)).toBe("elsewhere");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("creates an owner-only file whatever the umask", async () => {
    const previous = process.umask(0o777);
    try {
      await pull("--output", output);
    } finally {
      process.umask(previous);
    }

    expect((await stat(output)).mode & 0o777).toBe(0o600);
    expect(await readFile(output, "utf8")).toBe(PULLED);
  });

  it.each(["existing", "missing"])("refuses a path with a trailing slash (%s file)", async (kind) => {
    if (kind === "existing") await writeFile(output, "OLD=1");

    await expect(pull("--output", `${output}/`)).rejects.toThrow(/ENOTDIR|not a regular file/);

    expect(await readdir(dir)).toEqual(kind === "existing" ? [".env"] : []);
    if (kind === "existing") expect(await readFile(output, "utf8")).toBe("OLD=1");
  });

  it("follows a symlinked folder before a parent component", async () => {
    await mkdir(join(dir, "real", "inner"), { recursive: true });
    await symlink(join("real", "inner"), join(dir, "link"));
    await writeFile(output, "OLD=1");

    await pull("--output", `${dir}/link/../.env`);

    expect(await readFile(join(dir, "real", ".env"), "utf8")).toBe(PULLED);
    expect(await readFile(output, "utf8")).toBe("OLD=1");
  });

  it.each(["succeeds", "fails"])("stays in the first folder when a parent symlink changes during a write that %s", async (outcome) => {
    await mkdir(join(dir, "first"));
    await mkdir(join(dir, "second"));
    await symlink("first", join(dir, "current"));
    output = join(dir, "current", ".env");
    await writeFile(output, "OLD=1");
    if (outcome === "fails") vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error("rename failed"); });
    const { finish, result } = await pullPausedMidWrite();
    await rm(join(dir, "current"));
    await symlink("second", join(dir, "current"));
    finish();

    if (outcome === "fails") expect(await result).toMatchObject({ message: "rename failed" });
    else expect(await result).toBeUndefined();
    expect(await readFile(join(dir, "first", ".env"), "utf8")).toBe(outcome === "fails" ? "OLD=1" : PULLED);
    expect(await readdir(join(dir, "first"))).toEqual([".env"]);
    expect(await readdir(join(dir, "second"))).toEqual([]);
  });

  it("writes straight into the destination on Windows", async () => {
    await writeFile(output, "OLD=1");
    vi.mocked(writeFile).mockClear();
    vi.mocked(open).mockClear();
    vi.mocked(renameSync).mockClear();
    // The path has to reach `writeFile` as it was given.
    const given = `${dir}/./.env`;

    await onPlatform("win32", () => pull("--output", given));

    expect(vi.mocked(writeFile).mock.calls).toEqual([[given, PULLED, { mode: 0o600 }]]);
    expect(open).not.toHaveBeenCalled();
    expect(renameSync).not.toHaveBeenCalled();
    expect(await readFile(output, "utf8")).toBe(PULLED);
    expect(await readdir(dir)).toEqual([".env"]);
  });

  describe("with a relative path, when the host program changes the working directory", () => {
    const start = process.cwd();
    let elsewhere: string;

    beforeEach(async () => {
      elsewhere = await mkdtemp(join(tmpdir(), "secfn-elsewhere-"));
      await mkdir(join(dir, "real", "inner"), { recursive: true });
      await symlink(join("real", "inner"), join(dir, "link"));
      process.chdir(dir);
    });

    afterEach(async () => {
      process.chdir(start);
      await rm(elsewhere, { recursive: true, force: true });
    });

    // `link/..` is the folder `real`, so a normalised path would name another file.
    it.each([
      [".env", "."],
      ["link/../.env", "real"],
    ])("replaces %s in the first folder after a change during the write", async (path, folder) => {
      output = path;
      const { finish, result } = await pullPausedMidWrite();
      process.chdir(elsewhere);
      finish();

      expect(await result).toBeUndefined();
      expect((await readdir(join(dir, folder))).filter((name) => name.startsWith("."))).toEqual([".env"]);
      expect(await readdir(elsewhere)).toEqual([]);
    });

    it("removes the temporary file from the first folder when the pull fails", async () => {
      output = ".env";
      await writeFile(output, "OLD=1");
      vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error("rename failed"); });
      const { finish, result } = await pullPausedMidWrite();
      process.chdir(elsewhere);
      finish();

      expect(await result).toMatchObject({ message: "rename failed" });
      expect(await readFile(join(dir, ".env"), "utf8")).toBe("OLD=1");
      expect((await readdir(dir)).sort()).toEqual([".env", "link", "real"]);
      expect(await readdir(elsewhere)).toEqual([]);
    });

    it("writes to the first folder after a change during the request", async () => {
      vi.stubGlobal("fetch", async () => {
        process.chdir(elsewhere);
        return Response.json({ ok: true, data: { name: "prod", secrets: { SERVICE_PASSWORD: "test-password" } } });
      });

      await pull("--output", ".env");

      expect(await readFile(join(dir, ".env"), "utf8")).toBe(PULLED);
      expect(await readdir(elsewhere)).toEqual([]);
    });
  });

  it.runIf(process.platform === "darwin")("refuses a folder whose access rules new files inherit", async () => {
    await writeFile(output, "OLD=1");
    execFileSync("/bin/chmod", ["+a", "everyone allow read,file_inherit", dir]);

    await expect(pull("--output", output)).rejects.toThrow(/inherit access rules/);

    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("does not hand the API key to the access rule check", async () => {
    const inspect = vi.mocked(Reflect.get(execFile, promisify.custom) as (...args: unknown[]) => unknown);
    inspect.mockClear();
    inspect.mockResolvedValueOnce({ stdout: "-rw-------  1 user  group  0 Jan  1 00:00 file\n", stderr: "" });

    await onPlatform("darwin", () => pull("--output", output));

    expect(inspect).toHaveBeenCalledOnce();
    // Without `env` the child would inherit the whole environment.
    expect(inspect.mock.calls[0]?.[2]).toMatchObject({ env: {} });
    expect(JSON.stringify(inspect.mock.calls[0])).not.toContain("example-api-key");
    expect(await readFile(output, "utf8")).toBe(PULLED);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("removes the temporary file when %s interrupts the write", async (signal) => {
    await writeFile(output, "OLD=1");
    const before = process.listeners(signal);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const { finish, result } = await pullPausedMidWrite();
    expect(await readdir(dir)).toHaveLength(2);

    const added = addedListeners(signal, before);
    expect(added).toHaveLength(1);
    vi.spyOn(process, "listenerCount").mockReturnValue(0);
    added[0]!(signal);

    expect(await readdir(dir)).toEqual([".env"]);
    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, signal);
    finish();
    await result;
    expect(process.listeners(signal)).toEqual(before);
  });

  it("leaves the exit to a host program that handles the signal, and keeps the old file", async () => {
    await writeFile(output, "OLD=1");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const host = vi.fn();
    process.on("SIGHUP", host);
    try {
      const { finish, result } = await pullPausedMidWrite();
      process.emit("SIGHUP", "SIGHUP");
      finish();

      expect(await result).toMatchObject({ message: "Writing secrets was interrupted by SIGHUP" });
    } finally {
      process.off("SIGHUP", host);
    }
    expect(host).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it.each([
    ["before", "a host program"],
    ["after", "a host program"],
    ["before", "nothing else"],
    ["after", "nothing else"],
  ])("cancels when a signal arrives just %s the temporary file is created and %s handles it", async (when, handler) => {
    await writeFile(output, "OLD=1");
    const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const before = process.listeners("SIGHUP");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.spyOn(process, "listenerCount").mockReturnValue(handler === "nothing else" ? 0 : 1);
    const written = vi.fn();
    const interrupt = () => {
      const added = addedListeners("SIGHUP", before);
      expect(added).toHaveLength(1);
      added[0]!("SIGHUP");
      // The pending open can still create a file, so the exit has to wait.
      expect(kill).not.toHaveBeenCalled();
    };
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      if (when === "before") interrupt();
      const handle = await realOpen(...args);
      vi.spyOn(handle, "writeFile").mockImplementation(written);
      if (when === "after") interrupt();
      return handle;
    });
    kill.mockImplementation(() => {
      expect(readdirSync(dir)).toEqual([".env"]);
      return true;
    });

    await expect(pull("--output", output)).rejects.toThrow("interrupted by SIGHUP");

    expect(written).not.toHaveBeenCalled();
    expect(kill.mock.calls).toEqual(handler === "nothing else" ? [[process.pid, "SIGHUP"]] : []);
    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
    expect(process.listeners("SIGHUP")).toEqual(before);
  });

  it("does not repeat a signal for a host program that handled it and stopped listening before the file is created", async () => {
    await writeFile(output, "OLD=1");
    const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const host = vi.fn();
    process.on("SIGHUP", host);
    // Only the host counts: the test runner may have listeners of its own.
    vi.spyOn(process, "listenerCount").mockImplementation((name) =>
      process.listeners(name as NodeJS.Signals).filter((listener) => listener === host).length);
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      process.emit("SIGHUP", "SIGHUP");
      process.off("SIGHUP", host);
      return realOpen(...args);
    });

    try {
      await expect(pull("--output", output)).rejects.toThrow("interrupted by SIGHUP");
    } finally {
      process.off("SIGHUP", host);
    }

    expect(host).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it.each([false, true])("keeps an entry it did not create under the temporary name (interrupted: %s)", async (interrupted) => {
    const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const before = process.listeners("SIGHUP");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.spyOn(process, "listenerCount").mockReturnValue(0);
    let taken = "";
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      taken = String(args[0]);
      await writeFile(taken, "OTHER=1");
      if (interrupted) addedListeners("SIGHUP", before)[0]!("SIGHUP");
      return realOpen(...args);
    });

    await expect(pull("--output", output)).rejects.toMatchObject({ code: "EEXIST" });

    expect(await readFile(taken, "utf8")).toBe("OTHER=1");
    expect(await readdir(dir)).toHaveLength(1);
    expect(kill).toHaveBeenCalledTimes(interrupted ? 1 : 0);
  });

  it.each(["a host program", "nothing else"])("keeps the old file when a signal that %s handles arrives at the replacement", async (handler) => {
    await writeFile(output, "OLD=1");
    const before = process.listeners("SIGHUP");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.spyOn(process, "listenerCount").mockReturnValue(handler === "nothing else" ? 0 : 1);
    vi.mocked(renameSync).mockClear();
    await atLastCheck(() => addedListeners("SIGHUP", before)[0]!("SIGHUP"));

    await expect(pull("--output", output)).rejects.toThrow("interrupted by SIGHUP");

    expect(renameSync).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledTimes(handler === "nothing else" ? 1 : 0);
    expect(await readFile(output, "utf8")).toBe("OLD=1");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("lets no signal handler run between the last check and the replacement", async () => {
    await writeFile(output, "OLD=1");
    const before = process.listeners("SIGHUP");
    let next!: Promise<{ contents: string; listening: number }>;
    // Node runs signal handlers as events, so the first event after the last check is the earliest one.
    await atLastCheck(() => {
      next = new Promise((seen) => setImmediate(() => seen({
        contents: readFileSync(output, "utf8"),
        listening: addedListeners("SIGHUP", before).length,
      })));
    });

    await pull("--output", output);

    expect(await next).toEqual({ contents: PULLED, listening: 0 });
  });

  it("names the known limit in the README", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

    expect(readme).toMatch(/Known limit: .*between the last check and the replacement is replaced/);
  });

  it("says in the README what holds on Windows", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

    expect(readme).toMatch(/On Windows .* a new file gets the access rules of its folder, and an existing file keeps its own/);
    expect(readme).toMatch(/A failed save can damage the old file\. Save only to a folder that other users cannot read/);
  });

  it("names the signals that remove the temporary file in the README", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

    expect(readme).toMatch(/`SIGINT` \(Ctrl-C\), `SIGTERM` or `SIGHUP` interrupts it, .* the temporary file is removed/);
    expect(readme).toMatch(/such as `SIGQUIT`, `SIGKILL` or a crash, can leave an owner-only/);
  });

  it("stops listening for signals after a pull", async () => {
    const before = process.listeners("SIGINT");

    await pull("--output", output);

    expect(process.listeners("SIGINT")).toEqual(before);
  });

  it("leaves one complete file after two pulls to the same path", async () => {
    await Promise.all([pull("--output", output), pull("--output", output)]);

    expect(await readFile(output, "utf8")).toBe(PULLED);
    expect(await readdir(dir)).toEqual([".env"]);
  });
});
