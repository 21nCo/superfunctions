// Final-symlink hardening of the scaffold and project config writers (CLI-24). The fixtures create POSIX symbolic
// links; a Windows runner needs Developer Mode or the SeCreateSymbolicLinkPrivilege right for `symlinkSync`.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProjectConfig, InvalidConfigError } from "../src/config.js";
import { createScaffold, type FileExistsBehavior } from "../src/scaffold.js";

// Runs once, right after the writer's own lstat of `path`, to replace the entry before the write.
const lstatHook = vi.hoisted(() => ({ path: "", run: undefined as undefined | (() => void) }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    const result = actual.lstatSync(...args);
    const run = lstatHook.run;
    if (run !== undefined && String(args[0]) === lstatHook.path) {
      lstatHook.run = undefined;
      run();
    }
    return result;
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync };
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
  if (seed !== undefined) writeFileSync(configPath, seed.content, { mode: seed.mode });
  return { fx, configPath, store: createProjectConfig(configPath) };
}

afterEach(() => {
  lstatHook.run = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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
    writeFileSync(target, "old\n", { mode: 0o755 });
    const { ino } = statSync(target);

    await expect(
      createScaffold().apply([{ kind: "write-file", path: "run.sh", content: "new\n", ifExists: "overwrite" }], { cwd: fx.project }),
    ).resolves.toEqual({ written: ["run.sh"], skipped: [] });
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(statSync(target)).toMatchObject({ ino });
    expect(statSync(target).mode & 0o777).toBe(0o755);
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

    expect(() => (method === "write" ? store.write({ profile: "x" }) : store.set("profile", "x"))).toThrow(InvalidConfigError);
    expectLinkKept(fx, configPath);
    expectOutsideUntouched(fx, kind);
  });

  it("still refuses to update a read-only config file", () => {
    if (process.getuid?.() === 0) return; // root may write to any file
    const { configPath, store } = configFixture({ content: '{"keep":1}\n', mode: 0o444 });

    expect(() => store.set("profile", "x")).toThrow(expect.objectContaining({ code: "EACCES" }));
    expect(readFileSync(configPath, "utf8")).toBe('{"keep":1}\n');
  });

  it.each<["a directory" | "a link to a directory", "write" | "set"]>([
    ["a directory", "write"],
    ["a link to a directory", "set"],
  ])("rejects %s at the config path on %s", (entry, method) => {
    const { fx, configPath, store } = configFixture();
    if (entry === "a directory") mkdirSync(configPath);
    else {
      mkdirSync(fx.outsideFile);
      symlinkSync(fx.outsideFile, configPath);
    }

    expect(() => (method === "write" ? store.write({ profile: "x" }) : store.set("profile", "x"))).toThrow(InvalidConfigError);
  });

  it("updates a regular config file in place, keeping its inode and mode", () => {
    const { configPath, store } = configFixture({ content: '{"keep":1}\n', mode: 0o600 });
    const before = lstatSync(configPath);

    store.set("profile", "x");

    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ keep: 1, profile: "x" });
    const after = lstatSync(configPath);
    expect(after.isFile()).toBe(true);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
  });

  it("updates a writable config file in a directory it cannot write to", () => {
    if (process.getuid?.() === 0) return; // root may write to any directory
    const { fx, configPath, store } = configFixture({ content: '{"keep":1}\n', mode: 0o600 });
    chmodSync(fx.project, 0o555);
    try {
      store.set("profile", "x");
    } finally {
      chmodSync(fx.project, 0o755);
    }

    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ keep: 1, profile: "x" });
  });
});

describe("final-entry substitution during the write", () => {
  type Write = (fx: Fixture, target: string) => Promise<unknown>;
  const scaffoldWrite =
    (ifExists: FileExistsBehavior): Write =>
    (fx) =>
      createScaffold().apply([{ kind: "write-file", path: "out.json", content: '{"written":true}\n', ifExists }], { cwd: fx.project });
  const configWrite: Write = async (_fx, target) => createProjectConfig(target).write({ written: true });

  // The writer's open refuses the link (EEXIST or ELOOP), inspects the entry again and rejects the link it now sees.
  it.each<[string, "missing" | "file", Write, "CLIFN_SCAFFOLD_EXISTS" | "CLIFN_SCAFFOLD_INVALID_PATH" | typeof InvalidConfigError]>([
    ["scaffold error mode", "missing", scaffoldWrite("error"), "CLIFN_SCAFFOLD_EXISTS"],
    ["scaffold overwrite mode", "missing", scaffoldWrite("overwrite"), "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["scaffold overwrite mode", "file", scaffoldWrite("overwrite"), "CLIFN_SCAFFOLD_INVALID_PATH"],
    ["config write", "missing", configWrite, InvalidConfigError],
    ["config write", "file", configWrite, InvalidConfigError],
  ])("%s does not follow a link swapped in after a %s target was checked", async (_label, initial, write, expected) => {
    const fx = fixture();
    const target = join(fx.project, "out.json");
    if (initial === "file") writeFileSync(target, "{}\n", "utf8");
    const kind = initial === "file" ? "existing" : "dangling";
    lstatHook.path = target;
    lstatHook.run = () => {
      if (existsSync(target)) unlinkSync(target);
      plantLink(fx, target, kind);
    };

    const result = write(fx, target);

    if (typeof expected === "string") await expect(result).rejects.toMatchObject({ code: expected });
    else await expect(result).rejects.toBeInstanceOf(expected);
    expectLinkKept(fx, target);
    expect(lstatHook.run).toBeUndefined();
    expectOutsideUntouched(fx, kind);
  });
});
