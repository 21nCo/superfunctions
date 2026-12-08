import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyExamples } from "./examples-check.mjs";
import { verifyTreeShaking } from "./tree-shake-check.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "iconfn-packed-")));
const require = createRequire(import.meta.url);
const sdkOnly = process.argv.slice(2).includes("--sdk-only");
const lockPackages = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8")).packages;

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

function pack(workspace, files, build, fixtureVersion) {
  const packageDir = join(repo, workspace);
  const staging = join(temp, fixtureVersion ? `${basename(workspace)}-${fixtureVersion}` : basename(workspace));
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  mkdirSync(staging);
  for (const path of ["package.json", ...files]) {
    cpSync(join(packageDir, path), join(staging, path), { recursive: true });
  }
  if (fixtureVersion) {
    manifest.version = fixtureVersion;
    writeFileSync(join(staging, "package.json"), JSON.stringify(manifest));
  }
  if (build) runNpm(["run", "build", "--", "--out-dir", join(staging, "dist")], packageDir);
  const [archive] = JSON.parse(runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", temp], staging));
  return { workspace, manifest, archive, installed: `node_modules/${manifest.name}` };
}

function dependencyPath(packages, parent, name) {
  for (let dir = parent; ; dir = posix.dirname(dir)) {
    const candidate = posix.join(dir, "node_modules", name);
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (dir === ".") throw new Error(`Missing locked dependency ${name} of ${parent}`);
  }
}

function consumerLock(consumer, packs) {
  const packages = { "": { name: consumer.name, dependencies: consumer.dependencies } };
  const pending = packs.map(({ workspace }) => workspace);
  const seen = new Set(pending);
  for (const { workspace, installed, manifest, archive } of packs) {
    if (!archive) {
      const { dev: _dev, ...locked } = lockPackages[workspace];
      packages[installed] = locked;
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
      const dependency = dependencyPath(lockPackages, parent, name);
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      const entry = lockPackages[dependency];
      if (entry.link) {
        assert.ok(packs.some(({ workspace }) => workspace === entry.resolved), `No packed workspace for ${name}`);
        continue;
      }
      const owner = packs.find(({ workspace }) => dependency.startsWith(`${workspace}/`));
      const path = owner ? owner.installed + dependency.slice(owner.workspace.length) : dependency;
      const resolved = entry.resolved ?? `https://registry.npmjs.org/${name}/-/${basename(name)}-${entry.version}.tgz`;
      packages[path] = { ...entry, resolved };
      pending.push(dependency);
    }
  }
  return { name: consumer.name, lockfileVersion: 3, requires: true, packages };
}

function install(packs) {
  const consumer = {
    name: "iconfn-packed-consumer",
    private: true,
    dependencies: Object.fromEntries(packs.map(({ manifest, archive }) => [manifest.name, archive ? `file:${archive.filename}` : manifest.version])),
  };
  writeFileSync(join(temp, "package.json"), JSON.stringify(consumer));
  // Reuse locked runtime tarballs so the isolated consumer needs no registry index.
  writeFileSync(join(temp, "package-lock.json"), JSON.stringify(consumerLock(consumer, packs)));
  runNpm(["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], temp);
}

try {
  const core = pack("iconfn/typescript", ["README.md", "schema"], true);
  const files = core.archive.files.map(({ path }) => path);
  assert.ok(files.includes("schema/iconfn.config.schema.json"));
  assert.ok(files.includes("schema/cli-output.schema.json"));
  assert.ok(files.includes("dist/index.d.ts"));
  assert.ok(files.includes("dist/index.d.cts"));
  assert.ok(!files.includes("dist/cli.js"));
  const bare = sdkOnly ? undefined : pack("iconfn/bare", ["README.md", "bin", "index.js", "index.d.ts"], false);
  install(bare ? [core, bare] : [core]);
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
  const declarations = ["consumer.mts", "consumer.cts"];
  if (bare) {
    writeFileSync(join(temp, "bare.mts"), source.replace("@iconfn/core", "iconfn"));
    declarations.push("bare.mts");
  }
  run(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--noEmit", "--strict", "--module", "node16", ...declarations,
  ], temp);
  console.log(`Checked ${core.archive.filename}: ESM, CommonJS, declarations and schema`);
  if (bare) {
    run(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { loadConfig } from "iconfn";
      import { loadConfig as coreLoadConfig } from "@iconfn/core";
      assert.equal(loadConfig, coreLoadConfig);
    `], temp);
    for (const dependency of ["@iconfn/cli", "@iconify/tools", "@babel/parser", "tinyglobby"]) {
      assert.ok(!existsSync(join(temp, "node_modules", dependency)), `${dependency} must stay out of the SDK install`);
    }
    const cli = pack("iconfn/cli", ["README.md"], true);
    const lucideName = "@iconify-json/lucide";
    const lucideWorkspace = dependencyPath(lockPackages, core.workspace, lucideName);
    const lucide = {
      workspace: lucideWorkspace,
      installed: `node_modules/${lucideName}`,
      manifest: { name: lucideName, version: lockPackages[lucideWorkspace].version },
    };
    install([core, bare, cli, lucide]);
    const version = core.manifest.version;
    const env = { ...process.env, BARE_CLI_NO_NPM: "1" };
    const bareBin = join(temp, bare.installed, bare.manifest.bin.iconfn);
    const invoke = (...args) => run(process.execPath, [bareBin, ...args], temp, env);
    assert.equal(runNpm(["exec", "--offline", "--", "iconfn", "--version"], temp, env), version);
    assert.equal(invoke("--version"), version);
    const expected = "@iconfn/cli@0.0.0-test-only";
    const mismatch = spawnSync(process.execPath, [join(temp, cli.installed, cli.manifest.bin.iconfn), "--version"], {
      cwd: temp, encoding: "utf8", timeout: 20_000, env: { ...env, BARE_EXPECTED_CLI: expected },
    });
    assert.equal(mismatch.status, 1, mismatch.stderr);
    assert.ok(mismatch.stderr.includes(`Run npx ${expected}`), mismatch.stderr);
    const frameworks = ["svg", "react", "svelte", "sprite"];
    writeFileSync(join(temp, "iconfn.config.json"), JSON.stringify({
      icons: ["lucide:house", "lucide:arrow-right"],
      targets: frameworks.map((framework) => ({
        framework, outDir: `generated/${framework}`, ...(framework === "react" ? { importPath: "./icons" } : {}),
      })),
    }));
    for (const flags of [[], ["--check"]]) {
      runNpm(["exec", "--offline", "--", "iconfn", "generate", ...flags], temp, env);
    }
    assert.match(readFileSync(join(temp, "generated/svg/LucideHouse.svg"), "utf8"), /<path\b[^>]*\bd=/);
    assert.match(readFileSync(join(temp, "generated/react/LucideHouse.tsx"), "utf8"), /forwardRef/);
    assert.match(readFileSync(join(temp, "generated/svelte/LucideHouse.svelte"), "utf8"), /<svg\b/);
    assert.match(readFileSync(join(temp, "generated/sprite/sprite.svg"), "utf8"), /<symbol id="lucide-house"\s/);
    for (const framework of frameworks) {
      const { icons } = JSON.parse(readFileSync(join(temp, "generated", framework, "iconfn-licenses.json"), "utf8"));
      assert.deepEqual(icons.map(({ icon, spdx }) => [icon, spdx]), [["lucide:arrow-right", "ISC"], ["lucide:house", "ISC"]]);
    }
    mkdirSync(join(temp, "src"));
    writeFileSync(join(temp, "src", "app.tsx"), 'import { MissingIcon } from "./icons";');
    const check = spawnSync(process.execPath, [bareBin, "check", "--json"], {
      cwd: temp, encoding: "utf8", timeout: 20_000, env,
    });
    assert.equal(check.status, 1, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout).missing, [
      { file: "src/app.tsx", line: 1, kind: "import", name: "MissingIcon" },
    ]);
    const { icons } = JSON.parse(readFileSync(join(temp, lucide.installed, "icons.json"), "utf8"));
    await verifyTreeShaking(temp, icons, invoke);
    verifyExamples(temp, invoke);
    const oldCli = pack("iconfn/cli", ["README.md"], true, "0.0.0-test-only");
    install([core, bare, oldCli]);
    const command = `npx @iconfn/cli@${version}`;
    const installedMismatch = spawnSync(process.execPath, [join(temp, oldCli.installed, oldCli.manifest.bin.iconfn), "--version"], {
      cwd: temp, encoding: "utf8", timeout: 20_000, env,
    });
    assert.equal(installedMismatch.status, 1, installedMismatch.stderr);
    assert.ok(installedMismatch.stderr.includes(`Run ${command}`), installedMismatch.stderr);
    assert.throws(() => runNpm(["exec", "--offline", "--", "iconfn", "--version"], temp, env), { status: 1 });
    install([cli]);
    assert.equal(runNpm(["exec", "--offline", "--", `@iconfn/cli@${version}`, "--version"], temp, env), version);
    console.log(`Checked ${bare.archive.filename}: SDK-only install and version-matched ${cli.archive.filename}`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
