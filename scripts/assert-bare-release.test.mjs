import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { BareReleaseError, EXCEPTIONS_FILE, FRONT_DOOR_TEST_TEMPLATE, SHIM_FILE, SHIM_TEMPLATE, TEMPLATE, assertBareRelease, assertPublished, checkBareManifests, checkFrontDoorRelease, checkPackedBare, frontDoorOf, loadBareExceptions, loadBareProductList } from './assert-bare-release.mjs';
import { ReleaseTargetError, loadReleaseTargets } from './resolve-release-tag.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A checkout with a product: @fixture/core, @fixture/cli (bins fixture and fx) and the bare package `fixture`
 * (core export plus the shim), all at 1.2.3. `overrides` replaces whole manifest fields of the bare package.
 */
function product(t, { overrides = {}, entry = {}, cliVersion = '1.2.3', coreVersion = '1.2.3' } = {}) {
  const root = tempDir(t, 'bare-release-');
  writeJson(path.join(root, 'core/package.json'), { name: '@fixture/core', version: coreVersion });
  writeJson(path.join(root, 'cli/package.json'), { name: '@fixture/cli', version: cliVersion, bin: { fixture: './dist/cli.js', fx: './dist/cli.js' }, frontDoorCli: { checksExpectedVersion: true } });
  writeJson(path.join(root, 'bare/package.json'), {
    name: 'fixture',
    version: '1.2.3',
    type: 'module',
    exports: TEMPLATE.exports,
    bin: { fixture: './bin/cli.mjs', fx: './bin/cli.mjs' },
    files: ['bin', 'index.js', 'index.d.ts'],
    frontDoor: { cli: '@fixture/cli' },
    scripts: { test: TEMPLATE.testScript },
    dependencies: { '@fixture/core': '1.2.3' },
    devDependencies: { '@fixture/cli': '1.2.3' },
    ...overrides,
  });
  mkdirSync(path.join(root, 'bare/bin'));
  mkdirSync(path.join(root, 'bare/test'));
  cpSync(FRONT_DOOR_TEST_TEMPLATE, path.join(root, 'bare', TEMPLATE.testFile));
  for (const [file, content] of Object.entries(TEMPLATE.reexportFiles)) writeFileSync(path.join(root, 'bare', file), content('@fixture/core'));
  cpSync(SHIM_TEMPLATE, path.join(root, 'bare', SHIM_FILE));
  writeJson(path.join(root, 'release-packages.json'), [
    { slug: 'fixture-core', path: 'core', name: '@fixture/core' },
    { slug: 'fixture-cli', path: 'cli', name: '@fixture/cli' },
    { slug: 'fixture', path: 'bare', name: 'fixture', kind: 'bare', core: 'fixture-core', cli: 'fixture-cli', ...entry },
  ]);
  return root;
}

async function bareTarget(root) {
  const targets = await loadReleaseTargets({ root });
  return { target: targets.find(target => target.bare), targets };
}

async function problemsOf(root) {
  const { target, targets } = await bareTarget(root);
  try {
    await checkBareManifests({ root, target, targets });
    return [];
  } catch (error) {
    assert.ok(error instanceof BareReleaseError && error.code === 'misaligned', error.message);
    return error.details.problems;
  }
}

const registryAnswering = answers => async url => {
  const answer = answers[url];
  if (answer === undefined) return new Response('{}', { status: 404 });
  return new Response(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer), { status: 200 });
};

const publishedCli = { name: '@fixture/cli', version: '1.2.3', bin: { fixture: './dist/cli.js', fx: './dist/cli.js' }, frontDoorCli: { checksExpectedVersion: true } };

test('release targets: a bare entry names existing, non-bare core and CLI slugs', async t => {
  const root = product(t);
  const { target } = await bareTarget(root);
  assert.deepEqual(target.bare, { core: 'fixture-core', cli: 'fixture-cli' });
  const rejects = async (entry, pattern) => {
    const broken = product(t, { entry });
    await assert.rejects(loadReleaseTargets({ root: broken }), error => error instanceof ReleaseTargetError && error.code === 'invalid-bare-target' && pattern.test(error.message));
  };
  await rejects({ kind: 'facade' }, /"kind" must be "bare"/);
  await rejects({ core: undefined, cli: undefined }, /needs a "core" or a "cli"/);
  await rejects({ cli: 'fixture' }, /not the bare package itself/);
  await rejects({ cli: 'missing-cli' }, /"missing-cli", which has no release target/);
  await rejects({ core: '' }, /"core" must be a release slug/);
  await rejects({ name: '@fixture/bare' }, /unscoped npm name/);
  await rejects({ core: 'fixture' }, /a bare package that is the core itself is not supported/);
  const plain = tempDir(t, 'bare-release-plain-');
  writeJson(path.join(plain, 'release-packages.json'), [{ slug: 'lib', path: 'lib', name: 'lib', cli: 'lib-cli' }]);
  await assert.rejects(loadReleaseTargets({ root: plain }), /apply only to "kind": "bare"/);
  const chained = product(t);
  const entries = JSON.parse(readFileSync(path.join(chained, 'release-packages.json'), 'utf8'));
  entries.push({ slug: 'other', path: 'bare', name: 'other', kind: 'bare', cli: 'fixture' });
  writeJson(path.join(chained, 'release-packages.json'), entries);
  await assert.rejects(loadReleaseTargets({ root: chained }), /"fixture", which is itself a bare release target/);
});

test('manifests: core, CLI and bare package at one version, pinned exactly, with the shared shim', async t => {
  const root = product(t);
  const { target, targets } = await bareTarget(root);
  assert.deepEqual(await checkBareManifests({ root, target, targets }), {
    version: '1.2.3',
    packages: [
      { slug: 'fixture-core', name: '@fixture/core', version: '1.2.3', forbid: ['@fixture/cli'] },
      { slug: 'fixture-cli', name: '@fixture/cli', version: '1.2.3', bins: ['fixture', 'fx'] },
    ],
  });
});

test('manifests: anything but the template shape, or drift from the core and CLI, is refused', async t => {
  const expectProblem = async (options, pattern) => {
    const problems = await problemsOf(product(t, options));
    assert.ok(problems.some(problem => pattern.test(problem)), `expected ${pattern} in ${JSON.stringify(problems)}`);
  };
  await expectProblem({ coreVersion: '1.2.2' }, /core @fixture\/core is at 1\.2\.2, not 1\.2\.3/);
  await expectProblem({ cliVersion: '1.3.0' }, /cli @fixture\/cli is at 1\.3\.0, not 1\.2\.3/);
  // Dependencies: exactly the pinned core.
  await expectProblem({ overrides: { dependencies: { '@fixture/core': '^1.2.3' } } }, /dependencies must be \{"@fixture\/core":"1\.2\.3"\}/);
  await expectProblem({ overrides: { dependencies: { '@fixture/core': '1.2.3', '@fixture/cli': '1.2.3' } } }, /dependencies must be \{"@fixture\/core":"1\.2\.3"\}/);
  await expectProblem({ overrides: { dependencies: { '@fixture/core': '1.2.3', 'cli-alias': 'npm:@fixture/cli@1.2.3' } } }, /dependencies must be/);
  for (const field of ['optionalDependencies', 'peerDependencies']) {
    await expectProblem({ overrides: { [field]: { '@fixture/core': '1.2.2' } } }, new RegExp(`${field} must be nothing`));
  }
  // Module entry: exactly the template's exports, type module, no main or imports.
  for (const exports of [{ '.': './index.js' }, { '.': './index.js', types: './index.d.ts' }, { '.': { import: './index.js' } }, undefined]) {
    await expectProblem({ overrides: { exports } }, /exports must be \{"\.":\{"types":"\.\/index\.d\.ts","import":"\.\/index\.js","default":"\.\/index\.js"\}\}/);
  }
  await expectProblem({ overrides: { main: './bin/cli.mjs' } }, /main must be nothing \(the template resolves only through exports\)/);
  await expectProblem({ overrides: { type: 'commonjs' } }, /type must be "module"/);
  await expectProblem({ overrides: { imports: { '#x': './x.js' } } }, /imports must be nothing/);
  // Bins: exactly the template's path, named after the package, aliases of the CLI's own bin.
  await expectProblem({ overrides: { frontDoor: { cli: '@fixture/other' } } }, /frontDoor must be \{"cli":"@fixture\/cli"\}/);
  await expectProblem({ overrides: { bin: { fx: './bin/cli.mjs' } } }, /bin must map "fixture"/);
  await expectProblem({ overrides: { bin: { fixture: './bin/cli.mjs', fixturectl: './bin/cli.mjs' } } }, /"fixturectl" bin with the same file/);
  await expectProblem({ overrides: { bin: { fixture: 'bin/cli.mjs' } } }, /bin "fixture" must be "\.\/bin\/cli\.mjs"/);
  await expectProblem({ overrides: { files: ['index.js'] } }, /files must include bin\/cli\.mjs/);
  // The front-door test: the template's script and file, and the CLI as the only devDependency.
  await expectProblem({ overrides: { scripts: { test: 'node --test' } } }, /scripts\.test must be "node --test test\/front-door\.test\.mjs"/);
  await expectProblem({ overrides: { devDependencies: undefined } }, /devDependencies must be \{"@fixture\/cli":"1\.2\.3"\}/);
  await expectProblem({ overrides: { devDependencies: { '@fixture/cli': '1.2.3', vitest: '^3.0.0' } } }, /devDependencies must be/);
  const testEdited = product(t);
  writeFileSync(path.join(testEdited, 'bare', TEMPLATE.testFile), `${readFileSync(FRONT_DOOR_TEST_TEMPLATE, 'utf8')}// local change\n`);
  assert.ok((await problemsOf(testEdited)).some(problem => /differs from the shared front-door test template/.test(problem)));
  rmSync(path.join(testEdited, 'bare', TEMPLATE.testFile));
  assert.ok((await problemsOf(testEdited)).some(problem => /test\/front-door\.test\.mjs is missing/.test(problem)));

  const reexport = product(t);
  writeFileSync(path.join(reexport, 'bare/index.js'), "export * from '@fixture/core';\nexport const extra = 1;\n");
  assert.ok((await problemsOf(reexport)).some(problem => /index\.js must be exactly/.test(problem)));
  rmSync(path.join(reexport, 'bare/index.d.ts'));
  assert.ok((await problemsOf(reexport)).some(problem => /index\.d\.ts must be exactly/.test(problem)));

  const unchecked = product(t);
  writeJson(path.join(unchecked, 'cli/package.json'), { name: '@fixture/cli', version: '1.2.3', bin: { fixture: './dist/cli.js', fx: './dist/cli.js' } });
  assert.ok((await problemsOf(unchecked)).some(problem => /its CLI @fixture\/cli must check BARE_EXPECTED_CLI at startup/.test(problem)));

  const edited = product(t);
  writeFileSync(path.join(edited, 'bare', SHIM_FILE), `${readFileSync(SHIM_TEMPLATE, 'utf8')}// local change\n`);
  assert.ok((await problemsOf(edited)).some(problem => /differs from the shared shim template/.test(problem)));
  const missing = product(t);
  rmSync(path.join(missing, 'bare', SHIM_FILE));
  assert.ok((await problemsOf(missing)).some(problem => /bin\/cli\.mjs is missing/.test(problem)));

  // Installing the core must not install the CLI.
  const coreDependsOnCli = product(t);
  writeJson(path.join(coreDependsOnCli, 'core/package.json'), { name: '@fixture/core', version: '1.2.3', dependencies: { 'the-cli': 'NPM:@fixture/cli@1.2.3' } });
  assert.ok((await problemsOf(coreDependsOnCli)).some(problem => /its core @fixture\/core must not depend on its CLI \(dependencies\["the-cli"\]\)/.test(problem)));
  writeJson(path.join(coreDependsOnCli, 'core/package.json'), { name: '@fixture/core', version: '1.2.3', peerDependencies: { '@fixture/cli': '1.2.3' } });
  assert.ok((await problemsOf(coreDependsOnCli)).some(problem => /must not depend on its CLI \(peerDependencies\["@fixture\/cli"\]\)/.test(problem)));
  writeJson(path.join(coreDependsOnCli, 'core/package.json'), { name: '@fixture/core', version: '1.2.3', peerDependencies: { '@fixture/cli': '1.2.3' }, peerDependenciesMeta: { '@fixture/cli': { optional: true } } });
  assert.deepEqual(await problemsOf(coreDependsOnCli), []);
});

test('manifests: a CLI-only bare package has no module entry and depends on exactly its CLI', async t => {
  const cliOnly = { core: undefined };
  const shape = { exports: undefined, files: ['bin'], dependencies: { '@fixture/cli': '1.2.3' }, devDependencies: undefined };
  assert.deepEqual(await problemsOf(product(t, { entry: cliOnly, overrides: shape })), []);
  const ranged = await problemsOf(product(t, { entry: cliOnly, overrides: { ...shape, dependencies: { '@fixture/cli': '~1.2.3' } } }));
  assert.ok(ranged.some(problem => /dependencies must be \{"@fixture\/cli":"1\.2\.3"\}/.test(problem)));
  const withExports = await problemsOf(product(t, { entry: cliOnly, overrides: { ...shape, exports: TEMPLATE.exports } }));
  assert.ok(withExports.some(problem => /exports must be nothing \(a CLI-only bare package exports no modules\)/.test(problem)));
  const withMain = await problemsOf(product(t, { entry: cliOnly, overrides: { ...shape, main: './bin/cli.mjs' } }));
  assert.ok(withMain.some(problem => /main must be nothing/.test(problem)));
  const overridden = await problemsOf(product(t, { entry: cliOnly, overrides: { ...shape, optionalDependencies: { '@fixture/cli': '1.2.2' } } }));
  assert.ok(overridden.some(problem => /optionalDependencies must be nothing/.test(problem)));
});

test('manifests: a core-only bare package re-exports its core and has no bin', async t => {
  const coreOnly = { entry: { cli: undefined }, overrides: { bin: undefined, frontDoor: undefined, devDependencies: undefined, files: ['index.js', 'index.d.ts'] } };
  assert.deepEqual(await problemsOf(product(t, coreOnly)), []);
  const strayFrontDoor = product(t, { entry: { cli: undefined }, overrides: { bin: undefined, devDependencies: undefined } });
  assert.ok((await problemsOf(strayFrontDoor)).some(problem => /frontDoor applies only/.test(problem)));
  const strayBin = product(t, { entry: { cli: undefined }, overrides: { frontDoor: undefined, devDependencies: undefined } });
  assert.ok((await problemsOf(strayBin)).some(problem => /bin applies only/.test(problem)));
  const strayDev = product(t, { ...coreOnly, overrides: { ...coreOnly.overrides, devDependencies: { '@fixture/cli': '1.2.3' } } });
  assert.ok((await problemsOf(strayDev)).some(problem => /devDependencies must be nothing/.test(problem)));
});

test('front-door test template: passes against an importable core and a CLI at the version, fails otherwise', t => {
  const root = tempDir(t, 'bare-front-door-');
  const bare = path.join(root, 'node_modules/fixture');
  writeJson(path.join(bare, 'package.json'), { name: 'fixture', version: '1.2.3', type: 'module', exports: TEMPLATE.exports, bin: { fixture: './bin/cli.mjs' }, frontDoor: { cli: '@fixture/cli' }, dependencies: { '@fixture/core': '1.2.3' } });
  for (const [file, content] of Object.entries(TEMPLATE.reexportFiles)) writeFileSync(path.join(bare, file), content('@fixture/core'));
  mkdirSync(path.join(bare, 'bin'));
  cpSync(SHIM_TEMPLATE, path.join(bare, SHIM_FILE));
  mkdirSync(path.join(bare, 'test'));
  cpSync(FRONT_DOOR_TEST_TEMPLATE, path.join(bare, TEMPLATE.testFile));
  const core = path.join(root, 'node_modules/@fixture/core');
  const writeCore = exports => {
    writeJson(path.join(core, 'package.json'), { name: '@fixture/core', version: '1.2.3', type: 'module', exports });
    writeFileSync(path.join(core, 'index.js'), 'export const answer = 42;\nexport function ask() { return answer; }\n');
    writeFileSync(path.join(core, 'index.cjs'), 'exports.answer = 42;\n');
  };
  // A CLI that prints its version for --version.
  const cli = path.join(root, 'node_modules/@fixture/cli');
  const writeVersionCli = version => {
    writeJson(path.join(cli, 'package.json'), { name: '@fixture/cli', version, type: 'module', bin: { fixture: './cli.mjs' } });
    writeFileSync(path.join(cli, 'cli.mjs'), `if (process.argv.includes('--version')) console.log(${JSON.stringify(version)});\n`);
  };
  // NODE_TEST_CONTEXT, which this runner sets, would make the inner node --test report to it instead of exiting non-zero.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = () => spawnSync(process.execPath, ['--test', TEMPLATE.testFile], { cwd: bare, encoding: 'utf8', env: { ...env, npm_execpath: '' } });
  writeCore({ '.': './index.js' });
  writeVersionCli('1.2.3');
  const passing = run();
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);
  // A core that only a require can load.
  writeCore({ '.': { require: './index.cjs' } });
  assert.notEqual(run().status, 0);
  writeCore({ '.': './index.js' });
  // No CLI installed at the version: even with an npm that would supply it, the bin fails.
  writeVersionCli('1.2.2');
  assert.notEqual(run().status, 0);
  const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
  const withNpm = spawnSync(process.execPath, ['--test', TEMPLATE.testFile], { cwd: bare, encoding: 'utf8', env: { ...env, npm_execpath: npm.npmCli } });
  assert.notEqual(withNpm.status, 0);
  assert.throws(() => npm.args(), /ENOENT/);
});

test('registry: the core and CLI must already be on npm at the version', async () => {
  const packages = [
    { slug: 'fixture-core', name: '@fixture/core', version: '1.2.3', forbid: ['@fixture/cli'] },
    { slug: 'fixture-cli', name: '@fixture/cli', version: '1.2.3', bins: ['fixture', 'fx'] },
  ];
  const registry = 'https://registry.example.test/';
  const urls = [];
  const published = {
    'https://registry.example.test/@fixture%2fcore/1.2.3': { name: '@fixture/core', version: '1.2.3' },
    'https://registry.example.test/@fixture%2fcli/1.2.3': { ...publishedCli, bin: { fixture: 'dist/cli.js', fx: './dist/cli.js' } },
  };
  const fetch = async (url, init) => {
    urls.push(url);
    return registryAnswering(published)(url, init);
  };
  await assertPublished(packages, { registry, fetch });
  assert.deepEqual(urls, Object.keys(published));
  const coreWithCli = { ...published, 'https://registry.example.test/@fixture%2fcore/1.2.3': { name: '@fixture/core', version: '1.2.3', optionalDependencies: { '@fixture/cli': '1.2.3' } } };
  await assert.rejects(assertPublished(packages, { registry, fetch: registryAnswering(coreWithCli) }), /@fixture\/core@1\.2\.3 on npm depends on @fixture\/cli \(optionalDependencies\["@fixture\/cli"\]\)/);
  const onlyCore = registryAnswering({ 'https://registry.example.test/@fixture%2fcore/1.2.3': published['https://registry.example.test/@fixture%2fcore/1.2.3'] });
  await assert.rejects(assertPublished(packages, { registry, fetch: onlyCore }), error => error.code === 'not-published' && /release fixture-cli-v1\.2\.3 first/.test(error.message));
  await assert.rejects(assertPublished(packages, { registry, fetch: async () => new Response('', { status: 503 }) }), error => error.code === 'registry-unavailable' && /503/.test(error.message));
  await assert.rejects(assertPublished(packages, { registry, fetch: async () => { throw new Error('offline'); } }), error => error.code === 'registry-unavailable' && /offline/.test(error.message));
  const wrong = async () => new Response(JSON.stringify({ name: '@fixture/core', version: '1.2.2' }), { status: 200 });
  await assert.rejects(assertPublished(packages, { registry, fetch: wrong }), /returned @fixture\/core@1\.2\.2/);

  // The published CLI must declare that it checks BARE_EXPECTED_CLI, as the checkout does.
  const undeclared = { ...published, 'https://registry.example.test/@fixture%2fcli/1.2.3': { ...publishedCli, frontDoorCli: undefined } };
  await assert.rejects(assertPublished(packages, { registry, fetch: registryAnswering(undeclared) }), /does not declare that it checks BARE_EXPECTED_CLI/);

  // The published CLI must have the bins the bare package runs, on one file.
  const cliUrl = 'https://registry.example.test/@fixture%2fcli/1.2.3';
  for (const bin of [undefined, { legacy: 'dist/cli.js' }, { fixture: 'dist/cli.js' }, { fixture: 'dist/cli.js', fx: 'dist/other.js' }]) {
    const answers = { ...published, [cliUrl]: { ...publishedCli, bin } };
    await assert.rejects(assertPublished(packages, { registry, fetch: registryAnswering(answers) }), error => error.code === 'not-published' && /does not have the bins fixture, fx/.test(error.message));
  }
});

test('packed tarball: keeps the checked manifest fields, template files and the shared shim', async t => {
  const root = product(t);
  const dir = path.join(root, 'bare');
  const pack = () => path.join(root, JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', root], { cwd: dir, encoding: 'utf8' }))[0].filename);
  const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const reexport = { kind: 'reexport', core: '@fixture/core' };
  const tarball = pack();
  await checkPackedBare({ tarball, manifest, ...reexport });
  for (const [field, value] of [['dependencies', { '@fixture/core': '1.2.2' }], ['type', 'commonjs'], ['imports', { '#x': './x.js' }], ['main', './bin/cli.mjs'], ['bundleDependencies', true], ['bundledDependencies', ['@fixture/core']]]) {
    await assert.rejects(checkPackedBare({ tarball, manifest: { ...manifest, [field]: value }, ...reexport }), new RegExp(`changed ${field}`));
  }
  await assert.rejects(checkPackedBare({ tarball, manifest: { ...manifest, bin: { fixture: './bin/cli.mjs' } }, ...reexport }), /changed bin/);
  writeFileSync(path.join(dir, 'index.js'), 'export {};\n');
  await assert.rejects(checkPackedBare({ tarball: pack(), manifest, ...reexport }), /has no index\.js re-exporting @fixture\/core/);
  writeFileSync(path.join(dir, 'index.js'), TEMPLATE.reexportFiles['index.js']('@fixture/core'));
  writeFileSync(path.join(dir, SHIM_FILE), `${readFileSync(SHIM_TEMPLATE, 'utf8')}// changed\n`);
  await assert.rejects(checkPackedBare({ tarball: pack(), manifest, ...reexport }), /differs from the shared shim template/);
  cpSync(SHIM_TEMPLATE, path.join(dir, SHIM_FILE));

  // CLI-only: no file Node's legacy resolution would import.
  const cliOnlyManifest = { ...manifest, exports: undefined, files: ['bin', 'index.js'] };
  writeJson(path.join(dir, 'package.json'), cliOnlyManifest);
  await assert.rejects(checkPackedBare({ tarball: pack(), manifest: cliOnlyManifest, kind: 'cli-only' }), /is CLI-only but ships index\.js/);
  const cleanCliOnly = { ...cliOnlyManifest, files: ['bin'] };
  writeJson(path.join(dir, 'package.json'), cleanCliOnly);
  await checkPackedBare({ tarball: pack(), manifest: cleanCliOnly, kind: 'cli-only' });
});

test('gate: a bare tag needs aligned manifests and published scoped packages; other tags pass through', async t => {
  const root = product(t);
  const answers = {
    'https://registry.npmjs.org/@fixture%2fcore/1.2.3': { name: '@fixture/core', version: '1.2.3' },
    'https://registry.npmjs.org/@fixture%2fcli/1.2.3': publishedCli,
  };
  const result = await assertBareRelease('fixture-v1.2.3', { root, fetch: registryAnswering(answers) });
  assert.equal(result.bare, true);
  assert.equal(result.version, '1.2.3');
  await assert.rejects(assertBareRelease('fixture-v1.2.3', { root, fetch: registryAnswering({}) }), /not on npm yet/);
  const neverAsked = async () => assert.fail('a non-bare release must not reach the registry');
  assert.deepEqual(await assertBareRelease('fixture-core-v1.2.3', { root, fetch: neverAsked }), {
    bare: false,
    frontDoor: { product: 'fixture', version: '1.2.3', via: 'same-release', bareSlug: 'fixture' },
  });
  const drifted = product(t, { cliVersion: '1.2.4' });
  await assert.rejects(assertBareRelease('fixture-v1.2.3', { root: drifted, fetch: neverAsked }), /not 1\.2\.3/);

  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, 'assert-bare-release.mjs'), 'fixture-core-v1.2.3', '--root', root], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /the bare package fixture is at this version too; unless it is already on npm, release fixture-v1\.2\.3 once/);
  writeJson(path.join(root, 'other/package.json'), { name: '@fixture/other', version: '0.1.0' });
  const entries = JSON.parse(readFileSync(path.join(root, 'release-packages.json'), 'utf8'));
  writeJson(path.join(root, 'release-packages.json'), [...entries, { slug: 'fixture-other', path: 'other', name: '@fixture/other' }]);
  assert.deepEqual(await assertBareRelease('fixture-other-v0.1.0', { root, fetch: neverAsked }), { bare: false, frontDoor: null });
  const other = spawnSync(process.execPath, [path.join(import.meta.dirname, 'assert-bare-release.mjs'), 'fixture-other-v0.1.0', '--root', root], { encoding: 'utf8' });
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stdout, /not a bare package release or a product's scoped core or CLI/);
});

/**
 * The product checkout without its bare release target (the bare package's files stay but are not released), with
 * `exceptions` written to EXCEPTIONS_FILE when given.
 */
function productWithoutBare(t, { exceptions, ...options } = {}) {
  const root = product(t, options);
  const entries = JSON.parse(readFileSync(path.join(root, 'release-packages.json'), 'utf8'));
  writeJson(path.join(root, 'release-packages.json'), entries.filter(entry => entry.kind !== 'bare'));
  if (exceptions !== undefined) writeJson(path.join(root, EXCEPTIONS_FILE), exceptions);
  return root;
}

const bareMissing = error => error instanceof BareReleaseError && error.code === 'bare-missing';

test('core or CLI release: refused when the product has no bare package in the release or on npm', async t => {
  const root = productWithoutBare(t);
  for (const tag of ['fixture-core-v1.2.3', 'fixture-cli-v1.2.3']) {
    await assert.rejects(assertBareRelease(tag, { root, fetch: registryAnswering({}) }), error => bareMissing(error) && /bare package fixture is not at 1\.2\.3/.test(error.message) && /"kind": "bare"/.test(error.message));
  }
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, 'assert-bare-release.mjs'), 'fixture-core-v1.2.3', '--root', root, '--registry', 'http://127.0.0.1:9'], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /Could not ask http:\/\/127\.0\.0\.1:9 for fixture@1\.2\.3/);

  // The bare target exists but stays behind the core, and its version is not on npm either.
  const behind = product(t, { coreVersion: '1.3.0' });
  writeJson(path.join(behind, 'cli/package.json'), { ...JSON.parse(readFileSync(path.join(behind, 'cli/package.json'), 'utf8')), version: '1.3.0' });
  await assert.rejects(assertBareRelease('fixture-core-v1.3.0', { root: behind, fetch: registryAnswering({}) }), error => bareMissing(error) && /set fixture \(bare\) to 1\.3\.0 and release fixture-v1\.3\.0 after @fixture\/core/.test(error.message));
  // The registry failing is never read as "not published".
  await assert.rejects(assertBareRelease('fixture-core-v1.3.0', { root: behind, fetch: async () => new Response('{}', { status: 503 }) }), error => error.code === 'registry-unavailable');
});

test('core or CLI release: passes when the bare package releases alongside at the version or is already on npm', async t => {
  const neverAsked = async () => assert.fail('an aligned release must not reach the registry');
  const aligned = product(t);
  for (const tag of ['fixture-core-v1.2.3', 'fixture-cli-v1.2.3']) {
    const { frontDoor } = await assertBareRelease(tag, { root: aligned, fetch: neverAsked });
    assert.deepEqual(frontDoor, { product: 'fixture', version: '1.2.3', via: 'same-release', bareSlug: 'fixture' });
  }
  // Released alongside means the bare package's own gate passes at that version: drift from the template is refused unless npm has it.
  const drifted = product(t, { overrides: { dependencies: { '@fixture/core': '^1.2.3' } } });
  await assert.rejects(assertBareRelease('fixture-core-v1.2.3', { root: drifted, fetch: registryAnswering({}) }), error => error.code === 'misaligned');

  const published = productWithoutBare(t);
  const answers = { 'https://registry.npmjs.org/fixture/1.2.3': { name: 'fixture', version: '1.2.3', dependencies: { '@fixture/core': '1.2.3' } } };
  assert.deepEqual((await assertBareRelease('fixture-cli-v1.2.3', { root: published, fetch: registryAnswering(answers) })).frontDoor, { product: 'fixture', version: '1.2.3', via: 'published' });

  // A package under the product's name that someone else published does not count.
  const strangers = { 'https://registry.npmjs.org/fixture/1.2.3': { name: 'fixture', version: '1.2.3', dependencies: { leftpad: '1.0.0' } } };
  await assert.rejects(assertBareRelease('fixture-cli-v1.2.3', { root: published, fetch: registryAnswering(strangers) }), error => bareMissing(error) && /not this product's front door/.test(error.message));

  const devOnly = { 'https://registry.npmjs.org/fixture/1.2.3': { name: 'fixture', version: '1.2.3', devDependencies: { '@fixture/core': '1.2.3' } } };
  await assert.rejects(assertBareRelease('fixture-cli-v1.2.3', { root: published, fetch: registryAnswering(devOnly) }), bareMissing);
  const ours = { 'https://registry.npmjs.org/fixture/1.2.3': { name: 'fixture', version: '1.2.3', dependencies: { '@fixture/core': '1.2.3' } } };

  // A bare package at the version that cannot release (private, or off the template) falls back to npm, then refuses.
  const privateBare = product(t, { overrides: { private: true } });
  await assert.rejects(assertBareRelease('fixture-core-v1.2.3', { root: privateBare, fetch: registryAnswering({}) }), error => error.code === 'misaligned' && /cannot release at 1\.2\.3: Cannot publish private package fixture/.test(error.message));
  const betaBare = product(t, { overrides: { publishConfig: { tag: 'beta' } } });
  await assert.rejects(assertBareRelease('fixture-core-v1.2.3', { root: betaBare, fetch: registryAnswering({}) }), error => error.code === 'misaligned' && /publishConfig\.tag beta conflicts/.test(error.message));
  const noManifest = product(t);
  rmSync(path.join(noManifest, 'bare/package.json'));
  await assert.rejects(assertBareRelease('fixture-core-v1.2.3', { root: noManifest, fetch: registryAnswering({}) }), error => error.code === 'misaligned' && /no readable bare\/package\.json/.test(error.message));
  assert.equal((await assertBareRelease('fixture-core-v1.2.3', { root: noManifest, fetch: registryAnswering(ours) })).frontDoor.via, 'published');
  assert.equal((await assertBareRelease('fixture-core-v1.2.3', { root: drifted, fetch: registryAnswering(ours) })).frontDoor.via, 'published');

  // Two bare packages cannot share one core.
  const shared = product(t);
  const sharedEntries = JSON.parse(readFileSync(path.join(shared, 'release-packages.json'), 'utf8'));
  writeJson(path.join(shared, 'release-packages.json'), [...sharedEntries, { slug: 'fixture2', path: 'bare', name: 'fixture2', kind: 'bare', core: 'fixture-core' }]);
  await assert.rejects(assertBareRelease('fixture-core-v1.2.3', { root: shared, fetch: neverAsked }), /more than one bare package \(fixture, fixture2\)/);

  // A bare entry's linked core counts whatever its name, like filefn's @filefn/server.
  const linked = product(t);
  writeJson(path.join(linked, 'core/package.json'), { name: '@fixture/server', version: '1.2.3' });
  const entries = JSON.parse(readFileSync(path.join(linked, 'release-packages.json'), 'utf8'));
  entries[0] = { ...entries[0], slug: 'fixture-server', name: '@fixture/server' };
  entries[2] = { ...entries[2], core: 'fixture-server' };
  writeJson(path.join(linked, 'release-packages.json'), entries);
  for (const [file, content] of Object.entries(TEMPLATE.reexportFiles)) writeFileSync(path.join(linked, 'bare', file), content('@fixture/server'));
  writeJson(path.join(linked, 'bare/package.json'), { ...JSON.parse(readFileSync(path.join(linked, 'bare/package.json'), 'utf8')), version: '1.2.4', dependencies: { '@fixture/server': '1.2.4' } });
  await assert.rejects(assertBareRelease('fixture-server-v1.2.3', { root: linked, fetch: registryAnswering({}) }), error => bareMissing(error) && /@fixture\/server@1\.2\.3 is fixture's scoped core/.test(error.message));
});

test('core or CLI release: any npm-valid scope is a product, including one starting with a hyphen', () => {
  assert.deepEqual(frontDoorOf({ slug: 'x-core', name: '@-x/core', path: 'x' }, []), { product: '-x', bare: null });
  assert.equal(frontDoorOf({ slug: 'x-util', name: '@x/util', path: 'x' }, []), null);
});

test('core or CLI release: an excepted product passes without a bare package, and only with a valid exception', async t => {
  const reason = 'npm refused the name fixture as too similar to an existing package.';
  const root = productWithoutBare(t, { exceptions: { exceptions: [{ product: 'fixture', reason }] } });
  const neverAsked = async () => assert.fail('an excepted product must not reach the registry');
  assert.deepEqual((await assertBareRelease('fixture-core-v1.2.3', { root, fetch: neverAsked })).frontDoor, { product: 'fixture', version: '1.2.3', via: 'exception', reason });
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, 'assert-bare-release.mjs'), 'fixture-cli-v1.2.3', '--root', root], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /fixture has no bare package \(scripts\/assert-bare-release\.exceptions\.json\): npm refused/);

  // Another product's exception does not cover this one.
  const unrelated = productWithoutBare(t, { exceptions: { exceptions: [{ product: 'otherfn', reason }] } });
  await assert.rejects(assertBareRelease('fixture-core-v1.2.3', { root: unrelated, fetch: registryAnswering({}) }), bareMissing);

  const invalid = async (exceptions, pattern, { withBare = false } = {}) => {
    const broken = withBare ? product(t) : productWithoutBare(t);
    writeJson(path.join(broken, EXCEPTIONS_FILE), exceptions);
    await assert.rejects(loadBareExceptions({ root: broken }), error => error.code === 'invalid-exceptions' && pattern.test(error.message));
  };
  await invalid([{ product: 'fixture', reason }], /"exceptions" array/);
  await invalid({ exceptions: [{ product: 'fixture' }] }, /exactly "product" and "reason"/);
  await invalid({ exceptions: [{ product: 'fixture', reason: ' ' }] }, /fixture needs a "reason"/);
  await invalid({ exceptions: [{ product: '@fixture/core', reason }] }, /unscoped npm name/);
  await invalid({ exceptions: [{ product: 'fixture', reason }, { product: 'fixture', reason }] }, /listed more than once/);
  await invalid({ exceptions: [{ product: 'fixture', reason }] }, /fixture has a release target, so it has a bare package/, { withBare: true });
  await invalid({ exceptions: [], missing: {} }, /"missing" must be an array/);
  await invalid({ exceptions: [], missing: [{ product: 'fixture', reason }] }, /exactly "product" and "issue"/);
  await invalid({ exceptions: [{ product: 'fixture', reason }], missing: [{ product: 'fixture', issue: 'FIX-1' }] }, /listed more than once/);
  // A product tracked as missing is not exempt.
  const tracked = productWithoutBare(t, { exceptions: { exceptions: [], missing: [{ product: 'fixture', issue: 'FIX-1' }] } });
  await assert.rejects(assertBareRelease('fixture-core-v1.2.3', { root: tracked, fetch: registryAnswering({}) }), bareMissing);
  const unparsable = productWithoutBare(t);
  mkdirSync(path.join(unparsable, 'scripts'), { recursive: true });
  writeFileSync(path.join(unparsable, EXCEPTIONS_FILE), '{');
  await assert.rejects(loadBareExceptions({ root: unparsable }), error => error.code === 'invalid-exceptions');
});

test('this checkout: every product with a scoped core or CLI has a bare package, an exception or a tracked gap', async () => {
  const targets = await loadReleaseTargets({ root: repoRoot });
  const { exceptions, missing } = await loadBareProductList({ root: repoRoot, targets });
  const neverAsked = async () => assert.fail('no registry');
  for (const target of targets) {
    const front = frontDoorOf(target, targets);
    if (front === null || front.bare !== null) continue;
    assert.ok(exceptions.has(front.product) || missing.has(front.product), `${target.name} belongs to ${front.product}, which has no bare release target; add one, or list ${front.product} in ${EXCEPTIONS_FILE} ("exceptions" if npm refused the name, else "missing" with its issue)`);
    if (exceptions.has(front.product)) assert.equal((await checkFrontDoorRelease({ root: repoRoot, target, version: '0.0.0', targets, fetch: neverAsked })).via, 'exception');
  }
  // A tracked gap is still refused at release.
  for (const product of missing.keys()) {
    const target = targets.find(candidate => candidate.name === `@${product}/core` || candidate.name === `@${product}/cli`);
    if (target) await assert.rejects(checkFrontDoorRelease({ root: repoRoot, target, version: '0.0.0', targets, fetch: registryAnswering({}) }), bareMissing);
  }
});

test('every bare entry of this checkout matches its core and CLI', async () => {
  const targets = await loadReleaseTargets({ root: repoRoot });
  for (const target of targets.filter(candidate => candidate.bare)) {
    await checkBareManifests({ root: repoRoot, target, targets });
  }
});

test('WatchFn core has a matching bare package in this release', async () => {
  const { version } = JSON.parse(readFileSync(path.join(repoRoot, 'watchfn/typescript/package.json'), 'utf8'));
  const result = await assertBareRelease(`watchfn-core-v${version}`, {
    root: repoRoot,
    fetch: registryAnswering({}),
  });
  assert.deepEqual(result, {
    bare: false,
    frontDoor: { product: 'watchfn', version, via: 'same-release', bareSlug: 'watchfn' },
  });
});

test('shim: imports only Node.js built-ins', () => {
  const source = readFileSync(SHIM_TEMPLATE, 'utf8');
  const specifiers = [...source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm), ...source.matchAll(/import\(\s*['"]([^'"]+)['"]/g)].map(match => match[1]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) assert.match(specifier, /^node:/);
  assert.doesNotMatch(source, /\brequire\(/);
});

/**
 * An installed bare package `fixture` (bins fixture and fx through the shim) at 1.2.3 under <root>/node_modules,
 * optionally with @fixture/cli installed beside it at `installedCli`.
 */
function installedProduct(t, { installedCli = '1.2.3' } = {}) {
  const root = tempDir(t, 'bare-shim-');
  const bare = path.join(root, 'node_modules/fixture');
  writeJson(path.join(bare, 'package.json'), { name: 'fixture', version: '1.2.3', type: 'module', bin: { fixture: './bin/cli.mjs', fx: './bin/cli.mjs' }, frontDoor: { cli: '@fixture/cli' } });
  mkdirSync(path.join(bare, 'bin'));
  cpSync(SHIM_TEMPLATE, path.join(bare, SHIM_FILE));
  if (installedCli) writeCli(path.join(root, 'node_modules/@fixture/cli'), installedCli, 'installed');
  return { root, shim: path.join(bare, SHIM_FILE) };
}

// A CLI whose bin checks BARE_EXPECTED_CLI as the README describes, then prints where it ran from, its argv and PATH,
// and exits with the code its first argument names.
function writeCli(dir, version, origin) {
  writeJson(path.join(dir, 'package.json'), { name: '@fixture/cli', version, type: 'module', bin: { fixture: './cli.mjs', fx: './cli.mjs' }, frontDoorCli: { checksExpectedVersion: true } });
  writeFileSync(
    path.join(dir, 'cli.mjs'),
    `import { fileURLToPath } from 'node:url';\n` +
      `const expected = process.env.BARE_EXPECTED_CLI;\n` +
      `if (expected?.startsWith('@fixture/cli@')) {\n` +
      `  if (expected !== '@fixture/cli@${version}') { console.error(\`expected @fixture/cli \${expected.slice(13)}, found ${version}; run npx \${expected}\`); process.exit(1); }\n` +
      `  delete process.env.BARE_EXPECTED_CLI;\n` +
      `}\n` +
      `console.log(JSON.stringify({ origin: ${JSON.stringify(origin)}, version: ${JSON.stringify(version)}, main: process.argv[1] === fileURLToPath(import.meta.url), args: process.argv.slice(2), path: process.env.PATH }));\n` +
      `process.exitCode = Number(process.argv[2] ?? 0);\n`,
  );
}

const runShim = (shim, args, env = {}, cwd = undefined) => {
  const result = spawnSync(process.execPath, [shim, ...args], { cwd, encoding: 'utf8', env: { ...process.env, npm_execpath: '', ...env } });
  return { ...result, output: result.stdout.trim() ? JSON.parse(result.stdout.trim().split('\n').at(-1)) : null };
};

/**
 * A stand-in npm-cli.js that records its arguments and installs the fixture at the requested prefix, or exits `status`.
 */
function fakeNpm(t, { fetchedCli, status = 1 } = {}) {
  const dir = tempDir(t, 'bare-shim-npm-');
  const cliDir = path.join(dir, 'cache/node_modules/@fixture/cli');
  if (fetchedCli) writeCli(cliDir, fetchedCli, 'fetched');
  const record = path.join(dir, 'args.json');
  writeFileSync(
    path.join(dir, 'npm-cli.js'),
    `const { cpSync, writeFileSync } = require('node:fs');\n` +
      `const path = require('node:path');\n` +
      `const args = process.argv.slice(2);\n` +
      `if (args[0] === 'prefix') { console.log(process.cwd()); process.exit(0); }\n` +
      `writeFileSync(${JSON.stringify(record)}, JSON.stringify(args));\n` +
      `if (${Boolean(fetchedCli)}) {\n` +
      `  cpSync(${JSON.stringify(cliDir)}, path.join(args[args.indexOf('--prefix') + 1], 'node_modules/@fixture/cli'), { recursive: true });\n` +
      `} else process.exitCode = ${status};\n`,
  );
  return { npmCli: path.join(dir, 'npm-cli.js'), args: () => JSON.parse(readFileSync(record, 'utf8')) };
}

test('shim: runs the installed CLI at its version with Node.js, with arguments, aliases and exit code', t => {
  const { root, shim } = installedProduct(t);
  const run = runShim(shim, ['3', '--flag', 'value with spaces']);
  assert.equal(run.status, 3, run.stderr);
  assert.deepEqual({ ...run.output, path: undefined }, { origin: 'installed', version: '1.2.3', main: true, args: ['3', '--flag', 'value with spaces'], path: undefined });
  assert.equal(runShim(shim, ['0']).status, 0);
  // fx is an alias: the same shim file, so the same CLI bin.
  assert.equal(runShim(path.join(root, 'node_modules/fixture', SHIM_FILE), ['0']).output.origin, 'installed');
});

test('shim: passes the environment to the installed CLI without logging it', t => {
  const { root, shim } = installedProduct(t);
  const fixtureKey = 'test-api-key';
  writeFileSync(path.join(root, 'node_modules/@fixture/cli/cli.mjs'),
    `console.log(JSON.stringify({ hasKey: process.env.TEST_API_KEY === ${JSON.stringify(fixtureKey)} }));\n`);
  const run = runShim(shim, [], { NODE_DEBUG: 'child_process', TEST_API_KEY: fixtureKey });
  assert.equal(run.status, 0);
  assert.equal(run.output.hasKey, true);
  assert.equal(run.stderr.includes(fixtureKey), false, 'the shim must keep environment values out of diagnostics');
});

test('shim: passes a CLI option value to the fetched CLI without giving it to npm', t => {
  const { shim } = installedProduct(t, { installedCli: null });
  const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
  const args = ['0', '--api-key', 'test-api-key'];
  const run = runShim(shim, args, { npm_execpath: npm.npmCli, NODE_DEBUG: 'child_process', TEST_API_KEY: 'test-environment-key' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.output.args, args);
  assert.equal(npm.args().includes('test-api-key'), false, 'npm must receive only the pinned package');
  assert.equal(run.stderr.includes('test-api-key'), false);
  assert.equal(run.stderr.includes('test-environment-key'), false);
});

test('shim: uses npm to install the pinned CLI and starts it directly', t => {
  const { shim } = installedProduct(t, { installedCli: '1.2.2' });
  const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
  const run = runShim(shim, ['4', 'status'], { npm_execpath: npm.npmCli });
  assert.equal(run.status, 4, run.stderr);
  assert.equal(run.output.origin, 'fetched');
  assert.deepEqual(run.output.args, ['4', 'status']);
  const npmArgs = npm.args();
  assert.deepEqual(npmArgs.slice(0, 2), ['install', '--prefix']);
  assert.deepEqual(npmArgs.slice(-2), ['--', '@fixture/cli@1.2.3']);
  assert.throws(() => lstatSync(npmArgs[2]), /ENOENT/, 'the temporary installation is removed');
});

test('shim: refuses a fetched CLI with a different version', t => {
  const { shim } = installedProduct(t, { installedCli: '1.2.2' });
  const npm = fakeNpm(t, { fetchedCli: '1.2.2' });
  const run = runShim(shim, ['0'], { npm_execpath: npm.npmCli });
  assert.equal(run.status, 1);
  assert.equal(run.output, null);
  assert.match(run.stderr, /npm did not install @fixture\/cli@1\.2\.3 with a valid fixture bin/);
});

test('shim: passes npm\'s exit code through when installation fails', t => {
  const { shim } = installedProduct(t, { installedCli: null });
  const npm = fakeNpm(t, { status: 7 });
  assert.equal(runShim(shim, [], { npm_execpath: npm.npmCli }).status, 7);
});

test('shim: exits by the signal that ended the CLI', { skip: process.platform === 'win32' }, t => {
  const { root, shim } = installedProduct(t);
  writeFileSync(path.join(root, 'node_modules/@fixture/cli/cli.mjs'), `process.kill(process.pid, 'SIGTERM');\n`);
  const run = spawnSync(process.execPath, [shim], { encoding: 'utf8', env: { ...process.env, npm_execpath: '' } });
  assert.ok(run.signal === 'SIGTERM' || run.status === 143, `status ${run.status}, signal ${run.signal}`);
});

test('shim: a bin path written with backslashes resolves as npm resolves it', t => {
  const { root, shim } = installedProduct(t, { installedCli: null });
  const cliDir = path.join(root, 'node_modules/@fixture/cli');
  writeCli(cliDir, '1.2.3', 'installed');
  mkdirSync(path.join(cliDir, 'dist'));
  cpSync(path.join(cliDir, 'cli.mjs'), path.join(cliDir, 'dist/cli.mjs'));
  rmSync(path.join(cliDir, 'cli.mjs'));
  writeJson(path.join(cliDir, 'package.json'), { name: '@fixture/cli', version: '1.2.3', type: 'module', bin: { fixture: 'dist\\cli.mjs' } });
  const run = runShim(shim, ['0']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.output.origin, 'installed');
});

test('shim: an installed bin that resolves outside its package is never run; npm runs the CLI instead', t => {
  const { root, shim } = installedProduct(t, { installedCli: null });
  const outside = path.join(root, 'elsewhere');
  writeCli(outside, '1.2.4', 'outside');
  const cliDir = path.join(root, 'node_modules/@fixture/cli');
  writeJson(path.join(cliDir, 'package.json'), { name: '@fixture/cli', version: '1.2.3', type: 'module', bin: { fixture: './cli.mjs' } });
  symlinkSync(path.join(outside, 'cli.mjs'), path.join(cliDir, 'cli.mjs'));
  const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
  const run = runShim(shim, ['0'], { npm_execpath: npm.npmCli });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.output.origin, 'fetched');
});

test('shim: rejects recursive invocation under the same CLI expectation', t => {
  const { shim } = installedProduct(t, { installedCli: null });
  const run = runShim(shim, ['0'], { BARE_EXPECTED_CLI: '@fixture/cli@1.2.3' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /already launching @fixture\/cli@1\.2\.3/);
});

test('shim: one Ctrl+C to the process group reaches the CLI once, and the shim exits as the CLI did', { skip: process.platform === 'win32' }, async t => {
  const { root, shim } = installedProduct(t);
  const record = path.join(root, 'sigint.log');
  writeFileSync(
    path.join(root, 'node_modules/@fixture/cli/cli.mjs'),
    `import { appendFileSync } from 'node:fs';\n` +
      `process.on('SIGINT', () => { appendFileSync(${JSON.stringify(record)}, 'SIGINT\\n'); setTimeout(() => process.exit(5), 300); });\n` +
      `console.log('ready');\n` +
      `setInterval(() => {}, 1000);\n`,
  );
  // Its own process group, as a terminal's foreground job.
  const child = spawn(process.execPath, [shim], { detached: true, env: { ...process.env, npm_execpath: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(resolve => child.stdout.once('data', resolve));
  process.kill(-child.pid, 'SIGINT');
  const [code] = await new Promise(resolve => child.once('exit', (...result) => resolve(result)));
  assert.equal(readFileSync(record, 'utf8'), 'SIGINT\n');
  assert.equal(code, 5);
});

test('shim: a SIGTERM or SIGHUP sent to the shim alone reaches the CLI as SIGTERM', { skip: process.platform === 'win32' }, async t => {
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    const { root, shim } = installedProduct(t);
    const record = path.join(root, 'signal.log');
    writeFileSync(
      path.join(root, 'node_modules/@fixture/cli/cli.mjs'),
      `import { writeFileSync } from 'node:fs';\n` +
        `for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(name, () => { writeFileSync(${JSON.stringify(record)}, name); process.exit(0); });\n` +
        `console.log('ready');\n` +
        `setInterval(() => {}, 1000);\n`,
    );
    const child = spawn(process.execPath, [shim], { env: { ...process.env, npm_execpath: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise(resolve => child.stdout.once('data', resolve));
    child.kill(signal);
    await new Promise(resolve => child.once('exit', resolve));
    assert.equal(readFileSync(record, 'utf8'), 'SIGTERM', signal);
  }
});

test('shim: removes an interrupted installation without starting the CLI', { skip: process.platform === 'win32' }, async t => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    await t.test(signal, async t => {
      const { root, shim } = installedProduct(t, { installedCli: null });
      const fixture = path.join(root, 'fixture-cli');
      const launched = path.join(root, 'launched');
      const prefixFile = path.join(root, 'prefix.txt');
      const signalFile = path.join(root, 'signal.txt');
      writeCli(fixture, '1.2.3', 'fetched');
      writeFileSync(path.join(fixture, 'cli.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(launched)}, 'started');\n`);

      const npmCli = path.join(root, 'npm-cli.js');
      writeFileSync(npmCli,
        `const { cpSync, writeFileSync } = require('node:fs');\n` +
        `const path = require('node:path');\n` +
        `const args = process.argv.slice(2);\n` +
        `if (args[0] === 'prefix') { console.log(process.cwd()); process.exit(0); }\n` +
        `const directory = args[args.indexOf('--prefix') + 1];\n` +
        `cpSync(${JSON.stringify(fixture)}, path.join(directory, 'node_modules/@fixture/cli'), { recursive: true });\n` +
        `for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => {\n` +
        `  writeFileSync(${JSON.stringify(signalFile)}, signal);\n` +
        `  setTimeout(() => process.exit(0), 50);\n` +
        `});\n` +
        `writeFileSync(${JSON.stringify(prefixFile)}, directory);\n` +
        `console.error('ready');\n` +
        `setInterval(() => {}, 1000);\n`,
      );
      const child = spawn(process.execPath, [shim], {
        cwd: root, detached: true,
        env: { ...process.env, NODE_DEBUG: '', npm_execpath: npmCli }, stdio: ['ignore', 'ignore', 'pipe'],
      });
      const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await exited;
      });
      await Promise.race([
        once(child.stderr, 'data', { signal: AbortSignal.timeout(5000) }),
        exited.then(() => assert.fail('npm installation must start')),
      ]);
      const directory = readFileSync(prefixFile, 'utf8');
      assert.ok(lstatSync(directory).isDirectory());
      if (signal === 'SIGINT') process.kill(-child.pid, signal);
      else child.kill(signal);
      const result = await exited;
      assert.equal(readFileSync(signalFile, 'utf8'), signal === 'SIGINT' ? signal : 'SIGTERM');
      assert.throws(() => lstatSync(launched), /ENOENT/, 'the CLI must not start');
      assert.throws(() => lstatSync(directory), /ENOENT/, 'the temporary installation is removed');
      assert.deepEqual(result, { code: null, signal });
    });
  }
});

test('shim: with BARE_CLI_NO_NPM=1 it never falls back to npm', t => {
  const { shim } = installedProduct(t, { installedCli: '1.2.2' });
  const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
  const run = runShim(shim, ['0'], { npm_execpath: npm.npmCli, BARE_CLI_NO_NPM: '1' });
  assert.equal(run.status, 1);
  assert.equal(run.output, null);
  assert.match(run.stderr, /@fixture\/cli@1\.2\.3 is not installed here, and BARE_CLI_NO_NPM=1 forbids fetching it with npm/);
  assert.throws(() => npm.args(), /ENOENT/);
});

test('shim: refuses to run without a CLI named in frontDoor.cli', t => {
  const { root, shim } = installedProduct(t);
  const manifest = path.join(root, 'node_modules/fixture/package.json');
  writeJson(manifest, { ...JSON.parse(readFileSync(manifest, 'utf8')), frontDoor: undefined });
  const run = runShim(shim, []);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /names no CLI package in frontDoor\.cli/);
});

// Arguments a shell would act on: command separators, substitutions, redirections, globs, quotes, a newline and an
// npm option. Each must reach the CLI as one unchanged argument and run nothing.
const hostileArguments = pwned => [
  `; touch ${pwned}`,
  `$(touch ${pwned})`,
  `\`touch ${pwned}\``,
  `| touch ${pwned}`,
  `&& touch ${pwned}`,
  `> ${pwned}`,
  `"quoted" 'single' *`,
  `line\ntouch ${pwned}`,
  '--package=evil@1.0.0',
  `%PATH% & type nul > ${pwned}`,
];

test('shim: hostile arguments reach the installed CLI unchanged and run no shell', t => {
  const { root, shim } = installedProduct(t);
  const pwned = path.join(root, 'pwned');
  const args = ['0', ...hostileArguments(pwned)];
  const run = runShim(shim, args, {}, root);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.output.args, args);
  assert.throws(() => readFileSync(pwned), /ENOENT/);
});

test('shim: passes arguments directly to the fetched CLI without interpreting them', t => {
  const { root, shim } = installedProduct(t, { installedCli: null });
  const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
  const pwned = path.join(root, 'pwned');
  const args = ['0', ...hostileArguments(pwned)];
  const run = runShim(shim, args, { npm_execpath: npm.npmCli }, root);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(args.every(arg => !npm.args().includes(arg)));
  assert.deepEqual(run.output.args, args);
  assert.throws(() => readFileSync(pwned), /ENOENT/);
});

test('shim: refuses names and versions in its manifest that are not valid npm names or semver, before running anything', async t => {
  const hostile = [
    [{ frontDoor: { cli: '@fixture/cli; touch pwned' } }, /frontDoor\.cli .* is not a valid scoped npm package name/],
    [{ frontDoor: { cli: '--registry=http://127.0.0.1:1' } }, /is not a valid scoped npm package name/],
    [{ frontDoor: { cli: '@fixture/../../cli' } }, /is not a valid scoped npm package name/],
    [{ frontDoor: { cli: 'fixture-cli' } }, /is not a valid scoped npm package name/],
    [{ frontDoor: { cli: '@Fixture/CLI' } }, /is not a valid scoped npm package name/],
    [{ frontDoor: { cli: `@fixture/${'a'.repeat(214)}` } }, /is not a valid scoped npm package name/],
    [{ frontDoor: { cli: ['@fixture/cli'] } }, /names no CLI package in frontDoor\.cli|is not a valid scoped npm package name/],
    [{ version: '1.2.3 && touch pwned' }, /version .* is not a valid semver version/],
    [{ version: '--registry=http://127.0.0.1:1' }, /is not a valid semver version/],
    [{ version: '01.2.3' }, /is not a valid semver version/],
    [{ version: 123 }, /is not a valid semver version/],
    [{ name: '-rf' }, /has no valid unscoped npm package name/],
    [{ name: 'fixture$(touch pwned)' }, /has no valid unscoped npm package name/],
    [{ name: '../fixture' }, /has no valid unscoped npm package name/],
    [{ name: '@fixture/scoped' }, /has no valid unscoped npm package name/],
    [{ name: 'node_modules' }, /has no valid unscoped npm package name/],
    [{ name: 'favicon.ico' }, /has no valid unscoped npm package name/],
  ];
  for (const [fields, message] of hostile) {
    await t.test(JSON.stringify(fields), t => {
      const { root, shim } = installedProduct(t, { installedCli: null });
      const manifest = path.join(root, 'node_modules/fixture/package.json');
      writeJson(manifest, { ...JSON.parse(readFileSync(manifest, 'utf8')), ...fields });
      const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
      const run = runShim(shim, ['0'], { npm_execpath: npm.npmCli }, root);
      assert.equal(run.status, 1);
      assert.equal(run.output, null);
      assert.match(run.stderr, message);
      assert.throws(() => npm.args(), /ENOENT/, 'npm must not start');
      assert.throws(() => readFileSync(path.join(root, 'pwned')), /ENOENT/);
    });
  }
});

test('shim: ignores a relative npm_execpath instead of running a script from the working directory', t => {
  const { root, shim } = installedProduct(t, { installedCli: null });
  const npm = fakeNpm(t, { fetchedCli: '1.2.3' });
  // A planted npm-cli.js in the working directory, named relatively, must not run; npm from PATH stands in.
  const planted = path.join(root, 'npm-cli.js');
  writeFileSync(planted, `require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'pwned'))}, 'ran');\n`);
  // A stub npm that exits 9: an executable `npm` elsewhere; on Windows, npm.cmd beside node_modules/npm/bin/npm-cli.js,
  // which is what the shim looks for in a PATH folder there. Either way the real npm never runs or fetches.
  const fakePath = tempDir(t, 'bare-shim-path-');
  if (process.platform === 'win32') {
    writeFileSync(path.join(fakePath, 'npm.cmd'), '@exit /b 9\r\n');
    mkdirSync(path.join(fakePath, 'node_modules/npm/bin'), { recursive: true });
    writeFileSync(path.join(fakePath, 'node_modules/npm/bin/npm-cli.js'), 'process.exit(9);\n');
  } else {
    writeFileSync(path.join(fakePath, 'npm'), '#!/bin/sh\nexit 9\n', { mode: 0o755 });
  }
  const run = runShim(shim, ['0'], { npm_execpath: 'npm-cli.js', PATH: `${fakePath}${path.delimiter}${process.env.PATH}` }, root);
  assert.throws(() => readFileSync(path.join(root, 'pwned')), /ENOENT/);
  assert.throws(() => npm.args(), /ENOENT/);
  assert.equal(run.status, 9, run.stderr);
});

/**
 * A minimal npm registry on 127.0.0.1 for the packer's front-door install: publish(dir) packs a package folder and
 * serves its packument and tarball (a later publish of the same name replaces it).
 */
async function localRegistry(t) {
  const packages = new Map();
  const tarballs = new Map();
  const server = createServer((request, response) => {
    const url = decodeURIComponent(request.url.split('?')[0]);
    const tarball = tarballs.get(url);
    if (tarball) return response.end(tarball);
    const packument = packages.get(url.slice(1));
    if (!packument) {
      response.statusCode = 404;
      return response.end('{}');
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(packument));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = tempDir(t, 'bare-release-registry-');
  return {
    url: `${base}/`,
    publish(dir) {
      const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', store], { cwd: dir, encoding: 'utf8' }));
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const route = `/tarballs/${packed.filename}`;
      tarballs.set(route, readFileSync(path.join(store, packed.filename)));
      packages.set(manifest.name, {
        name: manifest.name,
        'dist-tags': { latest: manifest.version },
        versions: { [manifest.version]: { ...manifest, dist: { tarball: `${base}${route}`, shasum: packed.shasum, integrity: packed.integrity } } },
      });
    },
  };
}

for (const [scenario, settings, npmrc, userConfig] of [
  ['with lockfile-only and dry-run modes disabled', {}, 'package-lock-only=true\ndry-run=true'],
  ['without applying workspace selection', { NpM_CoNfIg_WoRkSpAcE: 'app' }, '\uFEFFworkspace[]=app\nworkspaces=true'],
  ['in local mode despite global settings', { NpM_CoNfIg_GlObAl: 'true', NPM_CONFIG_LOCATION: 'global' }, 'global=true\nlocation=global'],
  ['when npm uses the project file as user config', {}, 'prefix=./global', true],
]) {
  test(`shim: installs from the project registry ${scenario}`, async t => {
    const { root, shim } = installedProduct(t, { installedCli: null });
    const registry = await localRegistry(t);
    const cliDirectory = tempDir(t, 'bare-shim-scoped-cli-');
    writeCli(cliDirectory, '1.2.3', 'project registry');
    const npmKeys = Object.keys(settings);
    writeFileSync(path.join(cliDirectory, 'cli.mjs'), `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(npmKeys)}.map(key => [key, process.env[key]]))));\n`);
    registry.publish(cliDirectory);

    writeJson(path.join(root, 'package.json'), { name: 'test-project', private: true, workspaces: ['app'] });
    const configFile = path.join(root, '.npmrc');
    writeFileSync(configFile, `${npmrc}\n@fixture:registry=${registry.url}\n`);
    const cwd = path.join(root, 'app', 'nested');
    writeJson(path.join(root, 'app/package.json'), { name: 'test-app' });
    mkdirSync(cwd);
    const env = {
      ...process.env, npm_config_cache: path.join(root, 'cache'), npm_config_registry: 'http://127.0.0.1:9/',
      npm_config_fetch_retries: '0', ...settings,
    };
    if (userConfig) env.npm_config_userconfig = realpathSync(configFile);
    for (const directory of [root, cwd]) {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [shim, '0'], { cwd: directory, env });
      assert.deepEqual(JSON.parse(stdout), settings);
      assert.doesNotMatch(stderr, /prefix cannot be changed from project config/);
    }
  });
}

function commitPackFixture(root) {
  mkdirSync(path.join(root, 'scripts'));
  for (const file of ['pack-release-package.mjs', 'resolve-release-tag.mjs', 'owners.mjs', 'assert-bare-release.mjs', 'bare-cli-shim.mjs', 'bare-front-door-test.mjs']) {
    cpSync(path.join(import.meta.dirname, file), path.join(root, 'scripts', file));
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture');
}

function packFixture(root, overrides, interrupt) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(root, 'scripts/pack-release-package.mjs'), 'fixture-v1.2.3'], {
      cwd: root,
      env: { ...env, GITHUB_OUTPUT: '', ...overrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (interrupt && stdout.includes('fixture check ready')) {
        child.kill(interrupt);
        interrupt = undefined;
      }
    });
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('pack: isolated checks share their install with sibling sources only while checks run', async t => {
  const root = tempDir(t, 'isolated-release-');
  const family = path.join(root, 'family');
  const packageDir = path.join(family, 'lib');
  const rootModules = path.join(root, 'node_modules');
  const familyModules = path.join(family, 'node_modules');
  const check = 'node ../sibling/check.mjs';
  writeJson(path.join(root, 'release-packages.json'), [{ slug: 'fixture', path: 'family/lib', name: 'fixture' }]);
  writeJson(path.join(packageDir, 'package.json'), {
    name: 'fixture', version: '1.2.3', files: ['index.js'],
    scripts: { 'generate:check': check, build: check, typecheck: check, test: check, prepack: 'node prepack.mjs' },
  });
  writeFileSync(path.join(packageDir, 'index.js'), 'exports.answer = 42;\n');
  mkdirSync(path.join(family, 'sibling'));
  writeFileSync(path.join(family, 'sibling/check.mjs'), `
    import assert from 'node:assert/strict';
    import { lstatSync } from 'node:fs';
    import fromRoot from 'fixture-check';
    assert.equal(fromRoot, process.env.EXISTING_MODULES ? 'root' : 'package');
    const familyModules = new URL('../node_modules', import.meta.url);
    const rootModules = new URL('../../node_modules', import.meta.url);
    if (process.env.EXISTING_MODULES) {
      assert.ok(lstatSync(rootModules).isDirectory());
      assert.throws(() => lstatSync(familyModules), { code: 'ENOENT' });
    } else {
      assert.throws(() => lstatSync(rootModules), { code: 'ENOENT' });
      assert.ok(lstatSync(familyModules).isSymbolicLink());
    }
    if (process.env.FAIL_CHECK && process.env.npm_lifecycle_event === 'test') throw new Error('fixture check failed');
    if (process.env.INTERRUPT_CHECK && process.env.npm_lifecycle_event === 'test') {
      console.log('fixture check ready');
      setInterval(() => {}, 1000);
    }
  `);
  writeFileSync(path.join(packageDir, 'prepack.mjs'), `
    import assert from 'node:assert/strict';
    import { lstatSync } from 'node:fs';
    assert.throws(() => lstatSync('../node_modules'), { code: 'ENOENT' });
  `);
  commitPackFixture(root);
  const install = (directory, origin) => {
    const file = path.join(directory, 'fixture-check/index.js');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `module.exports = ${JSON.stringify(origin)};\n`);
  };
  install(path.join(packageDir, 'node_modules'), 'package');
  const pack = (overrides, interrupt) => packFixture(root, {
    TMPDIR: tempDir(t, 'isolated-release-pack-'), ...overrides,
  }, interrupt);
  const integrity = result => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout.slice(result.stdout.lastIndexOf('\n{'))).integrity;
  };

  const isolated = integrity(await pack());
  assert.throws(() => lstatSync(familyModules), { code: 'ENOENT' });

  const failed = await pack({ FAIL_CHECK: '1' });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /fixture check failed/);
  assert.throws(() => lstatSync(familyModules), { code: 'ENOENT' });

  for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    await t.test(`cleans up after ${signal}`, { skip: process.platform === 'win32' }, async () => {
      const stopped = await pack({ INTERRUPT_CHECK: '1' }, signal);
      assert.equal(stopped.status, status, stopped.stdout + stopped.stderr);
      assert.throws(() => lstatSync(familyModules), { code: 'ENOENT' });
    });
  }

  install(rootModules, 'root');
  const rootInstall = lstatSync(rootModules);
  assert.equal(integrity(await pack({ EXISTING_MODULES: '1' })), isolated);
  assert.equal(lstatSync(rootModules).ino, rootInstall.ino);
});

test('pack: a bare release runs the committed front-door test in a fresh folder and checks the tarball', async t => {
  // The test script is replaced, as an install hook could; the packer still runs the front-door test directly.
  const root = product(t, { overrides: { scripts: { build: 'node -e 0', test: 'node -e 0' } } });
  const registry = await localRegistry(t);
  const published = tempDir(t, 'bare-release-published-');
  const publishCore = exports => {
    const dir = path.join(published, 'core');
    writeJson(path.join(dir, 'package.json'), { name: '@fixture/core', version: '1.2.3', type: 'module', exports });
    writeFileSync(path.join(dir, 'index.js'), 'export const answer = 42;\n');
    writeFileSync(path.join(dir, 'index.cjs'), 'exports.answer = 42;\n');
    registry.publish(dir);
  };
  publishCore({ '.': './index.js' });
  const cliDir = path.join(published, 'cli');
  writeJson(path.join(cliDir, 'package.json'), { name: '@fixture/cli', version: '1.2.3', type: 'module', bin: { fixture: './cli.mjs', fx: './cli.mjs' } });
  writeFileSync(path.join(cliDir, 'cli.mjs'), "if (process.argv.includes('--version')) console.log('1.2.3');\n");
  registry.publish(cliDir);

  commitPackFixture(root);
  // spawn, not spawnSync: the registry answers from this process while the packer runs.
  const pack = () => packFixture(root, { npm_config_registry: registry.url, npm_config_cache: tempDir(t, 'bare-release-cache-') });
  const frontDoorFolders = () => readdirSync(tmpdir()).filter(name => name.startsWith('bare-front-door-')).length;
  const foldersBefore = frontDoorFolders();

  const clean = await pack();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(frontDoorFolders(), foldersBefore, 'the front-door folder is removed');

  // A pinned core that ESM cannot import fails the release, though the test script was replaced.
  publishCore({ '.': { require: './index.cjs' } });
  const requireOnly = await pack();
  assert.notEqual(requireOnly.status, 0);
  assert.match(requireOnly.stderr, /Command failed: .*--test test\/front-door\.test\.mjs/);

  // A working tree changed after the commit (as a hook could) changes nothing in the front-door run, which still
  // imports the core and fails; and the run writes nothing in the working tree.
  const testFile = path.join(root, 'bare', TEMPLATE.testFile);
  const hollowTest = "import test from 'node:test';\ntest('nothing', () => {});\n";
  writeFileSync(testFile, hollowTest);
  const manifestPath = path.join(root, 'bare/package.json');
  const committedManifest = readFileSync(manifestPath, 'utf8');
  const strippedManifest = `${JSON.stringify({ ...JSON.parse(committedManifest), exports: undefined }, null, 2)}\n`;
  writeFileSync(manifestPath, strippedManifest);
  const tampered = await pack();
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /Command failed: .*--test test\/front-door\.test\.mjs/);
  assert.equal(readFileSync(testFile, 'utf8'), hollowTest);
  assert.equal(readFileSync(manifestPath, 'utf8'), strippedManifest);
  writeFileSync(manifestPath, committedManifest);
  cpSync(FRONT_DOOR_TEST_TEMPLATE, testFile);
  publishCore({ '.': './index.js' });

  // As an install hook could: drop the bare fields from the working tree's release row and loosen the core pin. The
  // front-door run passes on the committed files; the packed-tarball check refuses the changed manifest.
  const releases = JSON.parse(readFileSync(path.join(root, 'release-packages.json'), 'utf8'));
  writeJson(path.join(root, 'release-packages.json'), releases.map(({ kind, core, cli, ...entry }) => entry));
  const manifest = JSON.parse(committedManifest);
  writeJson(manifestPath, { ...manifest, dependencies: { '@fixture/core': '^1.2.0' } });
  const loosened = await pack();
  assert.notEqual(loosened.status, 0);
  assert.match(loosened.stderr, /changed dependencies after the bare release gate checked them/);
});
