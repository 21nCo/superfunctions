import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import semver from 'semver';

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

const lock = readJson('package-lock.json').packages;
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
    // The lockfile entry is what npm resolves in this repository, so it must say the same as the manifest.
    for (const [source, entry] of [['manifest', manifest], ['lockfile', lock[path]]]) {
      assert.equal(entry.dependencies?.[CORE], undefined, `${source} dependencies`);
      assert.equal(entry.optionalDependencies?.[CORE], undefined, `${source} optionalDependencies`);
      assert.notEqual(entry.peerDependenciesMeta?.[CORE]?.optional, true, `${source} optional peer`);
      assert.equal(entry.peerDependencies?.[CORE], manifest.peerDependencies?.[CORE], `${source} peerDependencies`);
      assert.equal(entry.devDependencies?.[CORE], manifest.peerDependencies?.[CORE], `${source} devDependencies`);
      assert.equal(entry.version, manifest.version, `${source} version`);
    }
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
  for (const [source, entry] of [['manifest', readJson('billfn/bare/package.json')], ['lockfile', lock['billfn/bare']]]) {
    assert.equal(entry.dependencies?.[CORE], core.version, `${source} dependencies`);
    // npm lets an optional entry override the exact dependency of the same name.
    assert.equal(entry.optionalDependencies?.[CORE], undefined, `${source} optionalDependencies`);
    assert.equal(entry.peerDependencies?.[CORE], undefined, `${source} peerDependencies`);
  }
});
