import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const docs = "mcpfn/docs";
const { packages } = JSON.parse(readFileSync(new URL("../../../package-lock.json", import.meta.url), "utf8"));

// Lowest patched release per major line. A newer release in the same line is fine.
// Lines that are not listed here (such as js-yaml 4) are not checked.
const direct = { vite: "6.4.6", "@sveltejs/kit": "2.70.4", "@sveltejs/adapter-cloudflare": "7.2.10" };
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

const parse = (version) => version.split("-")[0].split(".").map(Number);

function assertPatched(path, floor) {
  const { version } = packages[path];
  const [major, minor, patch] = parse(version);
  const [floorMajor, floorMinor, floorPatch] = parse(floor);
  assert.ok(
    major === floorMajor && (minor > floorMinor || (minor === floorMinor && patch >= floorPatch)),
    `${path} is ${version}; expected ${floorMajor}.x at or above ${floor}`,
  );
}

const entries = reachableEntries();

for (const [name, floor] of Object.entries(direct)) {
  test(`the docs resolve ${name} at or above ${floor}`, () => {
    const path = resolveEntry(docs, name);
    assert.ok(path, `${name} is missing from package-lock.json`);
    assertPatched(path, floor);
  });
}

for (const [name, floor] of reachable) {
  test(`every ${name} ${parse(floor)[0]}.x the docs can load is at or above ${floor}`, () => {
    const copies = entries.filter((path) =>
      path.endsWith(`node_modules/${name}`) && parse(packages[path].version)[0] === parse(floor)[0]);
    assert.ok(copies.length > 0, `no ${name} ${parse(floor)[0]}.x is reachable; update this list`);
    for (const path of copies) assertPatched(path, floor);
  });
}
