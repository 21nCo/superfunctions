import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM, VirtualConsole } from 'jsdom';

import { compileSvelte } from '../dist/index.mjs';
import { canvasMetadata, component, text } from './compile-fixtures.mjs';
import { example } from './fixtures.mjs';

const designRoot = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const { devDependencies } = require('../package.json');
const frameworkPackages = ['@uifn/components-svelte', '@iterbar/svelte', 'svelte']
  .map((name) => `${name}@${devDependencies[name]}`);

function compile(document) {
  const result = compileSvelte(document, canvasMetadata);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return result.code;
}

function fixture(t, code) {
  const directory = mkdtempSync(join(tmpdir(), 'uifn-design-svelte-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (code !== undefined) writeFileSync(join(directory, 'Design.svelte'), code);
  return directory;
}

function runNpm(directory, args) {
  const options = { cwd: directory, encoding: 'utf8', timeout: 30_000 };
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && isAbsolute(npmExecPath) && basename(npmExecPath) === 'npm-cli.js') {
    return execFileSync(process.execPath, [npmExecPath, ...args], options);
  }
  if (process.platform === 'win32') {
    // Direct test runs do not inherit npm_execpath. Standard Windows Node bundles npm beside node.exe.
    const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    return execFileSync(process.execPath, [npmCli, ...args], options);
  }
  return execFileSync('npm', args, options);
}

function installFixture(directory, packages = []) {
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'uifn-design-svelte-consumer', private: true }));
  runNpm(directory, [
    'install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error',
    ...frameworkPackages, ...packages,
  ]);
}

async function bundle(directory, mode) {
  const fixtureRequire = createRequire(join(directory, 'package.json'));
  const { compile: compileComponent } = fixtureRequire('svelte/compiler');
  const result = await build({
    stdin: {
      contents: `
        import { flushSync, mount } from 'svelte';
        import Design from './Design.svelte';
        flushSync(() => mount(Design, { target: document.getElementById('app') }));
      `,
      resolveDir: directory,
    },
    plugins: [{
      name: 'svelte-fixture',
      setup(context) {
        context.onLoad({ filter: /\.svelte$/ }, ({ path }) => {
          const { js, warnings } = compileComponent(readFileSync(path, 'utf8'), { filename: path, dev: mode === 'development' });
          if (path === join(directory, 'Design.svelte')) assert.deepEqual(warnings, []);
          return { contents: js.code, resolveDir: dirname(path) };
        });
      },
    }],
    bundle: true,
    conditions: ['svelte', mode],
    format: 'iife',
    write: false,
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
  });
  return result.outputFiles[0].text;
}

function mount(t, script, query = '') {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('error', (...args) => errors.push(args.join(' ')));
  virtualConsole.on('jsdomError', (error) => errors.push(error.message));
  const { window } = new JSDOM('<!doctype html><div id="app"></div>', {
    url: new URL(query, 'https://design.example/').href,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
  });
  t.after(() => window.close());
  window.eval(script);
  return { app: window.document.getElementById('app'), window, errors };
}

const part = (app, primitive, name) => app.querySelector(`[data-uifn-component="${primitive}"][data-uifn-part="${name}"]`);
const nextTask = () => new Promise((resolve) => setImmediate(resolve));

function designText(element) {
  // UIfn parts and Iterbar add their own whitespace nodes around the supplied content.
  const { ownerDocument } = element;
  const walker = ownerDocument.createTreeWalker(element, ownerDocument.defaultView.NodeFilter.SHOW_TEXT);
  const chunks = [];
  while (walker.nextNode()) {
    const value = walker.currentNode.nodeValue;
    if (value.trim()) chunks.push(value);
  }
  return chunks.join('');
}

test('the shared design compiles deterministically to Svelte and switches only in development', async (t) => {
  const code = compile(example);
  assert.equal(compile(structuredClone(example)), code);
  assert.match(code, /import \{ Variants \} from '@iterbar\/svelte'/);
  assert.match(code, /import \{ CardContent, CardHeader, CardRoot, CardTitle \} from '@uifn\/components-svelte\/card'/);
  assert.match(code, /"density\.comfortable": 1,/);
  assert.match(code, /value=\{tokens\["density\.comfortable"\]\}/);

  const directory = fixture(t, code);
  installFixture(directory);
  const development = await bundle(directory, 'development');
  const { app, window, errors } = mount(t, development);
  const content = part(app, 'card', 'content');
  assert.equal(designText(part(app, 'card', 'title')), 'Workspace settings');
  assert.equal(designText(content), 'Changes apply to your workspace.Save changesYou can edit these settings again later.Interface density');
  assert.equal(part(app, 'meter', 'root').getAttribute('aria-valuenow'), '1');
  const registry = window.__ITERBAR__;
  const [slot] = registry.getSnapshot().slots;
  assert.deepEqual([slot.slot, [...slot.variants], slot.defaultVariant], ['save-action', ['save', 'apply'], 'save']);
  registry.select({ schemaVersion: 2, slot: 'save-action', variant: 'apply' });
  await nextTask();
  assert.equal(designText(part(app, 'button', 'label')), 'Apply <changes> {now}');
  assert.equal(app.querySelector('changes'), null);

  const linked = mount(t, development, '?iterbar=save-action:apply');
  assert.equal(designText(part(linked.app, 'button', 'label')), 'Apply <changes> {now}');
  const production = mount(t, await bundle(directory, 'production'), '?iterbar=save-action:apply');
  assert.equal(designText(part(production.app, 'button', 'label')), 'Save changes');
  assert.equal(production.window.__ITERBAR__, undefined);
  assert.equal(production.app.querySelector('template'), null);
  for (const messages of [errors, linked.errors, production.errors]) assert.deepEqual(messages, []);
});

test('nested alternatives keep their order, and text and props survive markup and script delimiters', async (t) => {
  const value = '\"\'{}& <tag></script><script>globalThis.injected = true</script> \u2028\u2029';
  const nested = {
    kind: 'alternatives', slot: 'nested', default: 'default',
    alternatives: [{ name: 'default', nodes: [text('Before'), text(value)] }, { name: 'empty', nodes: [] }],
  };
  const names = ['plain', '10', '2'];
  const variants = {
    kind: 'alternatives', slot: 'parent', default: '10',
    alternatives: [
      { name: names[0], nodes: [] },
      { name: names[1], nodes: [nested, component('input', { defaultValue: value })] },
      { name: names[2], nodes: [text('Third')] },
    ],
  };
  const code = compile({ ...example, nodes: [variants] });
  const directory = fixture(t, code);
  installFixture(directory);
  const { app, window, errors } = mount(t, await bundle(directory, 'development'));
  const parent = window.__ITERBAR__.getSnapshot().slots.find(({ slot }) => slot === 'parent');
  assert.deepEqual([...parent.variants], names);
  assert.equal(designText(app), `Before${value}`);
  assert.equal(app.querySelector('input').value, value);
  assert.equal(app.querySelector('script, tag'), null);
  assert.equal(window.injected, undefined);
  window.__ITERBAR__.select({ schemaVersion: 2, slot: 'nested', variant: 'empty' });
  await nextTask();
  assert.equal(designText(app), '');
  assert.deepEqual(errors, []);
});

test('a catalog version mismatch or missing component mapping returns only path-based diagnostics', () => {
  const missingButton = {
    ...canvasMetadata,
    primitives: canvasMetadata.primitives.map((primitive) => primitive.id === 'button'
      ? { ...primitive, slots: [] }
      : primitive),
  };
  for (const [document, catalog, path] of [
    [{ ...example, catalogVersion: '0.0.0' }, canvasMetadata, '/catalogVersion'],
    [{ ...example, nodes: [component('missing-component')] }, canvasMetadata, '/nodes/0/primitive'],
    [{ ...example, nodes: [component('button')] }, missingButton, '/nodes/0/primitive'],
    [{ ...example, nodes: [component('button', {}, { missing: [] })] }, canvasMetadata, '/nodes/0/slots/missing'],
  ]) {
    const result = compileSvelte(document, catalog);
    assert.deepEqual(Object.keys(result), ['ok', 'diagnostics']);
    assert.equal(result.ok, false);
    assert.deepEqual(result.diagnostics.map((diagnostic) => diagnostic.path), [path]);
  }
});

test('Svelte reports unsupported overlay positioning props inside slots and alternatives', () => {
  const primitives = ['popover', 'tooltip', 'hover-card'];
  const props = { sideOffset: 0, alignOffset: { $token: 'density.comfortable' }, collisionPadding: 12 };
  const alternatives = {
    kind: 'alternatives', slot: 'overlays', default: 'default',
    alternatives: [
      { name: 'default', nodes: primitives.map((primitive) => component(primitive)) },
      { name: 'offsets', nodes: primitives.map((primitive) => component(primitive, props)) },
    ],
  };
  const document = { ...example, nodes: [component('card', {}, { content: [alternatives] })] };
  const result = compileSvelte(document, canvasMetadata);
  assert.equal(result.ok, false);
  assert.equal(Object.hasOwn(result, 'code'), false);
  assert.deepEqual(result.diagnostics.map(({ path }) => path), primitives.flatMap((_, index) =>
    Object.keys(props).map((name) => `/nodes/0/slots/content/0/alternatives/1/nodes/${index}/props/${name}`)));
  for (const { reason } of result.diagnostics) assert.match(reason, /Svelte components.*positioning prop/);

  const code = compile({ ...example, nodes: alternatives.alternatives[0].nodes });
  for (const primitive of primitives) assert.ok(code.includes(`from '@uifn/components-svelte/${primitive}'`));
});

test('the packed design API emits runnable Svelte from both ESM and CJS', { timeout: 90_000 }, async (t) => {
  const directory = fixture(t);
  const tokensRoot = dirname(dirname(require.resolve('@uifn/tokens')));
  const packages = [tokensRoot, designRoot].map((root) => runNpm(directory, [
    'pack', root, '--ignore-scripts', '--offline', '--loglevel=error',
  ]).trim());
  installFixture(directory, packages.map((file) => `./${file}`));
  writeFileSync(join(directory, 'input.json'), JSON.stringify([example, canvasMetadata]));
  const expected = compile(example);
  for (const [flag, load] of [
    ['module', "import { readFileSync } from 'node:fs'; import { compileSvelte } from '@uifn/design';"],
    ['commonjs', "const { readFileSync } = require('node:fs'); const { compileSvelte } = require('@uifn/design');"],
  ]) {
    const source = `${load} process.stdout.write(compileSvelte(...JSON.parse(readFileSync('input.json'))).code);`;
    const code = execFileSync(process.execPath, ['--input-type', flag, '--eval', source], { cwd: directory, encoding: 'utf8' });
    assert.equal(code, expected);
  }
  writeFileSync(join(directory, 'Design.svelte'), expected);
  const { app, errors } = mount(t, await bundle(directory, 'production'));
  assert.equal(designText(part(app, 'button', 'label')), 'Save changes');
  assert.deepEqual(errors, []);
});
