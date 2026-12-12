// Final-symlink hardening of the scaffold and project config writers (CLI-24). The fixtures create symbolic
// links; a Windows runner needs Developer Mode or the SeCreateSymbolicLinkPrivilege right for `symlinkSync`.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProjectConfig, InvalidConfigError, type ProjectConfigStore } from "../src/config.js";
import { createScaffold, type FileExistsBehavior } from "../src/scaffold.js";

const hooks = vi.hoisted(() => {
  // Runs once, right after the writer's own lstat of `path`, to replace the entry before the write.
  const lstat = { path: "", run: undefined as undefined | (() => void) };
  function wrapLstat<T extends (...args: never[]) => unknown>(original: T): T {
    return ((...args: Parameters<T>) => {
      const result = original(...args);
      const run = lstat.run;
      if (run !== undefined && String(args[0]) === lstat.path) {
        lstat.run = undefined;
        run();
      }
      return result;
    }) as T;
  }
  return { lstat, wrapLstat };
});
const lstatHook = hooks.lstat;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, lstatSync: hooks.wrapLstat(actual.lstatSync) };
});

const OUTSIDE = '{"outside":true}\n';
const roots: string[] = [];

interface Fixture {
  project: string;
  outsideFile: string;
}

function fixture(): Fixture {
  const project = mkdtempSync(join(tmpdir(), "clifn-final-link-"));
  const outside = mkdtempSync(join(tmpdir(), "clifn-final-link-outside-"));
  roots.push(project, outside);
  return { project, outsideFile: join(outside, "target.json") };
}

/** An `existing` link points at a disposable file outside the project; a `dangling` one at a path that is not there. */
function plantLink(fx: Fixture, linkPath: string, kind: "existing" | "dangling"): void {
  if (kind === "existing") writeFileSync(fx.outsideFile, OUTSIDE, "utf8");
  symlinkSync(fx.outsideFile, linkPath);
}

function expectOutsideUntouched(fx: Fixture, kind: "existing" | "dangling"): void {
  if (kind === "existing") expect(readFileSync(fx.outsideFile, "utf8")).toBe(OUTSIDE);
  else expect(existsSync(fx.outsideFile)).toBe(false);
}

function expectLinkKept(fx: Fixture, linkPath: string): void {
  expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  expect(readlinkSync(linkPath)).toBe(fx.outsideFile);
}

/** A project with a config store at `conduct.config.json`, optionally seeded with a regular file. */
function configFixture(seed?: { content: string; mode: number }) {
  const fx = fixture();
  const configPath = join(fx.project, "conduct.config.json");
  if (seed !== undefined) seedFile(configPath, seed.content, seed.mode);
  return { fx, configPath, store: createProjectConfig(configPath) };
}

/** Sets the mode explicitly, so it does not depend on the umask. */
function seedFile(filePath: string, content: string, mode: number): void {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, mode);
}

function writeVia(store: ProjectConfigStore, method: "write" | "set"): void {
  if (method === "write") store.write({ profile: "x" });
  else store.set("profile", "x");
}

// Exact permission bits and unwritable files or directories are POSIX behaviour, and root bypasses them.
const posixPermissions = process.platform !== "win32" && process.getuid?.() !== 0;

afterEach(() => {
  lstatHook.run = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== "win32").each([
  ["filesystem writes denied", true, false, "write", "ERR_ACCESS_DENIED"],
  ["native addons denied", false, true, "write", "ERR_DLOPEN_DISABLED"],
  ["both permissions granted", true, true, "write", undefined],
  ["rollback at the granted path", true, true, "rollback", undefined],
  ["rollback after a move outside the write grant", true, true, "move", "ERR_ACCESS_DENIED"],
] as const)("enforces Node permissions for the shared Windows writer: %s", async (_, addons, writes, action, errorCode) => {
  const { project } = fixture();
  const target = join(realpathSync(project), "config.json");
  const moved = join(project, "moved.json");
  const permissions = ["--permission", "--allow-fs-read=*"];
  if (addons) permissions.push("--allow-addons");
  if (writes) permissions.push(`--allow-fs-write=${target}`);
  const moduleUrl = new URL("../src/windows-file.mjs", import.meta.url).href;
  const script = `import { openWindowsFile } from ${JSON.stringify(moduleUrl)};
    const file = openWindowsFile(process.argv[1], "create");
    try {
      file.write(Buffer.from("test-content"));
      if (process.argv[2] === "move") {
        process.stdout.write("1");
        for await (const _ of process.stdin) {}
      }
      if (process.argv[2] !== "write") file.rollback();
    } finally { file.close(); }`;
  const child = spawn(process.execPath, [...permissions, "--input-type=module", "-e", script, target, action], {
    signal: AbortSignal.timeout(10_000),
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const movedWhenReady = async () => {
    for await (const _ of child.stdout) {
      try { renameSync(target, moved); }
      finally { child.stdin.end(); }
    }
  };
  const [[status]] = await Promise.all([once(child, "close"), movedWhenReady()]);
  expect(status, stderr).toBe(errorCode === undefined ? 0 : 1);
  if (errorCode !== undefined || action === "rollback") {
    if (errorCode !== undefined) expect(stderr).toContain(errorCode);
    expect(existsSync(target)).toBe(false);
  }
  if (action === "move") expect(readFileSync(moved, "utf8")).toBe("test-content");
  else if (action === "write" && errorCode === undefined) expect(readFileSync(target, "utf8")).toBe("test-content");
}, 15_000);

describe("scaffold write-file with a final symbolic link", () => {
  it.each<[string, "existing" | "dangling", FileExistsBehavior, boolean, { written: string[]; skipped: string[] } | string]>([
    ["an existing link outside the project", "existing", "error", false, "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["an existing link outside the project", "existing", "skip", false, "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["an existing link outside the project", "existing", "overwrite", false, "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["a dangling link", "dangling", "error", false, "CLIFN_SCAFFOLD_EXISTS"],
    ["a dangling link", "dangling", "error", true, "CLIFN_SCAFFOLD_EXISTS"],
    ["a dangling link", "dangling", "skip", false, { written: [], skipped: ["out.json"] }],
    ["a dangling link", "dangling", "overwrite", false, "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["a dangling link", "dangling", "overwrite", true, "CLIFN_SCAFFOLD_INVALID_PATH"],
  ])("handles %s (%s) with ifExists %s, dry run %s, without touching its target", async (_label, kind, ifExists, dryRun, expected) => {
    const fx = fixture();
    const link = join(fx.project, "out.json");
    plantLink(fx, link, kind);

    const result = createScaffold().apply([{ kind: "write-file", path: "out.json", content: "scaffolded\n", ifExists }], {
      cwd: fx.project,
      dryRun,
    });

    if (typeof expected === "string") await expect(result).rejects.toMatchObject({ code: expected });
    else await expect(result).resolves.toEqual(expected);
    expectLinkKept(fx, link);
    expectOutsideUntouched(fx, kind);
  });

  it("does not overwrite a link that points at a file inside the project", async () => {
    const fx = fixture();
    const inside = join(fx.project, "real.txt");
    writeFileSync(inside, "inside\n", "utf8");
    symlinkSync(inside, join(fx.project, "alias.txt"));

    await expect(
      createScaffold().apply([{ kind: "write-file", path: "alias.txt", content: "scaffolded\n", ifExists: "overwrite" }], {
        cwd: fx.project,
      }),
    ).rejects.toMatchObject({ code: "CLIFN_SCAFFOLD_INVALID_PATH" });
    expect(readFileSync(inside, "utf8")).toBe("inside\n");
  });

  it("overwrites a regular file in place, keeping its inode and mode", async () => {
    const fx = fixture();
    const target = join(fx.project, "run.sh");
    seedFile(target, "old\n", 0o755);
    const before = statSync(target);

    await expect(
      createScaffold().apply([{ kind: "write-file", path: "run.sh", content: "new\n", ifExists: "overwrite" }], { cwd: fx.project }),
    ).resolves.toEqual({ written: ["run.sh"], skipped: [] });
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(statSync(target)).toMatchObject({ ino: before.ino, mode: before.mode });
  });

  // Invalid content is rejected before an overwrite opens the file; skip and error report the existing entry first.
  it.each(
    [undefined, 42].flatMap((content) => [
      [content, "overwrite", "a TypeError"],
      [content, "skip", "skipped"],
      [content, "error", "CLIFN_SCAFFOLD_EXISTS"],
    ]) as [unknown, FileExistsBehavior, string][],
  )("handles content %s with ifExists %s on an existing file (%s), keeping its bytes", async (content, ifExists, expected) => {
    const fx = fixture();
    const target = join(fx.project, "keep.txt");
    writeFileSync(target, "keep\n", "utf8");

    const result = createScaffold().apply(
      [{ kind: "write-file", path: "keep.txt", content: content as string, ifExists }],
      { cwd: fx.project },
    );

    if (expected === "a TypeError") await expect(result).rejects.toBeInstanceOf(TypeError);
    else if (expected === "skipped") await expect(result).resolves.toEqual({ written: [], skipped: ["keep.txt"] });
    else await expect(result).rejects.toMatchObject({ code: expected });
    expect(readFileSync(target, "utf8")).toBe("keep\n");
  });
});

describe("project config writes with a final symbolic link", () => {
  it.each<["existing" | "dangling", "write" | "set"]>([
    ["existing", "write"],
    ["existing", "set"],
    ["dangling", "write"],
    ["dangling", "set"],
  ])("rejects a final link (%s) on %s and leaves its target untouched", (kind, method) => {
    const { fx, configPath, store } = configFixture();
    plantLink(fx, configPath, kind);

    expect(() => writeVia(store, method)).toThrow(InvalidConfigError);
    expectLinkKept(fx, configPath);
    expectOutsideUntouched(fx, kind);
  });

  it.skipIf(!posixPermissions)("still refuses to update a read-only config file", () => {
    const { configPath, store } = configFixture({ content: '{"keep":1}\n', mode: 0o444 });

    expect(() => store.set("profile", "x")).toThrow(expect.objectContaining({ code: "EACCES" }));
    expect(readFileSync(configPath, "utf8")).toBe('{"keep":1}\n');
  });

  it.each<["a directory" | "a link to a directory" | "a link to a directory swapped in after the check", "write" | "set"]>([
    ["a directory", "write"],
    ["a link to a directory", "set"],
    ["a link to a directory swapped in after the check", "set"],
  ])("rejects %s at the config path on %s", (entry, method) => {
    const { fx, configPath, store } = configFixture(
      entry === "a link to a directory swapped in after the check" ? { content: "{}\n", mode: 0o644 } : undefined,
    );
    const linkToDirectory = () => {
      if (existsSync(configPath)) rmSync(configPath);
      mkdirSync(fx.outsideFile);
      symlinkSync(fx.outsideFile, configPath);
    };
    if (entry === "a directory") mkdirSync(configPath);
    else if (entry === "a link to a directory") linkToDirectory();
    else Object.assign(lstatHook, { path: configPath, run: linkToDirectory });

    expect(() => writeVia(store, method)).toThrow(InvalidConfigError);
  });

  // Seeds a regular config file, runs `set` through `around` and checks the merged content.
  type ConfigFixture = ReturnType<typeof configFixture>["fx"];
  function setOnSeededConfig(around: (fx: ConfigFixture, set: () => void) => void = (_fx, set) => set()) {
    const { fx, configPath, store } = configFixture({ content: '{"keep":1}\n', mode: 0o600 });
    const before = lstatSync(configPath);
    around(fx, () => store.set("profile", "x"));
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ keep: 1, profile: "x" });
    return { before, after: lstatSync(configPath) };
  }

  it("updates a regular config file in place, keeping its inode and mode", () => {
    const { before, after } = setOnSeededConfig();
    expect(after.isFile()).toBe(true);
    expect(after).toMatchObject({ ino: before.ino, mode: before.mode });
  });

  it.skipIf(!posixPermissions)("updates a writable config file in a directory it cannot write to", () => {
    setOnSeededConfig((fx, set) => {
      chmodSync(fx.project, 0o555);
      try {
        set();
      } finally {
        chmodSync(fx.project, 0o755);
      }
    });
  });
});

type Modules = { createScaffold: typeof createScaffold; createProjectConfig: typeof createProjectConfig };

let modulesWithoutNoFollow: Promise<Modules> | undefined;
/** Fresh POSIX writer modules using only the descriptor and path checks for existing files. */
function loadWithoutNoFollow(): Promise<Modules> {
  modulesWithoutNoFollow ??= (async () => {
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      const constants = { ...actual.constants, O_NOFOLLOW: undefined };
      return { ...actual, constants, lstatSync: hooks.wrapLstat(actual.lstatSync) };
    });
    const [config, scaffold] = await Promise.all([import("../src/config.js"), import("../src/scaffold.js")]);
    return { createScaffold: scaffold.createScaffold, createProjectConfig: config.createProjectConfig };
  })();
  return modulesWithoutNoFollow;
}

const writers: [string, () => Promise<Modules>][] = [["native open", async () => ({ createScaffold, createProjectConfig })]];
if (process.platform !== "win32") writers.push(["POSIX open without O_NOFOLLOW", loadWithoutNoFollow]);
describe.each(writers)("final-entry substitution during the write, %s", (_platform, load) => {
  type Write = (modules: Modules, fx: Fixture, target: string) => Promise<unknown>;
  const scaffoldWrite =
    (ifExists: FileExistsBehavior): Write =>
    (modules, fx) =>
      modules
        .createScaffold()
        .apply([{ kind: "write-file", path: "out.json", content: '{"written":true}\n', ifExists }], { cwd: fx.project });
  const configWrite: Write = async (modules, _fx, target) => modules.createProjectConfig(target).write({ written: true });
  const configSet: Write = async (modules, _fx, target) => modules.createProjectConfig(target).set("written", true);

  // A missing target gets a dangling link; a regular file is moved outside and replaced by a link to it, which an open
  // without O_NOFOLLOW follows to the same file. An "unreadable file" is also made unopenable (mode 0) once moved, so
  // that open fails with EACCES. The writer notices (EEXIST, ELOOP, EACCES, or the path no longer being that file),
  // inspects the entry again and rejects the link it now sees.
  it.each<[string, "missing" | "file" | "unreadable file", Write, string]>([
    ["scaffold error mode", "missing", scaffoldWrite("error"), "CLIFN_SCAFFOLD_EXISTS"],
    ["scaffold overwrite mode", "missing", scaffoldWrite("overwrite"), "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["scaffold overwrite mode", "file", scaffoldWrite("overwrite"), "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["config write", "missing", configWrite, "CLIFN_INVALID_CONFIG"],
    ["config write", "file", configWrite, "CLIFN_INVALID_CONFIG"],
    ["config set", "missing", configSet, "CLIFN_INVALID_CONFIG"],
    ["config set", "file", configSet, "CLIFN_INVALID_CONFIG"],
    ...(posixPermissions
      ? ([
          ["scaffold overwrite mode", "unreadable file", scaffoldWrite("overwrite"), "CLIFN_SCAFFOLD_INVALID_PATH"],
          ["config set", "unreadable file", configSet, "CLIFN_INVALID_CONFIG"],
        ] as const)
      : []),
  ])("%s does not follow a link swapped in after a %s target was checked", async (_label, initial, write, code) => {
    const modules = await load();
    const fx = fixture();
    const target = join(fx.project, "out.json");
    if (initial !== "missing") writeFileSync(target, OUTSIDE, "utf8");
    const kind = initial === "missing" ? "dangling" : "existing";
    lstatHook.path = target;
    lstatHook.run = () => {
      if (initial !== "missing") renameSync(target, fx.outsideFile);
      if (initial === "unreadable file") chmodSync(fx.outsideFile, 0o000);
      symlinkSync(fx.outsideFile, target);
    };

    await expect(write(modules, fx, target)).rejects.toMatchObject({ code });
    expectLinkKept(fx, target);
    expect(lstatHook.run).toBeUndefined();
    if (initial === "unreadable file") chmodSync(fx.outsideFile, 0o644);
    expectOutsideUntouched(fx, kind);
  });
});
