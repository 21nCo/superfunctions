import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "iconfn-packed-")));
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
const require = createRequire(import.meta.url);

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
}

function runNpm(args, cwd) {
  const npm = process.env.npm_execpath;
  if (npm && basename(npm) === "npm-cli.js") return run(process.execPath, [npm, ...args], cwd);
  if (process.platform === "win32") {
    const bundledNpm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return run(process.execPath, [bundledNpm, ...args], cwd);
  }
  return run("npm", args, cwd);
}

function dependencyPath(packages, parent, name) {
  for (let dir = parent; ; dir = posix.dirname(dir)) {
    const candidate = posix.join(dir, "node_modules", name);
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (dir === ".") throw new Error(`Missing locked dependency ${name} of ${parent}`);
  }
}

function consumerLock(consumer, pack) {
  const source = JSON.parse(readFileSync(new URL("../../../package-lock.json", import.meta.url), "utf8")).packages;
  const workspace = "iconfn/typescript";
  const installed = `node_modules/${manifest.name}`;
  const packages = {
    "": { name: consumer.name, dependencies: consumer.dependencies },
    [installed]: {
      version: manifest.version, resolved: `file:${pack.filename}`, integrity: pack.integrity,
      dependencies: manifest.dependencies, bin: manifest.bin,
    },
  };
  const seen = new Set([workspace]);
  const pending = [workspace];
  for (const parent of pending) {
    for (const name of Object.keys(source[parent].dependencies ?? {})) {
      const dependency = dependencyPath(source, parent, name);
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      const entry = source[dependency];
      if (entry.link) throw new Error(`The packed consumer requires a published dependency for ${name}`);
      const path = dependency.startsWith(`${workspace}/`) ? installed + dependency.slice(workspace.length) : dependency;
      const resolved = entry.resolved ?? `https://registry.npmjs.org/${name}/-/${basename(name)}-${entry.version}.tgz`;
      packages[path] = { ...entry, resolved };
      pending.push(dependency);
    }
  }
  return { name: consumer.name, lockfileVersion: 3, requires: true, packages };
}

try {
  const staging = join(temp, "package");
  mkdirSync(staging);
  for (const path of ["package.json", "README.md", "schema"]) {
    cpSync(join(packageDir, path), join(staging, path), { recursive: true });
  }
  runNpm(["run", "build", "--", "--out-dir", join(staging, "dist")], packageDir);
  const [pack] = JSON.parse(runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", temp], staging));
  const files = pack.files.map(({ path }) => path);
  assert.ok(files.includes("schema/iconfn.config.schema.json"));
  assert.ok(files.includes("schema/cli-output.schema.json"));
  assert.ok(files.includes("dist/index.d.ts"));
  assert.ok(files.includes("dist/index.d.cts"));
  const consumer = {
    name: "iconfn-packed-consumer",
    private: true,
    dependencies: { [manifest.name]: `file:${pack.filename}` },
    scripts: {
      "version:iconfn": "iconfn --version",
      "generate:iconfn": "iconfn generate && iconfn generate --check",
      "check:iconfn": "iconfn check --json",
    },
  };
  writeFileSync(join(temp, "package.json"), JSON.stringify(consumer));
  // A clean npm CI cache contains tarballs from the repository's lock.
  // Reuse that runtime graph so the isolated consumer needs no registry index.
  writeFileSync(join(temp, "package-lock.json"), JSON.stringify(consumerLock(consumer, pack)));
  runNpm(["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], temp);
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
  const cliVersion = runNpm(["run", "--silent", "version:iconfn"], temp);
  assert.equal(cliVersion, manifest.version);
  writeFileSync(join(temp, "iconfn.config.json"), JSON.stringify({
    icons: [], targets: [{ framework: "svg", outDir: "generated", importPath: "./icons" }],
  }));
  runNpm(["run", "--silent", "generate:iconfn"], temp);
  assert.match(readFileSync(join(temp, "generated", "index.ts"), "utf8"), /export type IconName = never/);
  mkdirSync(join(temp, "src"));
  writeFileSync(join(temp, "src", "app.tsx"), 'const app = <div title="nothing to check" />;');
  assert.deepEqual(JSON.parse(runNpm(["run", "--silent", "check:iconfn"], temp)), {
    missing: [], unused: [], unknown: [],
  });
  console.log(`Checked ${pack.filename}: ESM, CommonJS, declarations, schema and CLI ${cliVersion}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
