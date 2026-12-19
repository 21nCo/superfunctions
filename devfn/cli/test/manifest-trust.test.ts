import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { configDigest, isProjectTrusted, trustProject } from "@devfn/config";
import { afterEach, expect, it } from "vitest";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { runCli } from "../src/index.js";

const tempDir = temporaryDirectories(afterEach);
const gitTrustTest = it.skipIf(process.platform === "win32");
const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args], { timeout: 5000 });
const filename = "devfn.config.json";
const manifest = (id: string) => JSON.stringify({ version: 1, project: { id }, profiles: { default: {} } });
const original = manifest("fixture-original");
const untrusted = { code: 1, value: { error: { code: "DEVFN_MANIFEST_UNTRUSTED" } } };

function fixture() {
  const parent = tempDir("devfn-manifest-trust-");
  const stateDir = path.join(parent, "state");
  const trustFile = path.join(stateDir, "trust.json");
  const invoke = async (cwd: string, ...args: string[]) => {
    let stdout = "";
    const code = await runCli([...args, "--json", "--state-dir", stateDir], {
      cwd,
      stdout: (text) => { stdout += text; },
      stderr: () => undefined,
    });
    return { code, value: JSON.parse(stdout) };
  };
  return { parent, stateDir, trustFile, invoke };
}

async function initRepository(root: string, metadata?: string) {
  await mkdir(root);
  await git(root, "init", ...(metadata ? [`--separate-git-dir=${metadata}`] : []));
  await writeFile(path.join(root, filename), original);
  await git(root, "add", filename);
  await git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "Add fixture manifest");
}

gitTrustTest("shares exact CLI approvals across real worktrees and keeps a second clone separate", async () => {
  const { parent, invoke } = fixture();
  const origin = path.join(parent, "origin");
  const primary = path.join(parent, "primary");
  const linked = path.join(parent, "linked");
  const clone = path.join(parent, "clone");
  const alias = path.join(parent, "linked-alias");
  await initRepository(origin);
  await git(parent, "clone", origin, primary);
  await git(parent, "clone", origin, clone);
  await git(primary, "worktree", "add", "--detach", linked);
  try {
    expect(await invoke(primary, "status", "--trust")).toMatchObject({ code: 0 });
    expect(await invoke(parent, "status", "--config", path.join(primary, filename))).toMatchObject({ code: 0 });
    expect(await invoke(linked, "up")).toMatchObject({ code: 0, value: { state: "ready" } });
    expect(await invoke(linked, "down")).toMatchObject({ code: 0 });
    await symlink(linked, alias, "junction");
    expect(await invoke(alias, "status")).toMatchObject({ code: 0 });
    const subdirectory = path.join(linked, "src");
    await mkdir(subdirectory);
    expect(await invoke(subdirectory, "status", "--config", `../${filename}`)).toMatchObject({ code: 0 });
    expect(await invoke(clone, "status")).toMatchObject(untrusted);

    const linkedManifest = path.join(linked, filename);
    await writeFile(linkedManifest, manifest("fixture-edited"));
    expect(await invoke(linked, "up")).toMatchObject(untrusted);
    expect(await invoke(linked, "status", "--trust")).toMatchObject({ code: 0 });
    await writeFile(linkedManifest, original);
    expect(await invoke(linked, "up")).toMatchObject({ code: 0, value: { state: "ready" } });
    expect(await invoke(linked, "down")).toMatchObject({ code: 0 });
    const differentPath = path.join(linked, "alternate.json");
    await copyFile(linkedManifest, differentPath);
    expect(await invoke(linked, "status", "--config", differentPath)).toMatchObject(untrusted);

    const alternateDirectory = path.join(linked, "src-alias");
    await symlink(subdirectory, alternateDirectory, "junction");
    await copyFile(linkedManifest, path.join(subdirectory, filename));
    expect(await invoke(linked, "status", "--config", path.join(subdirectory, filename), "--trust")).toMatchObject({ code: 0 });
    expect(await invoke(linked, "status", "--config", path.join(alternateDirectory, filename))).toMatchObject(untrusted);
    const internalRootAlias = path.join(linked, "checkout-alias");
    await symlink(linked, internalRootAlias, "junction");
    expect(await invoke(linked, "status", "--config", path.join(internalRootAlias, filename))).toMatchObject(untrusted);
  } finally {
    await git(primary, "worktree", "remove", "--force", linked);
  }
}, 30_000);

gitTrustTest("keeps a new clone at an old checkout path separate", async () => {
  const { parent, invoke } = fixture();
  const origin = path.join(parent, "origin");
  const clone = path.join(parent, "clone");
  const previous = path.join(parent, "previous");
  await initRepository(origin);
  await git(parent, "clone", origin, clone);
  expect(await invoke(clone, "status", "--trust")).toMatchObject({ code: 0 });
  await rename(clone, previous);
  await git(parent, "clone", origin, clone);
  expect(await invoke(clone, "status")).toMatchObject(untrusted);
  expect(await invoke(parent, "status", "--config", path.join(clone, filename))).toMatchObject(untrusted);
  expect(await invoke(clone, "status", "--trust")).toMatchObject({ code: 0 });
  await rename(clone, path.join(parent, "temporary"));
  await rename(previous, clone);
  expect(await invoke(clone, "status")).toMatchObject({ code: 0 });
});

gitTrustTest("shares approvals from a separate Git directory with a configured primary checkout", async () => {
  const { parent, invoke } = fixture();
  const primary = path.join(parent, "primary");
  const linked = path.join(parent, "linked");
  await initRepository(primary, path.join(parent, "metadata"));
  await git(primary, "config", "--local", "core.worktree", primary);
  await git(primary, "worktree", "add", "--detach", linked);
  try {
    expect(await invoke(primary, "status", "--trust")).toMatchObject({ code: 0 });
    expect(await invoke(linked, "status")).toMatchObject({ code: 0 });
  } finally {
    await git(primary, "worktree", "remove", "--force", linked);
  }
});

gitTrustTest("refuses in-worktree approvals when Git cannot verify the checkout", async () => {
  const { parent, trustFile, invoke } = fixture();
  const primary = path.join(parent, "primary");
  const standalone = path.join(parent, "standalone.json");
  await initRepository(primary, path.join(parent, "metadata"));
  await writeFile(standalone, original);

  expect(await invoke(primary, "status", "--trust")).toMatchObject({
    code: 1, value: { error: { message: expect.stringContaining("Unable to verify the Git worktree") } },
  });
  await expect(readFile(trustFile)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await invoke(primary, "status", "--config", standalone, "--trust")).toMatchObject({ code: 0 });
});

it("keeps the latest location approval outside Git and for out-of-root --config files", async () => {
  const { parent, invoke, trustFile } = fixture();
  const primary = path.join(parent, "primary");
  const sibling = path.join(parent, "sibling");
  await initRepository(primary);
  await initRepository(sibling);
  const standalone = path.join(parent, filename);
  await writeFile(standalone, original);
  const siblingManifest = path.join(sibling, filename);
  for (const cwd of [primary, parent]) {
    const config = cwd === primary ? siblingManifest : standalone;
    expect(await invoke(cwd, "status", "--config", config, "--trust")).toMatchObject({ code: 0 });
    await writeFile(config, manifest("fixture-edited"));
    expect(await invoke(cwd, "status", "--config", config)).toMatchObject(untrusted);
    expect(await invoke(cwd, "status", "--config", config, "--trust")).toMatchObject({ code: 0 });
    await writeFile(config, original);
    expect(await invoke(cwd, "status", "--config", config)).toMatchObject(untrusted);
  }
  const { records } = JSON.parse(await readFile(trustFile, "utf8"));
  expect(records).toEqual([
    expect.objectContaining({ root: sibling, configPath: siblingManifest }),
    expect.objectContaining({ root: parent, configPath: standalone }),
  ]);
  expect(records.every((record: object) => !Object.hasOwn(record, "repositoryIdentity"))).toBe(true);
});

gitTrustTest("reads version 1 location approvals and preserves them when writing version 2", async () => {
  const { parent, invoke, stateDir, trustFile } = fixture();
  const primary = path.join(parent, "primary");
  const configPath = path.join(primary, filename);
  await initRepository(primary);
  const previous = { root: primary, configPath, digest: await configDigest(configPath), trustedAt: "2000-01-01T00:00:00.000Z" };
  await mkdir(stateDir);
  await writeFile(trustFile, JSON.stringify({ version: 1, records: [previous] }));
  expect(await invoke(primary, "status")).toMatchObject({ code: 0 });
  expect(await invoke(primary, "status", "--trust")).toMatchObject({ code: 0 });
  expect(JSON.parse(await readFile(trustFile, "utf8"))).toMatchObject({
    version: 2,
    records: [previous, { repositoryIdentity: expect.any(String), configPath: filename, digest: previous.digest }, {
      ...previous, trustedAt: expect.any(String), fallbackBinding: expect.any(Object),
    }],
  });
  expect(await invoke(primary, "status")).toMatchObject({ code: 0 });
  await rename(path.join(primary, ".git"), path.join(parent, "metadata-backup"));
  expect(await invoke(primary, "status")).toMatchObject({ code: 0 });
});

gitTrustTest("replaces a prior location approval when trusting different content at that path", async () => {
  const { parent, invoke, stateDir, trustFile } = fixture();
  const primary = path.join(parent, "primary");
  const configPath = path.join(primary, filename);
  await initRepository(primary);
  await mkdir(stateDir);
  const legacy = { root: primary, configPath, digest: await configDigest(configPath), trustedAt: "2000-01-01T00:00:00.000Z" };
  await writeFile(trustFile, JSON.stringify({ version: 1, records: [legacy] }));
  await writeFile(configPath, manifest("fixture-edited"));
  expect(await invoke(primary, "status", "--trust")).toMatchObject({ code: 0 });
  await writeFile(configPath, original);
  expect(await invoke(primary, "status")).toMatchObject(untrusted);
});

gitTrustTest("retains 20 digests per repository and path and serializes independent writes", async () => {
  const { parent, stateDir } = fixture();
  const primary = path.join(parent, "primary");
  const clone = path.join(parent, "clone");
  const configPath = path.join(primary, filename);
  const alternatePath = path.join(primary, "alternate.json");
  const clonePath = path.join(clone, filename);
  await initRepository(primary);
  await git(parent, "clone", primary, clone);
  await copyFile(configPath, alternatePath);
  await Promise.all([
    trustProject(primary, configPath, stateDir),
    trustProject(primary, alternatePath, stateDir),
    trustProject(clone, clonePath, stateDir),
  ]);
  for (let revision = 1; revision <= 20; revision++) {
    await writeFile(configPath, manifest(`fixture-revision-${revision}`));
    await trustProject(primary, configPath, stateDir);
  }
  await writeFile(configPath, original);
  expect(await isProjectTrusted(primary, configPath, stateDir)).toBe(false);
  expect(await isProjectTrusted(primary, alternatePath, stateDir)).toBe(true);
  expect(await isProjectTrusted(clone, clonePath, stateDir)).toBe(true);
  await writeFile(configPath, manifest("fixture-revision-1"));
  expect(await isProjectTrusted(primary, configPath, stateDir)).toBe(true);
}, 30_000);
