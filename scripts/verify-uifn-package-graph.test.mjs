import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPackageGraphVerification, sourceImportSpecifiers, validateReleaseRows } from './verify-uifn-package-graph.mjs';

const graph = JSON.parse(readFileSync('uifn/package-graph.json', 'utf8'));

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test('TV-SCOPE-001-P validates the live stable/private/experimental DAG', () => {
  const stableOnly = process.env.UIFN_PACKAGE_GRAPH_STABLE_ONLY === '1' || process.env.UIFN_EXPERIMENTAL_ABSENT === '1';
  const result = runPackageGraphVerification({ stableOnly });
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  assert.deepEqual(result.stableFrameworks, ['react', 'svelte', 'solid']);
  assert.equal(result.packages.stable.length, 17);
  assert.deepEqual(result.packages.experimental, ['@uifn/patterns', '@uifn/sf', '@uifn/shell', '@uifn/shell-svelte', '@uifn/design']);
  assert.deepEqual(result.cycles, []);
});

test('Solid component declaration dependencies match the headless adapter pins', () => {
  const styled = JSON.parse(readFileSync('uifn/components-solid/package.json', 'utf8'));
  const adapter = JSON.parse(readFileSync('uifn/solid/package.json', 'utf8'));
  for (const name of ['@uifn/core', '@uifn/dom']) {
    const pin = adapter.dependencies?.[name];
    assert.match(pin ?? '', /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/, `${name} must use an exact stable version`);
    assert.equal(styled.dependencies?.[name], pin, `${name} must use the adapter's exact version`);
  }
});

const experimentalChecks = {
  skip: process.env.UIFN_PACKAGE_GRAPH_STABLE_ONLY === '1' || process.env.UIFN_EXPERIMENTAL_ABSENT === '1',
};

test('the package graph schema accepts both lanes and rejects fields outside each lane', experimentalChecks, () => {
  // Use the validator from the shared tooling workspace.
  const require = createRequire(new URL('../packages/evidence/package.json', import.meta.url));
  const Ajv2020 = require('ajv/dist/2020.js');
  const schema = JSON.parse(readFileSync('uifn/package-graph.schema.json', 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  assert.equal(validate(graph), true, JSON.stringify(validate.errors));

  for (const [lane, field, value] of [
    ['experimental', 'unknownField', true],
    ['stable', 'distTag', 'experimental'],
  ]) {
    const fixture = clone(graph);
    fixture[lane][0][field] = value;
    assert.equal(validate(fixture), false, `${lane} must reject ${field}`);
    assert.ok(validate.errors.some((error) => error.instancePath === `/${lane}/0`
      && error.keyword === 'unevaluatedProperties' && error.params.unevaluatedProperty === field));
  }
});

test('the root README experimental lane lists every experimental package', experimentalChecks, () => {
  const readme = readFileSync('README.md', 'utf8');
  const packageName = '`@uifn/[^\\s`]+`';
  const laneList = new RegExp(`(${packageName}(?:,\\s+${packageName})*,?\\s+and\\s+${packageName})\\s+use\\s+the\\s+experimental\\s+lane\\.`);
  const lane = readme.split(/\r?\n[ \t]*\r?\n/)
    .map((paragraph) => paragraph.match(laneList)?.[1])
    .find(Boolean);
  assert.ok(lane, 'the experimental lane package list is missing');
  const names = [...lane.matchAll(/`(@uifn\/[^`]+)`/g)].map(([, name]) => name);
  assert.deepEqual(names.sort(), graph.experimental.map(({ name }) => name).sort());
});

test('TV-SCOPE-001-N rejects a forbidden neutral-to-framework edge and a cycle', () => {
  const fixture = clone(graph);
  fixture.stable.find((node) => node.name === '@uifn/components').fixtureDependencies = ['@uifn/react'];
  fixture.stable.find((node) => node.name === '@uifn/core').fixtureDependencies = ['@uifn/adapter-kit'];
  const result = runPackageGraphVerification({ graph: fixture, inspectWorktree: false });
  const codes = result.failures.map((failure) => failure.code);
  assert.equal(result.ok, false);
  assert.ok(codes.includes('UIFN_PACKAGE_GRAPH_FORBIDDEN_EDGE'));
  assert.ok(codes.includes('UIFN_PACKAGE_GRAPH_CYCLE'));
  assert.ok(result.failures.some((failure) => failure.path?.includes('@uifn/components') && failure.path?.includes('@uifn/react')));
  assert.ok(result.failures.some((failure) => failure.path?.includes('@uifn/core') && failure.path?.includes('@uifn/adapter-kit')));
});

test('the shared lint engine is an edge that only an allowed package may have', () => {
  const forbidden = (fixture) => runPackageGraphVerification({ graph: fixture, inspectWorktree: false }).failures
    .filter(({ code }) => code === 'UIFN_PACKAGE_GRAPH_FORBIDDEN_EDGE').map(({ path }) => path);
  const fixture = clone(graph);
  fixture.stable.find((node) => node.name === '@uifn/core').fixtureDependencies = ['@superfunctions/lint'];
  assert.deepEqual(forbidden(graph), []);
  assert.deepEqual(forbidden(fixture), [['@uifn/core', '@superfunctions/lint']]);
  assert.deepEqual([...sourceImportSpecifiers("import type { Pack } from '@superfunctions/lint'; import '@superfunctions/lint-extra';", 'a.ts')],
    ['@superfunctions/lint']);
});

test('missing public entrypoint ownership fails closed', () => {
  const fixture = clone(graph);
  delete fixture.stable.find((node) => node.name === '@uifn/components').owner;
  const result = runPackageGraphVerification({ graph: fixture, inspectWorktree: false });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((failure) => failure.code === 'UIFN_PACKAGE_GRAPH_OWNER_MISSING' && failure.package === '@uifn/components'));
});

test('stable-only graph does not require experimental workspaces', () => {
  const result = runPackageGraphVerification({ graph, inspectWorktree: false, stableOnly: true });
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  assert.equal(result.mode, 'stable-only');
});

test('only stable release rows are required', () => {
  const stableRows = graph.stable.map(({ name, path }) => ({ name, path }));
  assert.deepEqual(validateReleaseRows(graph, stableRows), []);
  assert.deepEqual(validateReleaseRows(graph, stableRows.slice(1)), [
    { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_MISSING', package: stableRows[0].name },
  ]);
});

test('rejects release rows for private workspaces or with mismatched graph paths', () => {
  const { name: privateName, path: privatePath } = graph.private[0];
  const [experimental, otherExperimental] = graph.experimental;
  const fixture = clone(graph);
  fixture.private.push(otherExperimental);
  const rows = [
    ...graph.stable,
    { name: privateName, path: privatePath },
    { name: experimental.name, path: privatePath },
    otherExperimental,
  ];
  assert.deepEqual(validateReleaseRows(fixture, rows), [
    { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: privateName, path: privatePath },
    { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: experimental.name, path: privatePath },
    { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: otherExperimental.name, path: otherExperimental.path },
  ]);
});

test('a public release row cannot target a declared private workspace path', () => {
  const fixture = clone(graph);
  const experimental = fixture.experimental[0];
  const privatePath = fixture.private[0].path;
  const [parent, leaf] = privatePath.split('/');
  const aliases = [privatePath, `${privatePath}/`, `${parent}/./${leaf}`, `${privatePath}/../${leaf}`, privatePath.replaceAll('/', '\\')];
  for (const alias of aliases) {
    experimental.path = alias;
    assert.deepEqual(validateReleaseRows(fixture, [...fixture.stable, experimental]), [
      { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: experimental.name, path: alias },
    ]);
  }
});

test('an experimental target cannot resolve to a private workspace or any descendant', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'uifn-package-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = clone(graph);
  const [privateAlias, childAlias] = fixture.experimental;
  const privatePath = fixture.private[0].path;
  const childPath = `${privatePath}/nested`;
  mkdirSync(path.join(root, childPath), { recursive: true });
  symlinkSync(path.join(root, privatePath), path.join(root, privateAlias.path), 'junction');
  symlinkSync(path.join(root, childPath), path.join(root, childAlias.path), 'junction');
  assert.deepEqual(validateReleaseRows(fixture, [...fixture.stable, privateAlias, childAlias], root),
    [privateAlias, childAlias].map(({ name, path }) => (
      { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: name, path }
    )));

  for (const target of [childPath, `${privateAlias.path}/missing/child`]) {
    childAlias.path = target;
    assert.deepEqual(validateReleaseRows(fixture, [...fixture.stable, childAlias], root), [
      { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: childAlias.name, path: target },
    ]);
  }
});

test('broken release target paths produce graph failures while absent targets are allowed', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'uifn-package-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [loop, dangling] = graph.experimental;
  const rows = [...graph.stable, loop, dangling];
  const privatePath = graph.private[0].path;
  mkdirSync(path.join(root, privatePath), { recursive: true });
  assert.deepEqual(validateReleaseRows(graph, rows, root), []);

  for (const [row, destination] of [[loop, loop.path], [dangling, `${privatePath}/missing`]]) {
    const target = path.join(root, row.path);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(path.join(root, destination), target, 'junction');
  }
  assert.deepEqual(validateReleaseRows(graph, rows, root), [loop, dangling].map(({ name, path }) => (
    { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: name, path }
  )));

  const filePath = 'uifn/file';
  writeFileSync(path.join(root, filePath), 'not a directory');
  const fixture = clone(graph);
  const experimental = fixture.experimental[0];
  for (const target of [filePath, `${filePath}/child`, `${dangling.path}/child`]) {
    experimental.path = target;
    assert.deepEqual(validateReleaseRows(fixture, [...fixture.stable, experimental], root), [
      { code: 'UIFN_PACKAGE_GRAPH_RELEASE_ROW_FORBIDDEN', package: experimental.name, path: target },
    ]);
  }
});

test('Svelte import filtering accepts whitespace before a script end tag', () => {
  assert.deepEqual(
    [...sourceImportSpecifiers(
      '<script>import "@uifn/core";</script\t\n><script context="module">export { value } from "@uifn/dom";</script >',
      'fixture.svelte',
    )],
    ['@uifn/core', '@uifn/dom'],
  );
});

test('Svelte import filtering ignores script text in comments and attributes', () => {
  const source = [
    '<div data-example="<script>">İ</div>',
    '<!-- <script>import "@uifn/commented";</script> -->',
    '<script lang="ts">import "@uifn/core"; const label: string = "İ";</script>',
    '<script module>export { value } from "@uifn/dom";</script>',
  ].join('');
  assert.deepEqual(
    [...sourceImportSpecifiers(source, 'fixture.svelte')],
    ['@uifn/core', '@uifn/dom'],
  );
});
