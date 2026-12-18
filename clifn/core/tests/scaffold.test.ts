import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createScaffold, type ScaffoldOperation, type ScaffoldResult } from "../src/scaffold.js";

const posix = process.platform === "linux" || process.platform === "darwin";

describe("createScaffold", () => {
  const scaffold = createScaffold();
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "clifn-scaffold-"));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("applies deterministic mkdir and write-file operations", async () => {
    const result = await scaffold.apply(
      [
        { kind: "mkdir", path: "src" },
        { kind: "write-file", path: "src/index.ts", content: "export {};\n", ifExists: "error" },
      ],
      { cwd }
    );

    expect(result).toEqual({
      written: [path.join("src", "index.ts")],
      skipped: [],
    });
    await expect(readFile(path.join(cwd, "src/index.ts"), "utf8")).resolves.toBe("export {};\n");
  });

  it("supports skip and overwrite policies", async () => {
    const target = path.join(cwd, "README.md");
    await writeFile(target, "first\n", "utf8");

    await expect(
      scaffold.apply([{ kind: "write-file", path: "README.md", content: "second\n", ifExists: "error" }], { cwd })
    ).rejects.toMatchObject({
      code: "CLIFN_SCAFFOLD_EXISTS",
    });

    const skipped = await scaffold.apply(
      [{ kind: "write-file", path: "README.md", content: "second\n", ifExists: "skip" }],
      { cwd }
    );
    expect(skipped).toEqual({
      written: [],
      skipped: ["README.md"],
    });
    await expect(readFile(target, "utf8")).resolves.toBe("first\n");

    const overwritten = await scaffold.apply(
      [{ kind: "write-file", path: "README.md", content: "third\n", ifExists: "overwrite" }],
      { cwd }
    );
    expect(overwritten).toEqual({
      written: ["README.md"],
      skipped: [],
    });
    await expect(readFile(target, "utf8")).resolves.toBe("third\n");
  });

  it("supports dry-run mode without mutating files", async () => {
    const result = await scaffold.apply(
      [{ kind: "write-file", path: "src/index.ts", content: "export {};\n", ifExists: "error" }],
      { cwd, dryRun: true }
    );

    expect(result).toEqual({
      written: [path.join("src", "index.ts")],
      skipped: [],
    });
    await expect(stat(path.join(cwd, "src/index.ts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects path traversal outside the configured working directory", async () => {
    await expect(
      scaffold.apply([{ kind: "write-file", path: "../outside.txt", content: "nope\n", ifExists: "error" }], { cwd })
    ).rejects.toMatchObject({
      code: "CLIFN_SCAFFOLD_INVALID_PATH",
      message: "Scaffold path escapes the configured working directory.",
    });
  });

  it("treats occupied directories as existing scaffold targets", async () => {
    await scaffold.apply([{ kind: "mkdir", path: "nested" }], { cwd });

    await expect(
      scaffold.apply([{ kind: "write-file", path: "nested", content: "nope\n", ifExists: "error" }], { cwd })
    ).rejects.toMatchObject({
      code: "CLIFN_SCAFFOLD_EXISTS",
    });
  });

  it("rejects symlink escapes outside the configured working directory", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "clifn-scaffold-outside-"));

    try {
      await symlink(outside, path.join(cwd, "linked-outside"));

      await expect(
        scaffold.apply(
          [{ kind: "write-file", path: "linked-outside/escape.txt", content: "nope\n", ifExists: "error" }],
          { cwd }
        )
      ).rejects.toMatchObject({
        code: "CLIFN_SCAFFOLD_INVALID_PATH",
      });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("can write through a stable directory alias inside the working directory", async () => {
    await scaffold.apply([{ kind: "mkdir", path: "real" }], { cwd });
    await symlink(path.join(cwd, "real"), path.join(cwd, "alias"), "junction");
    await expect(scaffold.apply([{ kind: "write-file", path: "alias/nested/out.txt", content: "ok" }], { cwd }))
      .resolves.toEqual({ written: [path.join("alias", "nested", "out.txt")], skipped: [] });
    await expect(readFile(path.join(cwd, "real/nested/out.txt"), "utf8")).resolves.toBe("ok");
  });

  describe.skipIf(!posix)("POSIX paths", () => {
    let parent: string;
    let root: string;
    let alias: string;

    beforeEach(async () => {
      parent = await realpath(cwd);
      root = path.join(parent, "root");
      alias = path.join(parent, "alias");
      await mkdir(path.join(root, "sub"), { recursive: true });
    });

    function operationAt(kind: ScaffoldOperation["kind"], target: string): ScaffoldOperation {
      return kind === "mkdir" ? { kind, path: target } : { kind, path: target, content: "replacement" };
    }

    async function expectInBothModes(
      operation: ScaffoldOperation,
      outcome: { code: string } | ScaffoldResult,
    ): Promise<void> {
      for (const dryRun of [true, false]) {
        const result = scaffold.apply([operation], { cwd: root, dryRun });
        if ("code" in outcome) {
          await expect(result).rejects.toMatchObject(outcome);
        } else {
          await expect(result).resolves.toEqual(outcome);
        }
      }
    }

    it.each([
      { kind: "write-file", path: "..notes", content: "notes", ifExists: "error" },
      { kind: "write-file", path: "..notes", content: "notes", ifExists: "skip" },
      { kind: "write-file", path: "..notes", content: "notes", ifExists: "overwrite" },
      { kind: "mkdir", path: "..dir" },
    ] satisfies ScaffoldOperation[])("rejects root-level $kind at $path ($ifExists)", async (operation) => {
      await expectInBothModes(operation, { code: "CLIFN_SCAFFOLD_INVALID_PATH" });
      await expect(stat(path.join(root, operation.path))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("accepts a nested ..-prefixed file in both modes", async () => {
      const target = path.join("sub", "..notes");
      await expectInBothModes(operationAt("write-file", target), { written: [target], skipped: [] });
      await expect(readFile(path.join(root, target), "utf8")).resolves.toBe("replacement");
    });

    it("classifies a root-level ..-prefixed link that resolves inside the root", async () => {
      const target = path.join(root, "file");
      const leaf = path.join(root, "..notes");
      await writeFile(target, "original");
      await symlink(target, leaf);
      await expectInBothModes(
        { kind: "write-file", path: "..notes", content: "replacement", ifExists: "skip" },
        { written: [], skipped: ["..notes"] },
      );
      await expectLeafPreserved(leaf, target, target);
    });

    it.each([
      ["canonical path from an aliased cwd", "alias", "root", ""],
      ["ancestor alias from a physical cwd", "root", "prefix/root", ""],
      ["absolute root alias", "root", "alias", ""],
      ["relative root alias", "root", "../alias", ""],
      ["absolute alias to a subdirectory", "root", "alias", "sub"],
      ["alias chain that reenters the root", "root", "root/bridge/return", "sub"],
    ])("previews and applies mkdir and write-file through a %s", async (_, workingDir, spelling, subdir) => {
      await symlink(path.join(root, subdir), alias, "dir");
      await symlink(parent, path.join(parent, "prefix"), "dir");
      await symlink(parent, path.join(root, "bridge"), "dir");
      await symlink(path.join(root, "sub"), path.join(parent, "return"), "dir");
      const working = path.join(parent, workingDir);
      const base = spelling.startsWith("../") ? spelling : path.join(parent, spelling);
      const file = path.join(base, "output.txt");
      const directory = path.join(base, "nested", "directory");
      const operations = [
        { kind: "mkdir", path: directory },
        { kind: "write-file", path: file, content: "alias output" },
      ] as const;
      const preview = await scaffold.apply(operations, { cwd: working, dryRun: true });
      expect(preview).toEqual({ written: [path.relative(working, path.resolve(working, file))], skipped: [] });
      await expect(stat(path.join(root, subdir, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(scaffold.apply(operations, { cwd: working })).resolves.toEqual(preview);
      expect((await stat(path.join(root, subdir, "nested", "directory"))).isDirectory()).toBe(true);
      await expect(readFile(path.join(root, subdir, "output.txt"), "utf8")).resolves.toBe("alias output");
    });

    it.each([
      ["null byte", "bad\0name", "CLIFN_SCAFFOLD_INVALID_PATH"],
      ["overlong path", "x".repeat(8192), "ENAMETOOLONG"],
      ["overlong name", "x".repeat(300), "ENAMETOOLONG"],
    ] as const)("rejects a %s before creating parent directories", async (_, name, code) => {
      for (const kind of ["mkdir", "write-file"] as const) {
        const operation = operationAt(kind, path.join("missing", name, "child"));
        await expect(scaffold.apply([operation], { cwd: root })).rejects.toMatchObject({ code });
        await expect(stat(path.join(root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
      }
    });

    it.each([
      ["mkdir", "file", "EEXIST"],
      ["mkdir", "file/child", "ENOTDIR"],
      ["write-file", "file/child", "ENOTDIR"],
    ] as const)("reports the filesystem error for %s at %s", async (kind, target, code) => {
      const file = path.join(root, "file");
      await writeFile(file, "original");
      await expect(scaffold.apply([operationAt(kind, target)], { cwd: root })).rejects.toMatchObject({ code });
      await expect(readFile(file, "utf8")).resolves.toBe("original");
    });

    describe.skipIf(process.getuid?.() === 0)("inaccessible directories", () => {
      let locked: string;

      beforeEach(async () => {
        locked = path.join(parent, "locked");
        await mkdir(locked);
      });

      async function whileLocked(check: () => Promise<void>, mode = 0o000): Promise<void> {
        const originalMode = (await stat(locked)).mode & 0o777;
        await chmod(locked, mode);
        try {
          await check();
        } finally {
          await chmod(locked, originalMode);
        }
      }

      it.each([
        [{ kind: "mkdir", path: "." }, { written: [], skipped: [] }],
        [{ kind: "write-file", path: ".", content: "replacement", ifExists: "skip" }, { written: [], skipped: ["root"] }],
        [{ kind: "write-file", path: ".", content: "replacement", ifExists: "error" }, { code: "CLIFN_SCAFFOLD_EXISTS" }],
      ] satisfies ReadonlyArray<readonly [ScaffoldOperation, { code: string } | ScaffoldResult]>)(
        "classifies $kind $path ($ifExists) without search permission on the root",
        async (operation, outcome) => {
          locked = root;
          await whileLocked(() => expectInBothModes(operation, outcome), 0o600);
        },
      );

      it.each([
        ["mkdir", "a/x", undefined],
        ...(["error", "skip", "overwrite"] as const).flatMap((ifExists) => [
          ["write-file", "a/x.txt", ifExists],
          ["write-file", "a/b/x.txt", ifExists],
        ] as const),
      ] as const)("rejects %s %s through a parent link to an inaccessible outside directory (%s)", async (kind, target, ifExists) => {
        await symlink(locked, path.join(root, "a"), "dir");
        const operation = { ...operationAt(kind, target), ...(ifExists ? { ifExists } : {}) } as ScaffoldOperation;
        await whileLocked(() => expectInBothModes(operation, { code: "CLIFN_SCAFFOLD_INVALID_PATH" }));
        await expect(readdir(locked)).resolves.toEqual([]);
      });

      it.each(["mkdir", "write-file"] as const)("keeps the filesystem error for %s under an inaccessible directory in the root", async (kind) => {
        locked = path.join(root, "locked");
        await mkdir(locked);
        await whileLocked(() => expect(scaffold.apply([operationAt(kind, "locked/x/y")], { cwd: root }))
          .rejects.toMatchObject({ code: "EACCES" }));
        await expect(readdir(locked)).resolves.toEqual([]);
      });
    });

    it.each(["mkdir", "write-file"] as const)("rejects an alias outside the root for %s", async (kind) => {
      const outside = path.join(parent, "outside");
      await mkdir(outside);
      await symlink(outside, alias, "dir");
      const operation = operationAt(kind, path.join(alias, "output"));
      await expectInBothModes(operation, { code: "CLIFN_SCAFFOLD_INVALID_PATH" });
      await expect(stat(path.join(outside, "output"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("skips a final external alias that resolves inside the root", async () => {
      const target = path.join(root, "output");
      await writeFile(target, "original");
      await symlink(target, alias);
      const operation = { kind: "write-file", path: alias, content: "replacement", ifExists: "skip" } as const;
      const preview = await scaffold.apply([operation], { cwd: root, dryRun: true });
      expect(preview).toEqual({ written: [], skipped: [path.relative(root, alias)] });
      await expect(scaffold.apply([operation], { cwd: root })).resolves.toEqual(preview);
      await expect(readFile(target, "utf8")).resolves.toBe("original");
      await expect(readlink(alias)).resolves.toBe(target);
    });

    it.each([
      ["error", "original", "CLIFN_SCAFFOLD_EXISTS"],
      ["skip", "original", undefined],
      ["overwrite", "original", "CLIFN_SCAFFOLD_INVALID_PATH"],
      ["skip", "dangling", "CLIFN_SCAFFOLD_INVALID_PATH"],
      ["skip", "outside", "CLIFN_SCAFFOLD_INVALID_PATH"],
    ] as const)("applies the %s policy when an outside parent links to %s", async (ifExists, destination, code) => {
      const outside = path.join(parent, "outside");
      await mkdir(outside);
      await symlink(outside, path.join(root, "bridge"), "dir");
      const target = path.join(destination === "outside" ? outside : root, destination);
      if (destination !== "dangling") await writeFile(target, "original");
      const leaf = path.join(outside, "leaf");
      await symlink(target, leaf);
      const operation = { kind: "write-file", path: "bridge/leaf", content: "replacement", ifExists } as const;

      await expectInBothModes(operation, code ? { code } : { written: [], skipped: ["bridge/leaf"] });
      await expect(readlink(leaf)).resolves.toBe(target);
      if (destination === "dangling") await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
      else await expect(readFile(target, "utf8")).resolves.toBe("original");
    });

    async function linkTo(target: string): Promise<string> {
      const leaf = path.join(root, "link");
      await symlink(target, leaf);
      return leaf;
    }

    async function expectLeafPreserved(leaf: string, target: string, backing: string): Promise<void> {
      await expect(readlink(leaf)).resolves.toBe(target);
      await expect(readFile(backing, "utf8")).resolves.toBe("original");
    }

    it.each([
      ["error", "CLIFN_SCAFFOLD_EXISTS"],
      ["skip", undefined],
      ["overwrite", "CLIFN_SCAFFOLD_INVALID_PATH"],
    ] as const)("uses the %s policy for a leaf link whose target yields ENOTDIR", async (ifExists, code) => {
      const file = path.join(root, "file");
      await writeFile(file, "original");
      const target = path.join(file, "child");
      const leaf = await linkTo(target);
      await expect(stat(leaf)).rejects.toMatchObject({ code: "ENOTDIR" });

      const result = scaffold.apply([{ kind: "write-file", path: "link", content: "replacement", ifExists }], { cwd: root });
      if (code) await expect(result).rejects.toMatchObject({ code });
      else await expect(result).resolves.toEqual({ written: [], skipped: ["link"] });
      await expectLeafPreserved(leaf, target, file);
    });

    it.skipIf(process.getuid?.() === 0)("classifies a leaf link whose target yields EACCES", async () => {
      const directory = path.join(root, "sub");
      const target = path.join(directory, "file");
      await writeFile(target, "original");
      const leaf = await linkTo(target);
      await chmod(directory, 0o000);
      try {
        await expect(stat(leaf)).rejects.toMatchObject({ code: "EACCES" });
        await expect(scaffold.apply([{ kind: "write-file", path: "link", content: "replacement" }], { cwd: root }))
          .rejects.toMatchObject({ code: "CLIFN_SCAFFOLD_EXISTS" });
      } finally {
        await chmod(directory, 0o700);
      }
      await expectLeafPreserved(leaf, target, target);
    });
  });
});
