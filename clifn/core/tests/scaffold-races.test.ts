import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { mkdirAt, openAt, openDirectoryAt } from "../src/scaffold-at.js";
import { createScaffold, type ScaffoldErrorCode, type ScaffoldOperation } from "../src/scaffold.js";

vi.mock("../src/scaffold-at.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/scaffold-at.js")>(),
  mkdirAt: vi.fn(),
  openAt: vi.fn(),
  openDirectoryAt: vi.fn(),
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), writeFileSync: vi.fn(fs.writeFileSync) };
});

const native = await vi.importActual<typeof import("../src/scaffold-at.js")>("../src/scaffold-at.js");
const nativeFs = await vi.importActual<typeof import("node:fs")>("node:fs");

const posix = process.platform === "linux" || process.platform === "darwin";
const operations = [{ kind: "write-file", path: "nested/result.txt", content: "scaffold output" }] as const;
const recursiveMkdir = { kind: "mkdir", path: "nested/generated/deeper" } as const;
const permissionFlag = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";
const permissionsSupported = [permissionFlag, "--allow-addons"].every((flag) => process.allowedNodeEnvironmentFlags.has(flag));

type SwappedComponent = "root" | "parent" | "external alias";

describe.skipIf(!posix)("scaffold mutations during concurrent path changes", () => {
  let scratch: string;
  let cwd: string;
  let outside: string;

  beforeEach(() => {
    vi.mocked(openAt).mockImplementation(native.openAt);
    vi.mocked(mkdirAt).mockImplementation(native.mkdirAt);
    vi.mocked(openDirectoryAt).mockImplementation(native.openDirectoryAt);
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "clifn-scaffold-race-"));
    cwd = join(scratch, "project");
    outside = join(scratch, "separate");
    mkdirSync(join(cwd, "nested"), { recursive: true });
    mkdirSync(outside);
  });

  afterEach(() => {
    vi.mocked(lstatSync).mockReset();
    vi.mocked(writeFileSync).mockReset();
    vi.mocked(openAt).mockReset();
    vi.mocked(mkdirAt).mockReset();
    vi.mocked(openDirectoryAt).mockReset();
    rmSync(scratch, { recursive: true, force: true });
  });

  function beforeFileOpen(change: () => void): void {
    vi.mocked(openAt).mockImplementationOnce((...args) => {
      change();
      return native.openAt(...args);
    });
  }

  function beforeMkdir(change: () => void): void {
    vi.mocked(mkdirAt).mockImplementationOnce((...args) => {
      change();
      native.mkdirAt(...args);
    });
  }

  function replaceEntry(original: string, replacement: { link: string } | { file: string }): void {
    renameSync(original, join(scratch, "displaced"));
    if ("link" in replacement) symlinkSync(replacement.link, original);
    else writeFileSync(original, replacement.file);
  }

  function expectScaffoldRejection(ops: readonly ScaffoldOperation[], code: ScaffoldErrorCode) {
    return expect(createScaffold().apply(ops, { cwd })).rejects.toMatchObject({ code });
  }

  async function expectRejectedSwap(
    ops: readonly ScaffoldOperation[],
    seam: typeof openAt | typeof mkdirAt | typeof openDirectoryAt,
    { redirect, displaced }: { redirect?: string; displaced?: SwappedComponent } = {},
  ): Promise<void> {
    await expectScaffoldRejection(ops, "CLIFN_SCAFFOLD_INVALID_PATH");
    expect(seam).toHaveBeenCalledTimes(1);
    expectEmpty(redirect);
    if (displaced) expectDisplacedUnchanged(displaced);
  }

  function componentFixture(component: SwappedComponent) {
    if (component === "external alias") {
      const alias = join(scratch, "alias");
      symlinkSync(cwd, alias);
      return { original: alias, operation: { ...operations[0], path: join(alias, operations[0].path) } };
    }
    const original = component === "root" ? cwd : join(cwd, "nested");
    return { original, operation: operations[0] };
  }

  function expectEmpty(directory = outside): void {
    expect(readdirSync(directory)).toEqual([]);
  }

  function expectDisplacedUnchanged(component: SwappedComponent): void {
    const displaced = join(scratch, "displaced");
    if (component === "external alias") expect(readlinkSync(displaced)).toBe(cwd);
    if (component === "parent") {
      expectEmpty(displaced);
    } else {
      expect(readdirSync(displaced)).toEqual(["nested"]);
      expectEmpty(join(displaced, "nested"));
    }
  }

  async function expectCollision(file: string): Promise<void> {
    await expectScaffoldRejection(operations, "CLIFN_SCAFFOLD_EXISTS");
    expect(readFileSync(file, "utf8")).toBe("other writer");
  }

  function replaceParentAfterWrite(): void {
    vi.mocked(writeFileSync).mockImplementationOnce((...args) => {
      nativeFs.writeFileSync(...args);
      replaceEntry(join(cwd, "nested"), { link: outside });
    });
  }

  function expectCompletedWrite(): void {
    expect(readFileSync(join(scratch, "displaced", "result.txt"), "utf8")).toBe(operations[0].content);
    expectEmpty();
  }

  it("rejects a changed parent alias while classifying a ..-prefixed link", async () => {
    const alias = join(cwd, "alias");
    const replacement = join(cwd, "nested");
    const target = join(cwd, "notes");
    const leaf = join(alias, "..notes");
    writeFileSync(target, "original");
    symlinkSync(cwd, alias);
    symlinkSync(target, join(cwd, "..notes"));
    symlinkSync(target, join(replacement, "..notes"));

    vi.mocked(lstatSync).mockImplementation((candidate, options) => {
      const entry = nativeFs.lstatSync(candidate, options);
      if (candidate === leaf) replaceEntry(alias, { link: replacement });
      return entry;
    });
    const link = { ...operations[0], path: leaf, ifExists: "skip" } as const;
    await expectScaffoldRejection([link, ...operations], "CLIFN_SCAFFOLD_INVALID_PATH");
    expect(readlinkSync(alias)).toBe(replacement);
    expect(readFileSync(target, "utf8")).toBe("original");
    expect(readdirSync(replacement)).toEqual(["..notes"]);
  });

  it.each([
    ["root", "directory link"],
    ["parent", "directory link"],
    ["parent", "dangling link"],
    ["parent", "regular file"],
    ["external alias", "directory link"],
  ] as const)("rejects a %s replaced by a %s at the file open", async (component, replacement) => {
    const { original, operation } = componentFixture(component);
    const redirect = component === "root" ? join(outside, "nested") : outside;
    mkdirSync(redirect, { recursive: true });
    const link = replacement === "dangling link" ? join(outside, "missing") : outside;
    beforeFileOpen(() => replaceEntry(original, replacement === "regular file" ? { file: "other writer" } : { link }));

    await expectRejectedSwap([operation], openAt, { redirect, displaced: component });
  });

  it.skipIf(process.getuid?.() === 0).each([
    ["parent", "error"],
    ["parent", "overwrite"],
    ["external alias", "error"],
  ] as const)(
    "reports an invalid path when a replacement %s is inaccessible during %s",
    async (component, ifExists) => {
      const { original, operation } = componentFixture(component);
      if (ifExists === "overwrite") writeFileSync(join(cwd, operations[0].path), "original");
      beforeFileOpen(() => replaceEntry(original, { link: outside }));

      chmodSync(outside, 0o000);
      try {
        await expectScaffoldRejection([{ ...operation, ifExists }], "CLIFN_SCAFFOLD_INVALID_PATH");
      } finally {
        chmodSync(outside, 0o700);
      }
      expect(openAt).toHaveBeenCalledTimes(1);
      expectEmpty();
    },
  );

  it.each(["create", "overwrite", "mkdir"] as const)("rejects a changed physical ancestor before %s through an alias", async (action) => {
    const ancestor = join(cwd, "nested");
    const directory = join(ancestor, "subdir");
    mkdirSync(directory);
    symlinkSync(directory, join(cwd, "alias"));
    const output = join(directory, "output");
    if (action === "overwrite") writeFileSync(output, "original");

    // Inject a stale directory identity while keeping the alias endpoint and the filesystem fixture stable.
    const changeIdentity = () => {
      vi.mocked(lstatSync).mockImplementation((file, options) => nativeFs.lstatSync(file === ancestor ? outside : file, options));
    };
    const operation: ScaffoldOperation = action === "mkdir"
      ? { kind: "mkdir", path: "alias/output" }
      : { kind: "write-file", path: "alias/output", content: "scaffold output", ifExists: action === "overwrite" ? "overwrite" : "error" };
    if (action === "mkdir") {
      beforeMkdir(changeIdentity);
    } else {
      beforeFileOpen(changeIdentity);
    }

    await expectRejectedSwap([operation], action === "mkdir" ? mkdirAt : openAt);
    if (action === "overwrite") expect(readFileSync(output, "utf8")).toBe("original");
    else expectEmpty(directory);
  });

  it("keeps recursive directory creation bound to the checked parent", async () => {
    beforeMkdir(() => replaceEntry(join(cwd, "nested"), { link: outside }));

    await expectRejectedSwap([recursiveMkdir], mkdirAt, { displaced: "parent" });
  });

  it.each([
    { change: "linked outside", operation: recursiveMkdir },
    { change: "removed", operation: recursiveMkdir },
    { change: "linked outside", operation: { ...operations[0], path: "nested/sub/result.txt" } },
  ] as const)("classifies a failed ancestor open for $operation.kind when the checked parent is $change", async ({ change, operation }) => {
    const parent = join(cwd, "nested");
    vi.mocked(openDirectoryAt).mockImplementationOnce((dir, path, flags, verify) =>
      native.openDirectoryAt(dir, path, flags, () => {
        verify();
        if (change === "linked outside") replaceEntry(parent, { link: outside });
        else renameSync(parent, join(scratch, "displaced"));
      }));

    await expectRejectedSwap([operation], openDirectoryAt, { displaced: "parent" });
    expect(mkdirAt).not.toHaveBeenCalled();
    expect(openAt).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "mkdir", path: "nested" },
    operations[0],
  ] as const)("rejects a checked directory replaced by a regular file before the $kind walk", async (operation) => {
    const nested = join(cwd, "nested");
    // Replace the directory once its resolution has been checked against the root, before the walk looks it up.
    let phase: "before" | "resolved" | "checked" | "replaced" = "before";
    const resolveNative = realpathSync.native;
    const resolve = vi.spyOn(realpathSync, "native").mockImplementation((file, options) => {
      if (file === nested && phase === "before") phase = "resolved";
      return resolveNative(file, options);
    });
    vi.mocked(lstatSync).mockImplementation((file, options) => {
      if (file === cwd && phase === "resolved") phase = "checked";
      if (file === nested && phase === "checked") {
        phase = "replaced";
        replaceEntry(nested, { file: "other writer" });
      }
      return nativeFs.lstatSync(file, options);
    });

    try {
      await expectScaffoldRejection([operation], "CLIFN_SCAFFOLD_INVALID_PATH");
    } finally {
      resolve.mockRestore();
    }
    expect(phase).toBe("replaced");
    expect(readFileSync(nested, "utf8")).toBe("other writer");
    expect(mkdirAt).not.toHaveBeenCalled();
    expect(openAt).not.toHaveBeenCalled();
  });

  it.each(["existing", "dangling"] as const)("leaves the target of a late %s leaf link untouched", async (kind) => {
    const target = join(outside, "target.txt");
    if (kind === "existing") writeFileSync(target, "keep");
    beforeFileOpen(() => symlinkSync(target, join(cwd, operations[0].path)));

    const overwrite = [{ ...operations[0], ifExists: "overwrite" }] as const;
    await expectScaffoldRejection(overwrite, "CLIFN_SCAFFOLD_INVALID_PATH");
    if (kind === "existing") expect(readFileSync(target, "utf8")).toBe("keep");
    else expectEmpty();
  });

  it("reports an exclusive-create collision without changing the other writer's data", async () => {
    const file = join(cwd, operations[0].path);
    beforeFileOpen(() => writeFileSync(file, "other writer"));

    await expectCollision(file);
  });

  it("verifies the newly created entry before writing any bytes", async () => {
    const file = join(cwd, operations[0].path);
    const displaced = join(outside, "displaced.txt");
    vi.mocked(openAt).mockImplementationOnce((...args) => {
      const fd = native.openAt(...args);
      renameSync(file, displaced);
      writeFileSync(file, "other writer");
      return fd;
    });

    await expectCollision(file);
    expect(readFileSync(displaced, "utf8")).toBe("");
  });

  it.each(["error", "overwrite"] as const)("reports a completed %s-mode write after its parent changes", async (ifExists) => {
    if (ifExists === "overwrite") writeFileSync(join(cwd, operations[0].path), "original");
    replaceParentAfterWrite();

    await expect(createScaffold().apply([{ ...operations[0], ifExists }], { cwd })).resolves.toEqual({
      written: [operations[0].path], skipped: [],
    });
    expectCompletedWrite();
  });

  it("checks the parent again before a later operation after a completed write", async () => {
    const laterPath = vi.fn(() => "nested/later.txt");
    const later = { ...operations[0], get path() { return laterPath(); } };
    replaceParentAfterWrite();

    await expectScaffoldRejection([...operations, later], "CLIFN_SCAFFOLD_INVALID_PATH");
    expect(laterPath).toHaveBeenCalled();
    expectCompletedWrite();
    expect(readdirSync(join(scratch, "displaced"))).toEqual(["result.txt"]);
  });

  it("preserves a verified collision when the parent changes before cleanup", async () => {
    const parent = join(cwd, "nested");
    const file = join(cwd, operations[0].path);
    writeFileSync(file, "other writer");
    let leafChecked = false;
    vi.mocked(lstatSync).mockImplementation((candidate, options) => {
      const entry = nativeFs.lstatSync(candidate, options);
      if (candidate === file) leafChecked = true;
      if (leafChecked && candidate === parent) {
        leafChecked = false;
        replaceEntry(parent, { link: outside });
      }
      return entry;
    });

    await expectScaffoldRejection(operations, "CLIFN_SCAFFOLD_EXISTS");
    expect(readFileSync(join(scratch, "displaced", "result.txt"), "utf8")).toBe("other writer");
    expectEmpty();
  });

  it.skipIf(!permissionsSupported).each([
    ["filesystem writes denied", true, false, "ERR_ACCESS_DENIED"],
    ["native addons denied", false, true, "ERR_DLOPEN_DISABLED"],
    ["both granted and reads limited to the project and dependencies", true, true, "ok"],
  ] as const)("honors Node permissions for file creation and mkdir with %s", (_, addons, writes, outcome) => {
    const existing = join(cwd, "nested", "existing.txt");
    writeFileSync(existing, "original");
    const workspace = fileURLToPath(new URL("../../../", import.meta.url));
    const reads = outcome === "ok"
      ? [`--allow-fs-read=${workspace}*`, `--allow-fs-read=${cwd}`, `--allow-fs-read=${join(cwd, "*")}`]
      : ["--allow-fs-read=*"];
    const permissions = [permissionFlag, ...reads];
    if (addons) permissions.push("--allow-addons");
    if (writes) permissions.push(`--allow-fs-write=${join(cwd, "*")}`);
    const source = fileURLToPath(new URL("../src/scaffold.ts", import.meta.url));
    const script = `
      import { createJiti } from "jiti";
      const [source, cwd] = process.argv.slice(1);
      const jiti = createJiti(source, { fsCache: false });
      const { createScaffold } = await jiti.import(source);
      const scaffold = createScaffold();
      for (const op of [
        { kind: "write-file", path: "result.txt", content: "test-content" },
        { kind: "mkdir", path: "generated" },
        { kind: "write-file", path: ".", content: "test-content", ifExists: "skip" },
        { kind: "mkdir", path: "nested" },
        { kind: "write-file", path: "nested/existing.txt", content: "test-content", ifExists: "skip" },
        { kind: "write-file", path: "nested/existing.txt", content: "test-content" },
        { kind: "write-file", path: "nested/result.txt", content: "test-content" },
      ]) {
        try {
          const result = await scaffold.apply([op], { cwd });
          console.log(result.skipped.length ? "skipped" : "ok");
        } catch (error) {
          console.log(error.code);
        }
      }
    `;
    const child = spawnSync(process.execPath, [...permissions, "--input-type=module", "-e", script, source, cwd], {
      encoding: "utf8",
      // A harness preload may live outside the child's read grants.
      env: { ...process.env, NODE_OPTIONS: "" },
      timeout: 10_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim().split("\n")).toEqual([outcome, outcome, "skipped", "ok", "skipped", "CLIFN_SCAFFOLD_EXISTS", outcome]);
    const expected = outcome === "ok" ? ["generated", "nested", "result.txt"] : ["nested"];
    expect(readdirSync(cwd).sort()).toEqual(expected);
    expect(readdirSync(join(cwd, "nested")).sort()).toEqual(outcome === "ok" ? ["existing.txt", "result.txt"] : ["existing.txt"]);
    expect(readFileSync(existing, "utf8")).toBe("original");
  });
});
