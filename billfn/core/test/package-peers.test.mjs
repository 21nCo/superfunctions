import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

const lock = readJson('package-lock.json').packages;
const core = readJson('billfn/core/package.json');
const packages = readdirSync(new URL('billfn/', root))
  .map((directory) => `billfn/${directory}`)
  .filter((path) => existsSync(new URL(`${path}/package.json`, root)))
  .map((path) => ({ path, manifest: readJson(`${path}/package.json`) }));
const namesCore = (manifest) =>
  ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some((field) => manifest[field]?.[CORE]);
const consumers = packages.filter(({ manifest }) => !manifest.private && manifest.name !== 'billfn' && namesCore(manifest));

test('every published package that uses core has a recorded minimum core', () => {
  assert.deepEqual(consumers.map(({ manifest }) => manifest.name).sort(), Object.keys(FLOORS).sort());
});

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
  const bare = readJson('billfn/bare/package.json');
  assert.equal(bare.dependencies[CORE], core.version);
  assert.equal(bare.peerDependencies?.[CORE], undefined);
  assert.equal(lock['billfn/bare'].dependencies[CORE], core.version);
});
