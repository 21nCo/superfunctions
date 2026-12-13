import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { mkdirAt, openAt } from "../src/scaffold-at.js";
import { createScaffold, type ScaffoldErrorCode, type ScaffoldOperation } from "../src/scaffold.js";

vi.mock("../src/scaffold-at.js", () => ({ mkdirAt: vi.fn(), openAt: vi.fn() }));

const native = await vi.importActual<typeof import("../src/scaffold-at.js")>("../src/scaffold-at.js");

const posix = process.platform === "linux" || process.platform === "darwin";
const operations = [{ kind: "write-file", path: "nested/result.txt", content: "scaffold output" }] as const;

describe.skipIf(!posix)("scaffold mutations during concurrent path changes", () => {
  let scratch: string;
  let cwd: string;
  let outside: string;

  beforeEach(() => {
    vi.mocked(openAt).mockImplementation(native.openAt);
    vi.mocked(mkdirAt).mockImplementation(native.mkdirAt);
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "clifn-scaffold-race-"));
    cwd = join(scratch, "project");
    outside = join(scratch, "separate");
    mkdirSync(join(cwd, "nested"), { recursive: true });
    mkdirSync(outside);
  });

  afterEach(() => {
    vi.mocked(openAt).mockReset();
    vi.mocked(mkdirAt).mockReset();
    rmSync(scratch, { recursive: true, force: true });
  });

  function beforeFileOpen(change: () => void): void {
    vi.mocked(openAt).mockImplementationOnce((...args) => {
      change();
      return native.openAt(...args);
    });
  }

  function expectScaffoldRejection(ops: readonly ScaffoldOperation[], code: ScaffoldErrorCode) {
    return expect(createScaffold().apply(ops, { cwd })).rejects.toMatchObject({ code });
  }

  it.each([
    ["root", "directory link"],
    ["parent", "directory link"],
    ["parent", "dangling link"],
    ["parent", "regular file"],
  ] as const)("rejects a %s replaced by a %s at the file open", async (component, replacement) => {
    const original = component === "root" ? cwd : join(cwd, "nested");
    const redirect = component === "root" ? join(outside, "nested") : outside;
    mkdirSync(redirect, { recursive: true });
    beforeFileOpen(() => {
      renameSync(original, join(scratch, "displaced"));
      if (replacement === "regular file") writeFileSync(original, "other writer");
      else symlinkSync(replacement === "dangling link" ? join(outside, "missing") : outside, original);
    });

    await expectScaffoldRejection(operations, "CLIFN_SCAFFOLD_INVALID_PATH");
    expect(readdirSync(redirect)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0).each(["error", "overwrite"] as const)(
    "reports an invalid path when a replacement parent is inaccessible during %s",
    async (ifExists) => {
      const operation = { ...operations[0], ifExists };
      if (ifExists === "overwrite") writeFileSync(join(cwd, operation.path), "original");
      beforeFileOpen(() => {
        const parent = join(cwd, "nested");
        renameSync(parent, join(scratch, "displaced"));
        symlinkSync(outside, parent);
      });

      chmodSync(outside, 0o000);
      try {
        await expectScaffoldRejection([operation], "CLIFN_SCAFFOLD_INVALID_PATH");
      } finally {
        chmodSync(outside, 0o700);
      }
      expect(readdirSync(outside)).toEqual([]);
    },
  );

  it("keeps recursive directory creation bound to the checked parent", async () => {
    vi.mocked(mkdirAt).mockImplementationOnce((...args) => {
      const parent = join(cwd, "nested");
      renameSync(parent, join(scratch, "displaced"));
      symlinkSync(outside, parent);
      native.mkdirAt(...args);
    });

    await expectScaffoldRejection([{ kind: "mkdir", path: "nested/generated/deeper" }], "CLIFN_SCAFFOLD_INVALID_PATH");
    expect(readdirSync(outside)).toEqual([]);
  });

  it.each(["existing", "dangling"] as const)("leaves the target of a late %s leaf link untouched", async (kind) => {
    const target = join(outside, "target.txt");
    if (kind === "existing") writeFileSync(target, "keep");
    beforeFileOpen(() => symlinkSync(target, join(cwd, operations[0].path)));

    const overwrite = [{ ...operations[0], ifExists: "overwrite" }] as const;
    await expectScaffoldRejection(overwrite, "CLIFN_SCAFFOLD_INVALID_PATH");
    if (kind === "existing") expect(readFileSync(target, "utf8")).toBe("keep");
    else expect(readdirSync(outside)).toEqual([]);
  });

  it("reports an exclusive-create collision without changing the other writer's data", async () => {
    const file = join(cwd, operations[0].path);
    beforeFileOpen(() => writeFileSync(file, "other writer"));

    await expectScaffoldRejection(operations, "CLIFN_SCAFFOLD_EXISTS");
    expect(readFileSync(file, "utf8")).toBe("other writer");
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

    await expectScaffoldRejection(operations, "CLIFN_SCAFFOLD_EXISTS");
    expect(readFileSync(displaced, "utf8")).toBe("");
    expect(readFileSync(file, "utf8")).toBe("other writer");
  });

  it.each([
    ["filesystem writes denied", true, false, "ERR_ACCESS_DENIED"],
    ["native addons denied", false, true, "ERR_DLOPEN_DISABLED"],
    ["both granted", true, true, "ok"],
  ] as const)("honors Node permissions for file creation and mkdir with %s", (_, addons, writes, outcome) => {
    const permissions = ["--permission", "--allow-fs-read=*"];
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
      ]) {
        try {
          await scaffold.apply([op], { cwd });
          console.log("ok");
        } catch (error) {
          console.log(error.code);
        }
      }
    `;
    const child = spawnSync(process.execPath, [...permissions, "--input-type=module", "-e", script, source, cwd], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim().split("\n")).toEqual([outcome, outcome]);
    const expected = outcome === "ok" ? ["generated", "nested", "result.txt"] : ["nested"];
    expect(readdirSync(cwd).sort()).toEqual(expected);
  });
});
