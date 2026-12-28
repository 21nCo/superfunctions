import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const docs = "mcpfn/docs";
const { packages } = JSON.parse(readFileSync(new URL("../../../package-lock.json", import.meta.url), "utf8"));

// Lowest patched release per major line. A newer release in the same line is fine.
// Lines that are not listed here (such as js-yaml 4) are not checked.
const direct = { vite: "6.4.6", "@sveltejs/kit": "2.70.4", "@sveltejs/adapter-cloudflare": "7.2.10", vitest: "3.2.7" };
const reachable = [
  ["devalue", "5.9.4"],
  ["js-yaml", "3.15.2"],
  ["picomatch", "2.3.2"],
  ["picomatch", "4.0.7"],
  ["source-map-js", "1.3.0"],
];

/** Finds the lock entry Node would load for `name` from the package at `from`. */
function resolveEntry(from, name) {
  for (let dir = from; ; dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "") {
    const path = `${dir && `${dir}/`}node_modules/${name}`;
    if (packages[path]) return packages[path].link ? packages[path].resolved : path;
    if (!dir) return undefined;
  }
}

/** Lists every lock entry the docs can load, including workspace packages. */
function reachableEntries() {
  const seen = new Set([docs]);
  for (const path of seen) {
    const { dependencies, optionalDependencies, peerDependencies, devDependencies } = packages[path];
    const names = { ...dependencies, ...optionalDependencies, ...peerDependencies, ...(path === docs && devDependencies) };
    for (const name of Object.keys(names)) {
      const entry = resolveEntry(path, name);
      if (entry) seen.add(entry);
    }
  }
  return [...seen];
}

/** Reads a version as SemVer orders it: build metadata is ignored, a prerelease suffix is kept. */
function parse(version) {
  const [precedence] = version.split("+");
  const [core] = precedence.split("-");
  return { numbers: core.split(".").map(Number), prerelease: precedence !== core };
}

const majorOf = (version) => parse(version).numbers[0];

/** Whether `version` is in the floor's major line and not below it. Every floor is a stable release. */
function isPatched(version, floor) {
  const { numbers, prerelease } = parse(version);
  const [major, minor, patch] = numbers;
  const [floorMajor, floorMinor, floorPatch] = parse(floor).numbers;
  if (major !== floorMajor) return false;
  if (minor !== floorMinor) return minor > floorMinor;
  if (patch !== floorPatch) return patch > floorPatch;
  return !prerelease;
}

function assertPatched(path, floor) {
  const { version } = packages[path];
  assert.ok(isPatched(version, floor), `${path} is ${version}; expected ${majorOf(floor)}.x at or above ${floor}`);
}

test("versions compare with a floor by SemVer precedence", () => {
  const floor = "5.9.4";
  for (const version of ["5.9.4", "5.9.4+build.1", "5.9.4+build-1", "5.9.5-rc.1", "5.9.10", "5.10.0"]) {
    assert.equal(isPatched(version, floor), true, `${version} is at or above ${floor}`);
  }
  for (const version of ["5.9.4-rc.1", "5.9.4-rc.1+build.1", "5.9.4-0", "5.9.3", "5.9.3+build.1", "5.8.9", "4.9.9", "6.0.0"]) {
    assert.equal(isPatched(version, floor), false, `${version} is not a patched 5.x`);
  }
});

const entries = reachableEntries();

for (const [name, floor] of Object.entries(direct)) {
  test(`the docs resolve ${name} at or above ${floor}`, () => {
    const path = resolveEntry(docs, name);
    assert.ok(path, `${name} is missing from package-lock.json`);
    assertPatched(path, floor);
  });
}

for (const [name, floor] of reachable) {
  test(`every ${name} ${majorOf(floor)}.x the docs can load is at or above ${floor}`, () => {
    const copies = entries.filter((path) =>
      path.endsWith(`node_modules/${name}`) && majorOf(packages[path].version) === majorOf(floor));
    assert.ok(copies.length > 0, `no ${name} ${majorOf(floor)}.x is reachable; update this list`);
    for (const path of copies) assertPatched(path, floor);
  });
}
