// CLI-67 Done check: runs with `node --test` and no installed dependencies.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { finalDirectoryPath, preparePrivateDirectory, preparePrivateDirectorySync } from "../src/private-directory.ts";

const posixOnly = { skip: process.platform === "win32" };
const owner = { label: "test directory", symlinkError: () => Object.assign(new Error("linked"), { code: "TEST_SYMLINK" }) };
const forms = [
  ["sync", async (directory) => preparePrivateDirectorySync(directory, owner)],
  ["async", (directory) => preparePrivateDirectory(directory, owner)],
];
const mode = (directory) => statSync(directory).mode & 0o777;

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clifn-app-directory-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// Each spelling names the same final entry; the trailing ones would resolve a link before the check.
const spellings = [["plain", ""], ["trailing separator", "/"], ["trailing dot", "/."], ["mixed", "//.//"]];

for (const [form, prepare] of forms) {
  for (const [label, suffix] of spellings) {
    test(`${form}: a link to a directory is rejected and left alone (${label})`, async () => {
      const target = join(root, "target");
      const link = join(root, "app");
      mkdirSync(target);
      symlinkSync(target, link, "dir");
      await assert.rejects(prepare(link + suffix), { code: "TEST_SYMLINK" });
      assert.deepEqual(readdirSync(target), []);
      assert.ok(lstatSync(link).isSymbolicLink());
    });

    test(`${form}: a dangling link is rejected and its target is not created (${label})`, async () => {
      const target = join(root, "missing");
      const link = join(root, "app");
      symlinkSync(target, link, "dir");
      await assert.rejects(prepare(link + suffix), { code: "TEST_SYMLINK" });
      assert.equal(existsSync(target), false);
    });

    test(`${form}: an existing directory keeps its mode (${label})`, posixOnly, async () => {
      const directory = join(root, "app");
      mkdirSync(directory);
      chmodSync(directory, 0o750);
      await prepare(directory + suffix);
      assert.equal(mode(directory), 0o750);
    });
  }

  test(`${form}: a missing directory and its missing parents are created with mode 0700`, async () => {
    const directory = join(root, "a", "b", "app");
    await prepare(directory);
    assert.ok(lstatSync(directory).isDirectory());
    if (!posixOnly.skip) assert.deepEqual([join(root, "a"), join(root, "a", "b"), directory].map(mode), [0o700, 0o700, 0o700]);
  });

  test(`${form}: a created directory gets mode 0700 whatever the umask`, posixOnly, async () => {
    const directory = join(root, "app");
    const previous = process.umask(0o277);
    try {
      await prepare(directory);
    } finally {
      process.umask(previous);
    }
    assert.equal(mode(directory), 0o700);
  });

  test(`${form}: a linked parent is followed`, async () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "parent"), "dir");
    await prepare(join(root, "parent", "app"));
    assert.ok(lstatSync(join(root, "real", "app")).isDirectory());
  });

  test(`${form}: a file at the path is rejected with ENOTDIR and kept`, async () => {
    const file = join(root, "app");
    writeFileSync(file, "test-content");
    await assert.rejects(prepare(file), { code: "ENOTDIR", path: file });
    assert.equal(readFileSync(file, "utf8"), "test-content");
  });

  test(`${form}: an empty path is rejected instead of naming the working directory`, async () => {
    await assert.rejects(prepare(""), { code: "ENOENT" });
  });
}

test("the final entry is found on POSIX and Windows paths", () => {
  for (const [platformPath, requested, expected] of [
    [path.posix, "/x//app/./", "/x/app"],
    [path.posix, "/", "/"],
    [path.posix, "./", "."],
    [path.posix, "x/../app/.", "x/../app"],
    [path.posix, "/x/a\\b/", "/x/a\\b"],
    [path.win32, "C:\\x\\.\\app\\", "C:\\x\\app"],
    [path.win32, "C:/x//app/.", "C:/x\\app"],
    [path.win32, "C:\\", "C:\\"],
    [path.win32, "\\\\srv\\share\\app\\.", "\\\\srv\\share\\app"],
  ]) {
    assert.equal(finalDirectoryPath(requested, platformPath), expected, requested);
  }
});
