// CLI-67 Done check: runs with `node --test` and no installed dependencies.
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

/** Runs `action` with every `lstat` result passed to `seen` before it is returned. */
async function watchingLstat(seen, action) {
  const originals = { sync: fs.lstatSync, async: fs.promises.lstat };
  const watched = (entry, info) => {
    seen(entry, info);
    return info;
  };
  fs.lstatSync = (entry, ...rest) => watched(entry, originals.sync(entry, ...rest));
  fs.promises.lstat = async (entry, ...rest) => watched(entry, await originals.async(entry, ...rest));
  syncBuiltinESMExports();
  try {
    await action();
  } finally {
    fs.lstatSync = originals.sync;
    fs.promises.lstat = originals.async;
    syncBuiltinESMExports();
  }
}

/** Runs `prepare(directory)`, calling `exchange` once, right after the check has seen the created directory. */
async function prepareWithExchange(prepare, directory, exchange) {
  let exchanged = false;
  const seen = (entry, info) => {
    if (exchanged || entry !== directory || !info?.isDirectory()) return;
    exchanged = true;
    exchange();
  };
  try {
    await watchingLstat(seen, () => prepare(directory));
  } finally {
    assert.ok(exchanged);
  }
}

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clifn-app-directory-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// Links use the type "junction", which Windows creates without extra privileges and other systems ignore.
// Each spelling names the same final entry; the trailing ones would resolve a link before the check.
const spellings = [["plain", ""], ["trailing separator", "/"], ["trailing dot", "/."], ["mixed", "//.//"]];

for (const [form, prepare] of forms) {
  for (const [label, suffix] of spellings) {
    test(`${form}: a link to a directory is rejected and left alone (${label})`, async () => {
      const target = join(root, "target");
      const link = join(root, "app");
      mkdirSync(target);
      symlinkSync(target, link, "junction");
      await assert.rejects(prepare(link + suffix), { code: "TEST_SYMLINK" });
      assert.deepEqual(readdirSync(target), []);
      assert.ok(lstatSync(link).isSymbolicLink());
    });

    test(`${form}: a dangling link is rejected and its target is not created (${label})`, async () => {
      const target = join(root, "missing");
      const link = join(root, "app");
      symlinkSync(target, link, "junction");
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
    // Parents get the requested mode less the umask, so the result must not depend on the one inherited here.
    const previous = process.umask(0o022);
    try {
      await prepare(directory);
    } finally {
      process.umask(previous);
    }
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

  for (const [kind, rejection] of [
    ["a link", { code: "TEST_SYMLINK" }],
    ["another directory", { message: /^The test directory '.*' was replaced while it was being created/ }],
  ]) {
    test(`${form}: ${kind} that replaces the checked directory is rejected and the other target keeps its mode`, posixOnly, async () => {
      const directory = join(root, "app");
      const other = join(root, "other");
      mkdirSync(other);
      chmodSync(other, 0o750);
      const openHandles = readdirSync("/dev/fd").length;
      const exchange = () => {
        renameSync(directory, join(root, "created"));
        if (kind === "a link") symlinkSync(other, directory, "junction");
        else renameSync(other, directory);
      };
      await assert.rejects(prepareWithExchange(prepare, directory, exchange), rejection);
      assert.equal(mode(directory), 0o750);
      assert.equal(readdirSync("/dev/fd").length, openHandles);
    });
  }

  test(`${form}: a setgid bit inherited from the parent needs no mode change`, { skip: process.platform !== "linux" }, async () => {
    chmodSync(root, 0o2755);
    await prepare(join(root, "app"));
    // A mode change would have cleared the bit.
    assert.equal(statSync(join(root, "app")).mode & 0o7777, 0o2700);
  });

  test(`${form}: an existing parent is not looked at, so access to the directory alone is enough`, async () => {
    const directory = join(root, "app");
    const entries = new Set();
    await watchingLstat((entry) => entries.add(entry), () => prepare(directory));
    assert.deepEqual([...entries], [directory]);
  });

  test(`${form}: a dangling parent link is an error and its target is not created`, async () => {
    symlinkSync(join(root, "missing"), join(root, "parent"), "junction");
    await assert.rejects(prepare(join(root, "parent", "app")));
    assert.equal(existsSync(join(root, "missing")), false);
  });

  test(`${form}: a linked parent is followed`, async () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "parent"), "junction");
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
