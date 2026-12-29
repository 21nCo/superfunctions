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
import ts from 'typescript';

import { compileReact } from '../dist/index.mjs';
import { canvasMetadata, component, text } from './compile-fixtures.mjs';
import { example } from './fixtures.mjs';
import { titleComponents } from './title-fixtures.mjs';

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
async function install(consumer, name, from = designRoot, installed = new Map(), workspaceRoot) {
  if (installed.has(name)) return;
  let directory = from;
  while (!workspaceRoot && !existsSync(join(directory, 'node_modules', name))) {
    assert.notEqual(directory, dirname(directory), `${name} is not installed`);
    directory = dirname(directory);
  }
  const root = workspaceRoot ?? realpathSync(join(directory, 'node_modules', name));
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
    component('listbox', { items: ['a', 1, { id: 'b' }, { value: 2 }, { id: 'c', value: { x: 1 }, serializedValue: 'c' }], value: null }),
    component('select', { items: ['a', { value: 'b', label: 'B', group: 'G' }], value: 'a' }),
    component('tour', { steps: [step] }),
    component('tree-view', { items: [{ id: 'a', textValue: 'A', children: [{ id: 'b', status: 'current' }] }], selection: ['a'] }),
    component('image-cropper', { src: 'image.png', crop: rect }),
    component('signature-pad', { value: [[{ x: 1, y: 2, pressure: 0.5, time: 0 }]] }),
    component('toast', { toasts: [{ id: 'saved', title: 'Saved', duration: null }], messages: { dismissed: 'Close' } }),
    component('date-input', { value: { calendar: 'gregory', year: 2026, month: 7, day: 22 } }),
  ));
});

test('values at the edge of what a component takes compile and mount', async (t) => {
  const accordion = (props) => component('accordion', props);
  const { app, errors } = await run(t, compile(withNodes(
    accordion({ items: ['a', 'b'], defaultValue: 'b' }),
    accordion({ items: ['a', 'b'], type: 'multiple', value: ['a', 'b'] }),
    accordion({ items: ['a'], defaultValue: '' }),
    accordion({ items: ['a'], type: 'multiple', defaultValue: [''] }),
    accordion({ items: ['a'], defaultValue: [] }),
    // The component reads neither the second value of a single accordion nor a default beside a value.
    accordion({ items: ['a'], defaultValue: ['a', 'z'] }),
    accordion({ items: ['a'], value: 'a', defaultValue: 'z' }),
    accordion({ defaultValue: 'z' }),
    ...['#fff', '#336699cc', ' rgb(1 2 3) ', 'rgba(1.5 +2 .5 / 50%)'].map((value) => component('color-picker', { value })),
    ...Object.entries({ L: 2953, M: 2331, Q: 1663, H: 1273 })
      .map(([errorCorrection, length]) => component('qr-code', { value: 'a'.repeat(length), label: 'Code', errorCorrection })),
    component('timer', { duration: 0, remaining: 0, announceInterval: 0 }),
    component('pagination', { count: 0 }),
    component('slider', { min: 100, step: 0.5 }),
    component('angle-slider', { min: -10, max: -10 }),
    component('number-input', { locale: 'de-DE' }),
  )), 'production');
  assert.equal(app.children.length, 21);
  assert.deepEqual(errors, []);
});

test('date locales, extended number locales and empty file inputs compile and mount', async (t) => {
  const { app, errors } = await run(t, compile(withNodes(
    component('date-input', { locale: 'ar-EG' }),
    component('date-picker', { locale: 'en-US' }),
    component('number-input', { locale: 'en-US-u-nu-latn' }),
    component('number-input', { locale: 'ar-EG-u-nu-latn' }),
    component('input', { type: 'file' }),
    component('input', { type: 'file', defaultValue: '' }),
    component('input', { type: 'file', value: '' }),
    component('input', { type: 'file', value: '', defaultValue: 'report.pdf' }),
    component('input', { type: 'text', defaultValue: 'report.pdf' }),
  )), 'production');
  assert.equal(app.children.length, 9);
  assert.deepEqual(errors, []);
});

test('paginations and steps up to their limits compile and mount', async (t) => {
  const { app, errors } = await run(t, compile(withNodes(
    // All 1000 pages, then a window of siblings among more pages, on the page where it is widest.
    component('pagination', { count: 10_000, siblingCount: 1e9 }),
    component('pagination', { count: 1e6, page: 50_000, siblingCount: 497.9 }),
    component('pagination', { count: 1e12 }),
    component('pagination', { count: Number.MAX_SAFE_INTEGER, pageSize: 0.5 }),
    component('pagination', { count: 20, siblingCount: 1e9 }),
    component('steps', { count: 1000 }),
  )), 'production');
  assert.equal(app.children.length, 6);
  assert.deepEqual(errors, []);
});

test('a native select and a QR code draw their content in an empty slot', async (t) => {
  const { app, errors } = await run(t, compile(withNodes(
    component('select', { items: ['apple', 'pear'] }, { native: [] }),
    component('qr-code', { value: 'https://example.com', label: 'Example' }, { image: [] }),
  )), 'production');
  assert.deepEqual([...app.querySelectorAll('option')].map(({ value }) => value).filter(Boolean), ['apple', 'pear']);
  assert.ok(part(app, 'qr-code', 'image').querySelector('path').getAttribute('d'));
  assert.deepEqual(errors, []);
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
  assert.deepEqual(tags(component('dialog', {}, { title: [text('Settings')], content: [], backdrop: [] })), [
    'DialogRoot', 'DialogPortal', 'DialogBackdrop', 'DialogPositioner', 'DialogContent', 'DialogTitle', '/DialogTitle', '/DialogContent',
    '/DialogPositioner', '/DialogPortal', '/DialogRoot',
  ]);
  assert.deepEqual(tags(component('meter', { value: 1 }, { range: [], track: [], label: [] })), [
    'MeterRoot', 'MeterLabel', 'MeterTrack', 'MeterRange', '/MeterTrack', '/MeterRoot',
  ]);
  assert.deepEqual(tags(component('button', {}, { label: [], root: [text('Save')], icon: [] })), [
    'ButtonRoot', 'ButtonIcon', 'ButtonLabel', '/ButtonRoot',
  ]);
});

const option = { value: 'sample', label: 'Sample' };
const date = { calendar: 'gregory', year: 2028, month: 2, day: 29 };
/** Values for each catalog type that JSON can hold. */
function samples(type, prop) {
  if (prop?.startsWith('color-picker.') && type === 'string' && prop !== 'color-picker.name') return ['#336699'];
  if (type.startsWith('"')) return type.split(' | ').map((literal) => JSON.parse(literal));
  if (/^readonly \(\w+Item \| string\)\[\]$/.test(type)) return [['sample', { ...option, value: 'other' }]];
  return {
    boolean: [true], number: [1], string: ['sample'], object: [{ dismissed: 'Close' }], rect: [{ x: 0, y: 0, width: 1, height: 1 }],
    'boolean | "indeterminate"': [true, 'indeterminate'], 'string | string[]': ['sample', ['sample']], 'number[]': [[1]],
    'string[]': [['sample']], 'readonly string[]': [['sample']], 'readonly TItem[]': [['sample', { ...option, value: 'other' }]],
    UIFnSelectionValue: ['sample', ['sample'], null], 'structured-date': [date], 'stroke[]': [[[{ x: 0, y: 0, pressure: 1, time: 0 }]]],
    'toast[]': [[{ id: 'sample' }]], 'tour-step[]': [[{ id: 'sample', title: 'Sample', target: '#sample' }]], 'tree-node[]': [[{ id: 'sample' }]],
  }[type];
}
const requiredProps = ({ props }) => Object.fromEntries(props.filter((prop) => prop.required).map(({ name, type }) => [name, samples(type)[0]]));

test('every primitive and every slot without its own required props maps to a published part', async () => {
  const nodes = canvasMetadata.primitives.flatMap((primitive) => {
    const { id, slots } = primitive;
    const required = requiredProps(primitive);
    return [component(id, required), ...slots.map(({ name }) => component(id, required, { [name]: [] }))
      .filter((node) => compileReact(withNodes(node), canvasMetadata).ok)];
  });
  assert.ok(nodes.length > canvasMetadata.primitives.length * 3);
  await bundle(compile(withNodes(...nodes)), 'production');
});

test('every slot of an overlay with a title maps to a published part', async () => {
  const nodes = canvasMetadata.primitives
    .filter(({ id }) => ['alert-dialog', 'dialog', 'drawer', 'floating-panel', 'popover', 'tour'].includes(id))
    .flatMap((primitive) => primitive.slots
      .filter(({ props }) => !props.some((prop) => prop.required))
      .map(({ name }) => component(primitive.id, requiredProps(primitive), { title: [text('Settings')], [name]: [text('Sample')] })));
  assert.ok(nodes.length > 6 * 5);
  await bundle(compile(withNodes(...nodes)), 'production');
});

test('components in a title show text exactly when the compiler counts it', async (t) => {
  const { named, unnamed } = titleComponents;
  const nodes = [...named, ...unnamed].map((node) => component('card', {}, { title: [node] }));
  const { app } = await run(t, compile(withNodes(...nodes)), 'production');
  const titles = [...app.querySelectorAll('[data-uifn-component="card"][data-uifn-part="title"]')];
  assert.deepEqual(titles.map((title) => title.textContent.trim() !== ''), [...named.map(() => true), ...unnamed.map(() => false)]);
});

test('every catalog prop compiles to what the published component declares and renders, or is reported', async (t) => {
  const nodes = [];
  const unsupported = [];
  for (const primitive of canvasMetadata.primitives) {
    const { id, props, slots, variants } = primitive;
    for (const variant of variants) nodes.push(component(id, { ...requiredProps(primitive), variant }));
    for (const { name, type } of props) {
      for (const value of samples(type, `${id}.${name}`) ?? ['no JSON value']) {
        const node = component(id, { ...requiredProps(primitive), [name]: value });
        const result = compileReact(withNodes(node), canvasMetadata);
        if (result.ok) nodes.push(node);
        else {
          assert.deepEqual(result.diagnostics.map(({ path }) => path), [`/nodes/0/props/${name}`]);
          unsupported.push([`${id}.${name}`, slots[0].exportName, id, name, value, samples(type) !== undefined]);
        }
      }
    }
  }
  assert.deepEqual(unsupported.map(([prop]) => prop).sort(), [
    'alert-dialog.initialFocus', 'alert-dialog.restoreFocus', 'autocomplete.filter', 'clipboard.timeout', 'clipboard.value',
    'date-picker.unavailable', 'dialog.initialFocus', 'dialog.restoreFocus', 'file-upload.defaultFiles', 'file-upload.files',
    'meter.formatValue', 'password-input.visible', 'pin-input.otp', 'progress.formatValue', 'progress.indeterminate',
    'switch.readOnly', 'tags-input.allowDuplicates', 'tags-input.max', 'toast.onAnnounce', 'toast.onDismiss', 'toast.onRemove',
  ]);

  // A prop the component gains later makes its @ts-expect-error unused, which is an error too.
  const absent = unsupported.filter(([, , , , , hasValue]) => hasValue).flatMap(([, exportName, id, name, value], index) => [
    `import { ${exportName} as Absent${index} } from '@uifn/components-react/${id}';`,
    '// @ts-expect-error', `export const absent${index} = <Absent${index} ${name}={${JSON.stringify(value)}} />;`,
  ]);
  const file = join(designRoot, 'generated-design.tsx');
  const options = {
    strict: true, noEmit: true, skipLibCheck: true, types: [], jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  const source = [compile(withNodes(...nodes)), ...absent].join('\n');
  host.fileExists = (path) => path === file || fileExists(path);
  host.readFile = (path) => (path === file ? source : readFile(path));
  host.getSourceFile = (path, ...rest) => (path === file ? ts.createSourceFile(path, source, options.target) : getSourceFile(path, ...rest));
  const problems = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
  assert.deepEqual(problems.map(({ messageText, start }) => [ts.flattenDiagnosticMessageText(messageText, ' '), source.slice(start, start + 80)]), []);

  // Types cannot show a value that its component refuses by throwing.
  const { app } = await run(t, compile(withNodes(...nodes)), 'production');
  assert.ok(app.childNodes.length > 0);
});

test('a file upload gets its accepted types as the string its component splits', async (t) => {
  const code = compile(withNodes(component('file-upload', { accept: ['image/*', '.pdf'] }, { input: [] })));
  assert.ok(code.includes('<FileUploadRoot accept={"image/*,.pdf"}>'));
  const { app, errors } = await run(t, code, 'production');
  assert.equal(app.querySelector('input[type="file"]').accept, 'image/*,.pdf');
  assert.deepEqual(errors, []);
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
  ['number for a selection value', withNodes(component('listbox', { items: [1], value: 1 })), '/nodes/0/props/value'],
  ...['combobox', 'autocomplete', 'command', 'select'].flatMap((id) => [
    ['label only', [{ label: 'A' }]], ['no label', [{ value: 'a' }]], ['numeric value', [{ value: 1, label: 'A' }]], ['empty value', [{ value: '', label: 'A' }]],
    ['mistyped optional field', [{ value: 'a', label: 'A', disabled: 'no' }]], ['repeated value', ['a', { value: 'a', label: 'A' }]],
  ].map(([problem, items]) => [`${id} item with ${problem}`, withNodes(component(id, { items })), '/nodes/0/props/items'])),
  ...[
    ['listbox', 'items', 'an item without a key', [{ label: 'A' }]],
    ['listbox', 'items', 'an object value without its serialized form', [{ id: 'a', value: {} }]],
    ['listbox', 'items', 'keys equal as text', [1, '1']],
    ['accordion', 'items', 'a repeated item', ['a', 'a']],
    ['tags-input', 'value', 'an empty tag', ['']],
    ['tour', 'steps', 'no steps', []],
    ['tour', 'steps', 'a step without a target', [{ id: 'a', title: 'A' }]],
    ['tour', 'steps', 'a repeated step', [1, 2].map(() => ({ id: 'a', title: 'A', target: '#a' }))],
    ['tree-view', 'items', 'a nested node without an id', [{ id: 'a', children: [{}] }]],
    ['tree-view', 'items', 'a repeated nested id', [{ id: 'a', children: [{ id: 'a' }] }]],
    ['toast', 'toasts', 'a toast without an id', [{ title: 'A' }]],
    ['toast', 'messages', 'a mistyped message', { dismissed: 5 }],
    ['date-picker', 'value', 'no fields', {}],
    ['date-picker', 'min', 'an impossible date', { ...date, year: 2027 }],
    ['date-input', 'value', 'a fractional year', { ...date, year: 2028.5 }],
    ['date-input', 'value', 'another calendar', { ...date, calendar: 'hebrew' }],
    ['signature-pad', 'value', 'a point without pressure', [[{ x: 1, y: 2, time: 0 }]]],
  ].map(([id, name, problem, value]) => [`${id} ${name} with ${problem}`, withNodes(component(id, { [name]: value })), `/nodes/0/props/${name}`]),
  ...[
    ['single value', { defaultValue: 'general' }], ['first value', { value: ['general', 'profile'] }],
    ['multiple value', { type: 'multiple', defaultValue: ['profile', 'general'] }], ['value beside a default', { value: 'general', defaultValue: 'profile' }],
  ].map(([problem, props]) => [
    `an accordion ${problem} that is not an item`, withNodes(component('accordion', { items: ['profile'], ...props })),
    `/nodes/0/props/${props.value ? 'value' : 'defaultValue'}`,
  ]),
  ...['value', 'defaultValue'].flatMap((name) => ['', 'red', 'oklch(50% 0 0)', 'rgb(1, 2, 3)', 'rgb(1.2.3 2 3)', '#12345', { $token: 'text.primary' }]
    .map((value) => [`color-picker ${name} ${JSON.stringify(value)}`, withNodes(component('color-picker', { [name]: value })), `/nodes/0/props/${name}`])),
  ['color-picker value with a long malformed digit run', withNodes(component('color-picker', { value: `rgb(${'1'.repeat(40_000)}!` })), '/nodes/0/props/value'],
  ...[
    ['image-cropper', { src: '' }, 'src'],
    ['qr-code', { value: '', label: 'Code' }, 'value'],
    ['qr-code', { value: 'a', label: '' }, 'label'],
    ['qr-code', { value: 'a'.repeat(2332), label: 'Code' }, 'value'],
    ['qr-code', { value: 'a'.repeat(1274), label: 'Code', errorCorrection: 'H' }, 'value'],
    ['pagination', { count: -1 }, 'count'],
    ['pagination', { count: 10_001, siblingCount: 1e9 }, 'siblingCount'],
    ['pagination', { count: 1001, pageSize: 0.5, siblingCount: 498 }, 'siblingCount'],
    ['pagination', { count: 1e6, siblingCount: 498 }, 'siblingCount'],
    ['pagination', { count: 5e10, siblingCount: 5e9 }, 'siblingCount'],
    ['pagination', { count: 1e17 }, 'count'],
    ['steps', { count: 1001 }, 'count'],
    ['steps', { count: 5e9 }, 'count'],
    ['timer', { duration: -1 }, 'duration'],
    ...['remaining', 'defaultRemaining', 'announceInterval'].map((name) => ['timer', { duration: 1, [name]: -1 }, name]),
    ...['slider', 'angle-slider'].flatMap((id) => [
      [id, { step: 0 }, 'step'], [id, { max: -1 }, 'max'], [id, { min: 361 }, 'min'], [id, { min: 5, max: 4 }, 'max'],
    ]),
    ...['date-input', 'date-picker', 'number-input'].flatMap((id) => ['', 'not a locale'].map((locale) => [id, { locale }, 'locale'])),
    ...['date-input', 'date-picker'].flatMap((id) => ['en-US-u-nu-latn', 'ar-EG-u-nu-latn', 'en-US-U-nu-latn', 'en-x'].map((locale) => [id, { locale }, 'locale'])),
    ['input', { type: 'file', defaultValue: 'report.pdf' }, 'defaultValue'],
    ['input', { type: 'file', value: 'report.pdf' }, 'value'],
    ['input', { type: 'file', value: 'report.pdf', defaultValue: '' }, 'value'],
    ['input', { type: 'FILE', defaultValue: 'report.pdf' }, 'defaultValue'],
    ['input', { type: 'file', defaultValue: { $token: 'text.primary' } }, 'defaultValue'],
  ].map(([id, props, name]) => [`${id} with ${JSON.stringify(props).slice(0, 60)}`, withNodes(component(id, props)), `/nodes/0/props/${name}`]),
  ['nodes in a native select', withNodes(component('select', { items: ['apple'] }, { native: [text('Choose a fruit')] })), '/nodes/0/slots/native'],
  ['nodes in a QR code image', withNodes(component('qr-code', { value: 'a', label: 'Code' }, { image: [text('x')] })), '/nodes/0/slots/image'],
  ['incomplete crop', withNodes(component('image-cropper', { src: 'a.png', crop: { x: 0, y: 0 } })), '/nodes/0/props/crop'],
  ['prop the component does not have', withNodes(component('clipboard', { value: 'x' })), '/nodes/0/props/value'],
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
  // Iterbar is copied from the installed packages, so this does not cover installing it on Node.js 20 (UIF-296).
  const installed = new Map();
  await Promise.all(['@uifn/tokens', '@uifn/components-react', '@iterbar/react', 'react', 'react-dom']
    .map((name) => install(consumer, name, designRoot, installed)));
  await install(consumer, '@uifn/design', designRoot, installed, designRoot);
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
