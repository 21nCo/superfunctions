import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { pnpmPackageGraph, readPnpmLock } from "../../../scripts/workspace-lock.mjs";
import { verifyExamples, verifySvgAssets } from "./examples-check.mjs";
import { verifyTreeShaking } from "./tree-shake-check.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(import.meta.url);
const sdkOnly = process.argv.slice(2).includes("--sdk-only");
const lockPackages = pnpmPackageGraph(readPnpmLock(repo, parseAllDocuments)).packages;
const temp = realpathSync(mkdtempSync(join(tmpdir(), "iconfn-packed-")));

function run(command, args, cwd, env = process.env) {
  return execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
}

function runNpm(args, cwd, env = process.env) {
  const npm = process.env.npm_execpath;
  if (npm && basename(npm) === "npm-cli.js") return run(process.execPath, [npm, ...args], cwd, env);
  if (process.platform === "win32") {
    const bundledNpm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return run(process.execPath, [bundledNpm, ...args], cwd, env);
  }
  return run("npm", args, cwd, env);
}

function pack(workspace, files) {
  const packageDir = join(repo, workspace);
  const staging = join(temp, basename(workspace));
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  mkdirSync(staging);
  for (const path of ["package.json", ...files]) {
    cpSync(join(packageDir, path), join(staging, path), { recursive: true });
  }
  runNpm(["run", "build", "--", "--out-dir", join(staging, "dist")], packageDir);
  const [archive] = JSON.parse(runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", temp], staging));
  return { workspace, manifest, archive, installed: `node_modules/${manifest.name}` };
}

function consumerLock(consumer, packs) {
  const packages = { "": { name: consumer.name, dependencies: consumer.dependencies } };
  const pending = new Set(packs.map(({ workspace }) => workspace));
  const lockedInstalls = new Map();
  const tarballs = new Set();
  const dependencyEntries = (entry) => Object.fromEntries(
    Object.keys(entry.dependencies ?? {}).map(name => [name, lockPackages[entry.targets[name]].version]),
  );
  function addRegistryPackage(name, id) {
    const installPath = `node_modules/${name}`;
    if (lockedInstalls.has(installPath)) {
      assert.equal(lockedInstalls.get(installPath), id, `Conflicting locked versions of ${name} in the packed consumer`);
      return;
    }
    const entry = lockPackages[id];
    const { integrity } = entry.resolution ?? {};
    assert.ok(integrity, `Missing locked integrity for ${id}`);
    const resolved = entry.resolution.tarball ??
      `https://registry.npmjs.org/${entry.name}/-/${basename(entry.name)}-${entry.version}.tgz`;
    packages[installPath] = { version: entry.version, resolved, integrity, dependencies: dependencyEntries(entry) };
    lockedInstalls.set(installPath, id);
    tarballs.add(resolved);
    pending.add(id);
  }
  for (const { workspace, installed, manifest, archive } of packs) {
    if (!archive) {
      addRegistryPackage(manifest.name, workspace);
      continue;
    }
    packages[installed] = {
      version: manifest.version, resolved: `file:${archive.filename}`, integrity: archive.integrity,
      dependencies: manifest.dependencies, bin: manifest.bin,
      peerDependencies: manifest.peerDependencies, peerDependenciesMeta: manifest.peerDependenciesMeta,
    };
  }
  for (const parent of pending) {
    for (const name of Object.keys(lockPackages[parent].dependencies ?? {})) {
      const dependency = lockPackages[parent].targets[name];
      assert.ok(lockPackages[dependency], `Missing locked dependency ${name} of ${parent}`);
      if (!lockPackages[dependency].resolution) {
        assert.ok(packs.some(({ workspace }) => workspace === dependency), `No packed workspace for ${name}`);
        continue;
      }
      addRegistryPackage(name, dependency);
    }
  }
  return { lock: { name: consumer.name, lockfileVersion: 3, requires: true, packages }, tarballs: [...tarballs] };
}

function install(packs) {
  const consumer = {
    name: "iconfn-packed-consumer",
    private: true,
    dependencies: Object.fromEntries(packs.map(({ manifest, archive }) => [manifest.name, archive ? `file:${archive.filename}` : manifest.version])),
  };
  writeFileSync(join(temp, "package.json"), JSON.stringify(consumer));
  // pnpm and npm have separate caches. Seed npm with the locked tarballs before the offline consumer install.
  const { lock, tarballs } = consumerLock(consumer, packs);
  if (tarballs.length) runNpm(["cache", "add", ...tarballs], temp);
  writeFileSync(join(temp, "package-lock.json"), JSON.stringify(lock));
  runNpm(["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], temp);
}

try {
  const core = pack("iconfn/typescript", ["README.md", "schema"]);
  const files = core.archive.files.map(({ path }) => path);
  assert.ok(files.includes("schema/iconfn.config.schema.json"));
  assert.ok(files.includes("schema/cli-output.schema.json"));
  assert.ok(files.includes("dist/index.d.ts"));
  assert.ok(files.includes("dist/index.d.cts"));
  assert.ok(!files.includes("dist/cli.js"));
  install([core]);
  for (const dependency of ["@iconfn/cli", "@iconify/tools", "@babel/parser", "tinyglobby"]) {
    assert.ok(!existsSync(join(temp, "node_modules", dependency)), `${dependency} must stay out of the SDK install`);
  }
  for (const [mode, source] of [
    ["module", 'import { loadConfig, resolveIcon } from "@iconfn/core";'],
    ["commonjs", 'const { loadConfig, resolveIcon } = require("@iconfn/core");'],
  ]) {
    run(process.execPath, [
      `--input-type=${mode}`,
      "-e",
      `${source} if (typeof loadConfig !== "function" || typeof resolveIcon !== "function") process.exit(1);`,
    ], temp);
  }
  const source = 'import { loadConfig, resolveIcon } from "@iconfn/core"; export { loadConfig, resolveIcon };';
  writeFileSync(join(temp, "consumer.mts"), source);
  writeFileSync(join(temp, "consumer.cts"), source);
  run(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--noEmit", "--strict", "--module", "node16", "consumer.mts", "consumer.cts",
  ], temp);
  for (const [mode, source] of [
    ["module", 'import { defineIconTarget } from "@iconfn/core";'],
    ["commonjs", 'const { defineIconTarget } = require("@iconfn/core");'],
  ]) {
    run(process.execPath, [
      `--input-type=${mode}`,
      "-e",
      `${source} const target = { framework: "react", outDir: "icons", extensionlessImports: true }; if (defineIconTarget(target) !== target) process.exit(1);`,
    ], temp);
  }
  const strictTargets = readFileSync(new URL("../test/fixtures/strict-target-consumer.mts", import.meta.url), "utf8");
  writeFileSync(join(temp, "strict-targets.mts"), strictTargets);
  writeFileSync(join(temp, "strict-targets.cts"), strictTargets);
  run(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--noEmit", "--strict", "--module", "node16", "strict-targets.mts", "strict-targets.cts",
  ], temp);
  run(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--noEmit", "--strict", "--exactOptionalPropertyTypes", "--module", "node16", "strict-targets.mts", "strict-targets.cts",
  ], temp);
  console.log(`Checked ${core.archive.filename}: ESM, CommonJS, declarations and schema`);
  if (!sdkOnly) {
    const cli = pack("iconfn/cli", ["README.md"]);
    const lucideName = "@iconify-json/lucide";
    const lucideWorkspace = lockPackages[core.workspace].targets[lucideName];
    const lucide = {
      workspace: lucideWorkspace,
      installed: `node_modules/${lucideName}`,
      manifest: { name: lucideName, version: lockPackages[lucideWorkspace].version },
    };
    install([cli, lucide]);
    const cliBin = join(temp, cli.installed, cli.manifest.bin.iconfn);
    const invokeFrom = (directory, ...args) => run(process.execPath, [cliBin, ...args], directory);
    const invoke = (...args) => invokeFrom(temp, ...args);
    const scopedCli = `${cli.manifest.name}@${cli.manifest.version}`;
    assert.equal(runNpm(["exec", "--offline", "--", scopedCli, "--version"], temp), cli.manifest.version);
    assert.equal(invoke("--version"), cli.manifest.version);
    const frameworks = ["svg", "react", "svelte", "sprite"];
    writeFileSync(join(temp, "iconfn.config.json"), JSON.stringify({
      icons: ["lucide:house", "lucide:arrow-right"],
      targets: frameworks.map((framework) => ({
        framework, outDir: `generated/${framework}`, ...(framework === "react" ? { importPath: "./icons" } : {}),
      })),
    }));
    for (const flags of [[], ["--check"]]) {
      runNpm(["exec", "--offline", "--", scopedCli, "generate", ...flags], temp);
    }
    const { icons } = JSON.parse(readFileSync(join(temp, lucide.installed, "icons.json"), "utf8"));
    verifySvgAssets(join(temp, "generated/svg"), icons);
    assert.match(readFileSync(join(temp, "generated/react/LucideHouse.tsx"), "utf8"), /forwardRef/);
    assert.match(readFileSync(join(temp, "generated/svelte/LucideHouse.svelte"), "utf8"), /<svg\b/);
    assert.match(readFileSync(join(temp, "generated/sprite/sprite.svg"), "utf8"), /<symbol id="lucide-house"\s/);
    for (const framework of frameworks) {
      const { icons } = JSON.parse(readFileSync(join(temp, "generated", framework, "iconfn-licenses.json"), "utf8"));
      assert.deepEqual(icons.map(({ icon, spdx }) => [icon, spdx]), [["lucide:arrow-right", "ISC"], ["lucide:house", "ISC"]]);
    }
    mkdirSync(join(temp, "src"));
    writeFileSync(join(temp, "src", "app.tsx"), 'import { MissingIcon } from "./icons";');
    const check = spawnSync(process.execPath, [cliBin, "check", "--json"], {
      cwd: temp, encoding: "utf8", timeout: 20_000,
    });
    assert.equal(check.status, 1, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout).missing, [
      { file: "src/app.tsx", line: 1, kind: "import", name: "MissingIcon" },
    ]);
    await verifyTreeShaking(temp, icons, invoke);
    verifyExamples(temp, invokeFrom, icons);
    console.log(`Checked ${cli.archive.filename}: scoped CLI invocation, generated examples and source checks`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
