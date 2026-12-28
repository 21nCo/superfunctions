import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { parseAllDocuments } from 'yaml';
import { pnpmPackageGraph, readPnpmLock } from '../../../scripts/workspace-lock.mjs';

const root = new URL('../../../', import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const CORE = '@billfn/core';

/** The oldest core each package works with, and the newest core release line before it, which it must refuse. */
const FLOORS = {
  '@billfn/admin': { floor: '0.9.0', below: '0.8.1' },
  '@billfn/client': { floor: '0.9.0', below: '0.8.1' },
  '@billfn/provider-apple': { floor: '0.10.2', below: '0.10.1' },
  '@billfn/provider-dodo': { floor: '0.10.2', below: '0.10.1' },
  '@billfn/svelte': { floor: '0.9.0', below: '0.8.1' }
};

/** Published packages that do not use core. A test below checks that neither their manifest nor their source names it. */
const WITHOUT_CORE = ['@billfn/swift-bridge'];

const lock = pnpmPackageGraph(readPnpmLock(fileURLToPath(root), parseAllDocuments)).packages;
const core = readJson('billfn/core/package.json');
const packages = readdirSync(new URL('billfn/', root))
  .map((directory) => `billfn/${directory}`)
  .filter((path) => existsSync(new URL(`${path}/package.json`, root)))
  .map((path) => ({ path, manifest: readJson(`${path}/package.json`) }));
// Every published package except core itself and the bare package, which pins core exactly.
const published = packages.filter(({ manifest }) => !manifest.private && ![CORE, 'billfn'].includes(manifest.name));
const consumers = published.filter(({ manifest }) => !WITHOUT_CORE.includes(manifest.name));

test('every published package has a recorded minimum core or is recorded as not using core', () => {
  assert.deepEqual(published.map(({ manifest }) => manifest.name).sort(), [...Object.keys(FLOORS), ...WITHOUT_CORE].sort());
});

for (const { path, manifest } of published.filter(({ manifest }) => WITHOUT_CORE.includes(manifest.name))) {
  test(`${manifest.name} does not use core`, () => {
    for (const [source, entry] of [['manifest', manifest], ['lockfile', lock[path]]]) {
      assert.equal(JSON.stringify(entry).includes(CORE), false, source);
    }
    const sources = readdirSync(new URL(`${path}/src/`, root), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    assert.ok(sources.length > 0, 'no source files');
    for (const { parentPath, name } of sources) {
      assert.equal(readFileSync(join(parentPath, name), 'utf8').includes(CORE), false, name);
    }
  });
}

for (const { path, manifest } of consumers) {
  test(`${manifest.name} takes core from the app as a required peer`, () => {
    // pnpm records the development dependency in its importer. Published peer metadata lives in the manifest.
    for (const [source, entry] of [['manifest', manifest], ['lockfile', lock[path]]]) {
      assert.equal(entry.dependencies?.[CORE], undefined, `${source} dependencies`);
      assert.equal(entry.optionalDependencies?.[CORE], undefined, `${source} optionalDependencies`);
      assert.equal(entry.devDependencies?.[CORE], manifest.peerDependencies?.[CORE], `${source} devDependencies`);
    }
    assert.notEqual(manifest.peerDependenciesMeta?.[CORE]?.optional, true, 'optional peer');
    assert.equal(lock[path].targets[CORE], 'billfn/core', 'locked workspace core');
  });

  test(`${manifest.name} refuses a core below its minimum`, () => {
    const range = manifest.peerDependencies?.[CORE];
    const { floor, below } = FLOORS[manifest.name];
    assert.ok(range, 'no core peer range');
    assert.equal(semver.minVersion(range).version, floor);
    assert.equal(semver.satisfies(below, range), false, `${below} must not satisfy ${range}`);
    assert.equal(semver.satisfies(core.version, range), true, `${core.version} must satisfy ${range}`);
  });
}

test('the bare package pins the exact core version', () => {
  const manifest = readJson('billfn/bare/package.json');
  for (const [source, entry] of [['manifest', manifest], ['lockfile', lock['billfn/bare']]]) {
    assert.equal(entry.dependencies?.[CORE], core.version, `${source} dependencies`);
    assert.equal(entry.optionalDependencies?.[CORE], undefined, `${source} optionalDependencies`);
  }
  assert.equal(manifest.peerDependencies?.[CORE], undefined, 'peerDependencies');
  assert.equal(lock['billfn/bare'].targets[CORE], 'billfn/core', 'locked workspace core');
});
