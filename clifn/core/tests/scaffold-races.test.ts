import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdirAt, openAt } from "../src/scaffold-at.js";
import { createScaffold } from "../src/scaffold.js";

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

    await expect(createScaffold().apply(operations, { cwd })).rejects.toMatchObject({
      code: "CLIFN_SCAFFOLD_INVALID_PATH",
    });
    expect(readdirSync(redirect)).toEqual([]);
  });

  it("keeps recursive directory creation bound to the checked parent", async () => {
    vi.mocked(mkdirAt).mockImplementationOnce((...args) => {
      const parent = join(cwd, "nested");
      renameSync(parent, join(scratch, "displaced"));
      symlinkSync(outside, parent);
      native.mkdirAt(...args);
    });

    await expect(createScaffold().apply([{ kind: "mkdir", path: "nested/generated/deeper" }], { cwd }))
      .rejects.toMatchObject({ code: "CLIFN_SCAFFOLD_INVALID_PATH" });
    expect(readdirSync(outside)).toEqual([]);
  });

  it.each(["existing", "dangling"] as const)("leaves the target of a late %s leaf link untouched", async (kind) => {
    const target = join(outside, "target.txt");
    if (kind === "existing") writeFileSync(target, "keep");
    beforeFileOpen(() => symlinkSync(target, join(cwd, operations[0].path)));

    const overwrite = [{ ...operations[0], ifExists: "overwrite" }] as const;
    await expect(createScaffold().apply(overwrite, { cwd })).rejects.toMatchObject({ code: "CLIFN_SCAFFOLD_INVALID_PATH" });
    if (kind === "existing") expect(readFileSync(target, "utf8")).toBe("keep");
    else expect(readdirSync(outside)).toEqual([]);
  });

  it("reports an exclusive-create collision without changing the other writer's data", async () => {
    const file = join(cwd, operations[0].path);
    beforeFileOpen(() => writeFileSync(file, "other writer"));

    await expect(createScaffold().apply(operations, { cwd })).rejects.toMatchObject({ code: "CLIFN_SCAFFOLD_EXISTS" });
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

    await expect(createScaffold().apply(operations, { cwd })).rejects.toMatchObject({ code: "CLIFN_SCAFFOLD_EXISTS" });
    expect(readFileSync(displaced, "utf8")).toBe("");
    expect(readFileSync(file, "utf8")).toBe("other writer");
  });
});
