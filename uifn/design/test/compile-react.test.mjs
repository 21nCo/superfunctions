import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

import { compileReact } from '../dist/index.mjs';
import { canvasMetadata, component, text } from './compile-fixtures.mjs';
import { example } from './fixtures.mjs';

const require = createRequire(import.meta.url);
const designRoot = fileURLToPath(new URL('../', import.meta.url));
const packageDirectory = (name) => dirname(require.resolve(`${name}/package.json`));
const withNodes = (...nodes) => ({ ...example, nodes });

function compile(document, catalog = canvasMetadata) {
  const result = compileReact(document, catalog);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return result.code;
}

/** Bundle generated source with the real packages and one copy of React. */
async function bundle(code, mode, resolveDir = designRoot) {
  const result = await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import Design from 'generated-design';
        flushSync(() => createRoot(document.getElementById('app')).render(<Design />));
      `,
      loader: 'jsx',
      resolveDir,
    },
    plugins: [{
      name: 'generated-design',
      setup(context) {
        context.onResolve({ filter: /^generated-design$/ }, () => ({ path: 'design.jsx', namespace: 'generated' }));
        context.onLoad({ filter: /.*/, namespace: 'generated' }, () => ({ contents: code, loader: 'jsx', resolveDir }));
      },
    }],
    // The workspace has several copies of React; an isolated consumer resolves its own.
    alias: resolveDir === designRoot ? { react: packageDirectory('react'), 'react-dom': packageDirectory('react-dom') } : {},
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
  });
  assert.deepEqual(result.warnings, []);
  return result.outputFiles[0].text;
}

async function run(t, code, mode, query = '', resolveDir = designRoot) {
  const script = await bundle(code, mode, resolveDir);
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: `https://design.example/${query}`, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const errors = [];
  dom.window.console.error = (...args) => errors.push(args.join(' '));
  dom.window.eval(script);
  return { app: dom.window.document.getElementById('app'), window: dom.window, errors };
}

const nextTask = () => new Promise((resolve) => { setTimeout(resolve, 20); });
const part = (app, primitive, name) => app.querySelector(`[data-uifn-component="${primitive}"][data-uifn-part="${name}"]`);

test('the shared fixture compiles to deterministic source with its order, slots, tokens and default', () => {
  const code = compile(example);
  assert.equal(compile(structuredClone(example)), code);
  assert.equal(code, `import { Variants } from '@iterbar/react';
import { ButtonLabel, ButtonRoot } from '@uifn/components-react/button';
import { CardContent, CardHeader, CardRoot, CardTitle } from '@uifn/components-react/card';
import { MeterLabel, MeterRoot } from '@uifn/components-react/meter';

const tokens = {
  "density.comfortable": 1,
};

export default function Design() {
  return (
    <>
      <CardRoot elevated={true}>
        <CardHeader>
          <CardTitle>
            {"Workspace settings"}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {"Changes apply to your workspace."}
          <Variants
            slot={"save-action"}
            default={"save"}
            variants={{
              "save": (
                <>
                  <ButtonRoot type={"button"} disabled={false}>
                    <ButtonLabel>
                      {"Save changes"}
                    </ButtonLabel>
                  </ButtonRoot>
                </>
              ),
              "apply": (
                <>
                  <ButtonRoot type={"button"}>
                    <ButtonLabel>
                      {"Apply <changes> {now}"}
                    </ButtonLabel>
                  </ButtonRoot>
                </>
              ),
            }}
          />
          {"You can edit these settings again later."}
          <MeterRoot value={tokens["density.comfortable"]} min={0.75} max={1.25}>
            <MeterLabel>
              {"Interface density"}
            </MeterLabel>
          </MeterRoot>
        </CardContent>
      </CardRoot>
    </>
  );
}
`);
});

/** Install a package and its dependencies from this checkout, with workspace packages as their packed files. */
async function install(consumer, name, from = designRoot, installed = new Map()) {
  if (installed.has(name)) return;
  let directory = from;
  while (!existsSync(join(directory, 'node_modules', name))) {
    assert.notEqual(directory, dirname(directory), `${name} is not installed`);
    directory = dirname(directory);
  }
  const root = realpathSync(join(directory, 'node_modules', name));
  const target = join(consumer, 'node_modules', name);
  installed.set(name, root);
  mkdirSync(target, { recursive: true });
  if (/[\\/]node_modules[\\/]/.test(root)) {
    cpSync(root, target, { recursive: true });
  } else {
    await promisify(execFile)('npm', ['pack', root, '--pack-destination', target, '--ignore-scripts', '--offline'], { cwd: consumer });
    const [tarball] = readdirSync(target);
    execFileSync('tar', ['-xzf', join(target, tarball), '--strip-components', '1', '-C', target]);
  }
  const { dependencies = {} } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  await Promise.all(Object.keys(dependencies).map((dependency) => install(consumer, dependency, root, installed)));
}

test('development switches variants in place and production renders only the default', async (t) => {
  const code = compile(example);
  const [development, linked, production] = await Promise.all([
    run(t, code, 'development'),
    run(t, code, 'development', '?iterbar=save-action:apply'),
    run(t, code, 'production', '?iterbar=save-action:apply'),
  ]);

  const { app, window } = development;
  const content = part(app, 'card', 'content');
  assert.equal(part(app, 'card', 'title').textContent, 'Workspace settings');
  assert.equal(content.textContent, 'Changes apply to your workspace.Save changesYou can edit these settings again later.Interface density');
  assert.equal(part(app, 'meter', 'root').getAttribute('aria-valuenow'), '1');
  await nextTask();
  const [slot] = window.__ITERBAR__.getSnapshot().slots;
  assert.deepEqual([slot.slot, [...slot.variants], slot.defaultVariant], ['save-action', ['save', 'apply'], 'save']);
  window.__ITERBAR__.select({ schemaVersion: 2, slot: 'save-action', variant: 'apply' });
  await nextTask();
  assert.equal(part(app, 'button', 'label').textContent, 'Apply <changes> {now}');
  assert.equal(app.querySelector('changes'), null);
  assert.equal(part(linked.app, 'button', 'label').textContent, 'Apply <changes> {now}');

  assert.equal(part(production.app, 'button', 'label').textContent, 'Save changes');
  assert.equal(production.window.__ITERBAR__, undefined);
  assert.equal(production.app.querySelector('template'), null);
  for (const { errors } of [development, linked, production]) assert.deepEqual(errors, []);
});

test('alternatives keep the file order when their names look like integers', async (t) => {
  const names = ['save', '10', '2'];
  const code = compile(withNodes({
    kind: 'alternatives', slot: 's', default: '10', alternatives: names.map((name) => ({ name, nodes: [text(`version ${name}`)] })),
  }));
  const [development, linked, production] = await Promise.all([
    run(t, code, 'development'), run(t, code, 'development', '?iterbar=s:2'), run(t, code, 'production'),
  ]);
  await nextTask();
  assert.deepEqual([...development.window.__ITERBAR__.getSnapshot().slots[0].variants], names);
  assert.deepEqual([development, linked, production].map(({ app }) => app.textContent), ['version 10', 'version 2', 'version 10']);
  for (const { errors } of [development, linked, production]) assert.deepEqual(errors, []);
});

test('a textarea renders its text from its value prop', async (t) => {
  const { app, errors } = await run(t, compile(withNodes(component('textarea', { defaultValue: 'a\n<b>' }))), 'development');
  assert.equal(app.querySelector('textarea').value, 'a\n<b>');
  assert.deepEqual(errors, []);
});

test('structured props accept their catalog shapes', () => {
  const step = { id: 'intro', title: 'Introduction', target: '#target' };
  const rect = { x: 0, y: 0, width: 100, height: 40 };
  compile(withNodes(
    component('combobox', { items: ['a', { value: 'b', label: 'B' }], value: ['a'] }),
    component('listbox', { items: ['a', 1, { id: 'b' }], value: null }),
    component('select', { items: ['a'], value: 'a' }),
    component('tour', { steps: [step] }),
    component('tree-view', { items: [{ id: 'a', textValue: 'A' }], selection: ['a'] }),
    component('image-cropper', { src: 'image.png', crop: rect }),
    component('signature-pad', { value: [[{ x: 1, y: 2 }]] }),
    component('toast', { toasts: [], messages: { dismissed: 'Close' } }),
    component('date-input', { value: { calendar: 'gregory', year: 2026, month: 7, day: 22 } }),
  ));
});

test('strings stay literal data in text, props and nested values', async (t) => {
  const hostile = '</script>{alert(1)}<img src=x onerror="alert(1)">`${1}` \\ \' " */ // \n\u2028 &amp; é😀';
  const items = JSON.parse(`[{"value":"a","label":${JSON.stringify(hostile)},"__proto__":{"polluted":true}}]`);
  const code = compile(withNodes(
    text(hostile),
    component('avatar', { alt: hostile, src: 'avatar.png' }, { image: [] }),
    component('combobox', { items }),
    component('textarea', { defaultValue: hostile, placeholder: hostile }),
  ));
  assert.match(code, /\["__proto__"\]: \{ "polluted": true \}/);
  const { app, errors } = await run(t, code, 'production');
  assert.equal(app.firstChild.data, hostile);
  assert.equal(app.querySelector('script, img[src="x"]'), null);
  assert.equal(part(app, 'avatar', 'image').getAttribute('alt'), hostile);
  assert.equal(app.querySelector('textarea').placeholder, hostile);
  assert.equal(app.querySelector('textarea').value, hostile);
  const source = code.match(/items=\{(.*)\}/)[1];
  assert.equal(new Function(`return ${source}`)()[0].label, hostile);
  assert.deepEqual(errors, []);
});

test('nested alternatives, empty documents and numeric token values compile', async (t) => {
  const group = (slot, nodes) => ({ kind: 'alternatives', slot, default: 'b', alternatives: [{ name: 'a', nodes: [] }, { name: 'b', nodes }] });
  const nested = await run(t, compile(withNodes(group('outer', [text('one'), group('inner', [text('two')])]))), 'production');
  assert.equal(nested.app.textContent, 'onetwo');
  const empty = compile(withNodes());
  assert.doesNotMatch(empty, /import|tokens/);
  assert.equal((await run(t, empty, 'production')).app.childNodes.length, 0);
});

test('slots use a named parent, then the nested composition, in anatomy order', () => {
  const tags = (node) => [...compile(withNodes(node)).matchAll(/^ +<(\/?[A-Z]\w*)/gm)].map(([, tag]) => tag);
  assert.deepEqual(tags(component('dialog', {}, { content: [], backdrop: [] })), [
    'DialogRoot', 'DialogPortal', 'DialogBackdrop', 'DialogPositioner', 'DialogContent', '/DialogPositioner', '/DialogPortal', '/DialogRoot',
  ]);
  assert.deepEqual(tags(component('meter', { value: 1 }, { range: [], track: [], label: [] })), [
    'MeterRoot', 'MeterLabel', 'MeterTrack', 'MeterRange', '/MeterTrack', '/MeterRoot',
  ]);
  assert.deepEqual(tags(component('button', {}, { label: [], root: [text('Save')], icon: [] })), [
    'ButtonRoot', 'ButtonIcon', 'ButtonLabel', '/ButtonRoot',
  ]);
});

test('every primitive and every slot without its own required props maps to a published part', async () => {
  const samples = { number: 1, string: 'sample' };
  const nodes = canvasMetadata.primitives.flatMap(({ id, props, slots }) => {
    const required = Object.fromEntries(props.filter((prop) => prop.required).map(({ name, type }) => [name, samples[type] ?? (type.endsWith('[]') ? [] : {})]));
    return [component(id, required), ...slots.map(({ name }) => component(id, required, { [name]: [] }))
      .filter((node) => compileReact(withNodes(node), canvasMetadata).ok)];
  });
  assert.ok(nodes.length > canvasMetadata.primitives.length * 3);
  await bundle(compile(withNodes(...nodes)), 'production');
});

const button = (props, slots) => component('button', props, slots);
const failures = [
  ['unknown primitive', withNodes(component('unknown-widget')), '/nodes/0/primitive'],
  ['mismatched catalog version', { ...example, catalogVersion: '999.0.0' }, '/catalogVersion'],
  ['unknown prop', withNodes(button({ dangerouslySetInnerHTML: { __html: 'x' } })), '/nodes/0/props/dangerouslySetInnerHTML'],
  ['mistyped prop', withNodes(button({ disabled: 'no' })), '/nodes/0/props/disabled'],
  ['value outside a literal type', withNodes(button({ type: 'link' })), '/nodes/0/props/type'],
  ['unknown variant', withNodes(button({ variant: 'loud' })), '/nodes/0/props/variant'],
  ['mistyped token', withNodes(button({ disabled: { $token: 'text.primary' } })), '/nodes/0/props/disabled'],
  ['mistyped array item', withNodes(component('accordion', { items: ['a', 1] })), '/nodes/0/props/items'],
  ['function prop', withNodes(component('meter', { value: 1, formatValue: 'x' })), '/nodes/0/props/formatValue'],
  ['missing required prop', withNodes(component('meter')), '/nodes/0/props/value'],
  ['unknown slot', withNodes(button({}, { 'a/b~': [] })), '/nodes/0/slots/a~1b~0'],
  ['slot with a required prop', withNodes(component('tabs', {}, { trigger: [] })), '/nodes/0/slots/trigger'],
  ['nodes in a void element', withNodes(component('avatar', { alt: 'A' }, { image: [text('x')] })), '/nodes/0/slots/image'],
  ['one node in a textarea', withNodes(component('textarea', {}, { root: [text('x')] })), '/nodes/0/slots/root'],
  ['nodes in a nested textarea', withNodes(component('input-group', {}, { textarea: [text('x'), text('y')] })), '/nodes/0/slots/textarea'],
  ['string for a structured array', withNodes(component('combobox', { items: 'abc' })), '/nodes/0/props/items'],
  ['mistyped item of a union array', withNodes(component('combobox', { items: ['a', 1] })), '/nodes/0/props/items'],
  ['number for tour steps', withNodes(component('tour', { steps: 5 })), '/nodes/0/props/steps'],
  ['strings for tree nodes', withNodes(component('tree-view', { items: ['a'] })), '/nodes/0/props/items'],
  ['array for an object type', withNodes(component('toast', { messages: [] })), '/nodes/0/props/messages'],
  ['object for a stroke', withNodes(component('signature-pad', { value: [{ x: 1 }] })), '/nodes/0/props/value'],
  ['number for a selection value', withNodes(component('select', { items: [1], value: 1 })), '/nodes/0/props/value'],
  ['file prop', withNodes(component('file-upload', { files: [] })), '/nodes/0/props/files'],
  ['problem in a nested alternative', withNodes({
    kind: 'alternatives', slot: 's', default: 'a', alternatives: [{ name: 'a', nodes: [] }, { name: 'b', nodes: [button({}, { label: [button({ nope: 1 })] })] }],
  }), '/nodes/0/alternatives/1/nodes/0/slots/label/0/props/nope'],
];
for (const [name, document, path] of failures) {
  test(`no code is emitted for ${name}`, () => {
    const result = compileReact(document, canvasMetadata);
    assert.deepEqual(Object.keys(result), ['ok', 'diagnostics']);
    assert.equal(result.ok, false);
    assert.deepEqual(result.diagnostics.map((item) => item.path), [path]);
    assert.ok(result.diagnostics[0].reason);
  });
}

test('a catalog without a usable component mapping is reported', () => {
  const change = (update) => ({
    ...canvasMetadata,
    primitives: canvasMetadata.primitives.map((primitive) => (primitive.id === 'button' ? { ...primitive, ...update } : primitive)),
  });
  const { slots } = canvasMetadata.primitives.find(({ id }) => id === 'button');
  for (const update of [{ slots: undefined }, { slots: [] }, { slots: [{ ...slots[0], exportName: 'X } from "evil"; //' }] }]) {
    const result = compileReact(withNodes(button()), change(update));
    assert.deepEqual(result.diagnostics?.map((item) => item.path), ['/nodes/0/primitive']);
  }
});

test('the packed package compiles source that runs in an isolated consumer', { timeout: 60_000 }, async (t) => {
  const consumer = mkdtempSync(join(tmpdir(), 'uifn-design-react-'));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  const installed = new Map();
  await Promise.all(['@uifn/tokens', '@uifn/components-react', '@iterbar/react', 'react', 'react-dom']
    .map((name) => install(consumer, name, designRoot, installed)));
  await install(consumer, '@uifn/design', designRoot, installed);
  writeFileSync(join(consumer, 'input.json'), JSON.stringify([example, canvasMetadata]));
  const read = "const input = JSON.parse(require('node:fs').readFileSync('input.json', 'utf8'));";
  const print = 'process.stdout.write(compileReact(...input).code);';
  writeFileSync(join(consumer, 'compile.cjs'), `const { compileReact } = require('@uifn/design');${read}${print}`);
  writeFileSync(join(consumer, 'compile.mjs'), `import { createRequire } from 'node:module';import { compileReact } from '@uifn/design';const require = createRequire(import.meta.url);${read}${print}`);
  for (const script of ['compile.cjs', 'compile.mjs']) {
    const code = execFileSync(process.execPath, ['--disallow-code-generation-from-strings', script], { cwd: consumer, encoding: 'utf8' });
    assert.equal(code, compile(example));
    const { app, errors } = await run(t, code, 'production', '', consumer);
    assert.equal(part(app, 'button', 'label').textContent, 'Save changes');
    assert.deepEqual(errors, []);
  }
});
