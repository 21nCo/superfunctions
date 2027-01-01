import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { splitStyles } from './split-styles.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { primitives } = JSON.parse(read('../../catalog/generated/catalog.json'));
const ids = ['base', ...primitives.map(({ id }) => id)];
const source = read('../src/styles.css');
const original = postcss.parse(source);
const order = original.nodes.find((node) => node.name === 'layer');
const layers = postcss.list.comma(order.params);
const trio = ['button', 'input', 'badge'];
const dozen = [...trio, 'textarea', 'select', 'checkbox', 'dialog', 'menu', 'tooltip', 'switch', 'segment-group', 'file-upload'];
const sheets = new Map();
const missing = new Set();
before(() => {
  execFileSync(process.execPath, ['scripts/split-styles.mjs'], { cwd, timeout: 10000 });
  for (const id of ids) sheets.set(id, postcss.parse(read(`../dist/styles/${id}.css`)));
  indexDeclarations();
});

test('base and the selected components stay below the raw and gzip budgets', () => {
  const gzip = (css) => gzipSync(css, { level: 9 }).length;
  for (const [selection, limit] of [[trio, .25], [dozen, .60]]) {
    const bundle = ['base', ...selection].map((id) => read(`../dist/styles/${id}.css`)).join('');
    assert.ok(Buffer.byteLength(bundle) < limit * Buffer.byteLength(source));
    assert.ok(gzip(bundle) < limit * gzip(source));
  }
});

test('the splitter leaves the original stylesheet byte-identical to the source', () => {
  assert.equal(read('../styles.css'), source);
  assert.equal(read('../src/styles.css'), source);
});

test('build and pack every public CSS import', () => {
  // npm prints a list of packages up to version 11 and an object keyed by name from 12.
  const [pack] = Object.values(JSON.parse(execFileSync('npm', [
    'pack', '--offline', '--dry-run', '--ignore-scripts', '--json', '--workspaces=false',
  ], { cwd, encoding: 'utf8', timeout: 15000 })));
  const resolve = createRequire(import.meta.url).resolve;
  const paths = new Set(pack.files.map((file) => file.path));
  for (const id of [...ids, null]) {
    const name = id ? `styles/${id}.css` : 'styles.css';
    const path = id ? `dist/${name}` : name;
    assert.equal(resolve(`@uifn/components/${name}`), cwd + path);
    assert.ok(paths.has(path), path);
    if (id) assert.equal(sheets.get(id).first.toString(), order.toString(), name);
  }
});

test('fail with source locations for unsupported selectors and nested subjects', () => {
  for (const selector of ['.other', ':where([data-uifn-component^="input"])', '& > :where(input)']) {
    const parent = selector.startsWith('&') ? ':where(button)' : '@layer uifn.components';
    const css = `${order};\n${parent} {\n${selector} { display: block } }`;
    assert.throws(() => splitStyles(css), (error) => error.line === 3 && error.message.includes(selector));
  }
});

test('shared overrides follow competing properties on the same part only', () => {
  const subject = '[data-uifn-component="button"][data-uifn-part="root"]';
  const shared = ':where([data-uifn-part="root"])';
  const pairs = [
    ['width', 'inline-size'], ['inset-inline-start', 'left'], ['border', 'border-block-start'],
    ['padding-left', 'padding-inline'], ['font', 'line-height'], ['font-size', 'font'],
    ['background-image', 'background'], ['--sample', '--sample'], ['all', 'margin'],
  ];
  for (const [earlier, later] of pairs) {
    const result = splitStyles(`${order};@layer uifn.components {
      :where(${subject}) { ${earlier}: initial }
      ${shared} { ${later}: inherit; --unrelated: initial }
      :where([data-uifn-part="icon"]) { ${later}: unset }
    }`);
    assert.ok(result.get('button').includes(`${later}:inherit`), earlier);
    assert.ok(!result.get('button').includes(`${later}:unset`), earlier);
    assert.ok(!result.get('badge').includes(`${later}:inherit`), earlier);
    assert.ok(!result.get('button').includes('--unrelated'), earlier);
  }
});

test('prune nested positive subjects and preserve relations, negative tests and important order', () => {
  const button = '[data-uifn-component=button]';
  const input = '[data-uifn-component=input]';
  const result = splitStyles(`${order};@layer uifn.components {
    :where([data-uifn-part]) { color: inherit !important }
    :where(${input} > :is(:where(${button},${input}),[data-shared]):has(${input}):not(${input})) {
      color: currentColor !important;
      --sample: initial;
    }
    :where([data-uifn-part]) { --sample-other: inherit }
  }`);
  const local = result.get('button');
  assert.ok(local.includes(`${input}>:is(:where(${button}),[data-shared]):has(${input}):not(${input})`));
  assert.ok(result.get('base').includes(`${input}>:is([data-shared]):has(${input}):not(${input})`));
  assert.ok(!local.includes('--sample-other'));
  assert.match(result.get('base'), /color:inherit\s*!important/);
  assert.match(local, /color:currentColor\s*!important/);
});

test('custom property registrations stay in the base stylesheet', () => {
  const registration = '@property --example { syntax: "<percentage>"; inherits: false; initial-value: 0%; }';
  const result = splitStyles(`${order};${registration}`);
  const registrations = (file) => {
    const found = [];
    postcss.parse(result.get(file)).walkAtRules('property', (rule) => {
      found.push([rule.params, rule.nodes.map(({ prop, value }) => [prop, value])]);
    });
    return found;
  };
  assert.deepEqual(registrations('base'), [['--example', [
    ['syntax', '"<percentage>"'], ['inherits', 'false'], ['initial-value', '0%'],
  ]]]);
  assert.deepEqual(registrations('button'), []);
});

test('keyframes stay whole and follow exclusive or shared animation users', () => {
  const expected = new Map();
  original.walkAtRules('keyframes', (node) => { expected.set(node.params, node.toString()); });
  const seen = new Set();
  for (const [id, sheet] of sheets) {
    sheet.walkAtRules('keyframes', (node) => {
      assert.equal(node.toString(), expected.get(node.params));
      assert.ok(!seen.has(node.params));
      seen.add(node.params);
      const users = [];
      for (const [file, css] of sheets) {
        const used = css.some((block) => block.name === 'layer' && block.toString().includes(node.params));
        if (used) users.push(file);
      }
      assert.equal(id, users.length === 1 ? users[0] : 'base');
    });
  }
  assert.deepEqual(seen, new Set(expected.keys()));
});

// Enumerate positive alternatives independently of the splitter. Keep
// relational and negative conditions intact. Strip only a final file guard.
function expand(nodes) {
  let list = [''];
  for (const node of nodes) {
    const terms = [':where', ':is'].includes(node.value)
      ? node.nodes.flatMap((arm) => expand(arm.nodes)).map((arm) => `${node.value}(${arm})`)
      : [node.toString()];
    list = list.flatMap((prefix) => terms.map((term) => prefix + term));
  }
  return list;
}

function indexDeclarations() {
  const sources = new Map();
  function visit(sheet, id) {
    sheet.walkRules((rule) => {
      if (rule.parent.name === 'keyframes' || rule.selector.startsWith('&')) return;
      const declarations = [];
      rule.walkDecls((decl) => { declarations.push(decl); });
      const body = declarations.map(({ prop, value, important }) => [prop, value, !!important]);
      const signature = JSON.stringify(body);
      const properties = new Set(body.map(([prop, , important]) => JSON.stringify([prop, important])));
      const context = [];
      for (let parent = rule.parent; parent.type !== 'root'; parent = parent.parent) {
        context.push([parent.name, parent.params]);
      }
      const parsed = selectorParser().astSync(rule.selector, { lossless: false });
      parsed.walkAttributes((node) => {
        if (node.operator) node.setValue(node.value, { quoteMark: '"' });
      });
      for (const selector of parsed.nodes) {
        assert.equal(selector.first.value, ':where');
        const nodes = [...selector.nodes];
        const end = nodes.length - (nodes.at(-1).value.startsWith('::') ? 2 : 1);
        const guard = nodes[end].toString();
        if (id && end > 0 && guard === `:where([data-uifn-component="${id}"])`) nodes.splice(end, 1);
        for (const term of expand(nodes)) {
          const key = term + JSON.stringify(context);
          if (!id) {
            if (!sources.has(key)) sources.set(key, new Map());
            assert.ok(!sources.get(key).has(signature), term);
            sources.get(key).set(signature, body);
            missing.add(key + signature);
          } else {
            const originals = sources.get(key);
            // Shared rules can repeat just the declarations that compete with earlier component rules.
            const exact = originals?.has(signature);
            assert.ok(exact || [...(originals?.values() ?? [])].some((entry) =>
              JSON.stringify(entry.filter(([prop, , important]) => properties.has(JSON.stringify([prop, important])))) === signature), term);
            if (exact) missing.delete(key + signature);
          }
        }
      }
    });
  }
  visit(original);
  for (const [id, sheet] of sheets) visit(sheet, id);
}

test('every original selector alternative survives with its declarations', () => {
  assert.deepEqual([...missing], []);
});

// Add every catalog part, then exercise the values in the sheet, including
// state attributes on non-root parts. These are samples, not a Cartesian product.
function page() {
  const { document } = new JSDOM('').window;
  function add(component, part, attributes = {}, parent = document.body, tag) {
    const entry = primitives.find((p) => p.id === component)?.anatomy.find((a) => a.id === part);
    const node = document.createElement(tag ?? entry?.element ?? 'div');
    if (component != null) node.dataset.uifnComponent = component;
    if (part) node.dataset.uifnPart = part;
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return parent.appendChild(node);
  }
  const values = new Map();
  const seen = new Set();
  original.walkRules((rule) => {
    if (rule.parent.name === 'keyframes') return;
    for (const selector of selectorParser().astSync(rule.selector).nodes) {
      selector.walkAttributes(({ attribute, value = '' }) => {
        if (!['data-uifn-component', 'data-uifn-part'].includes(attribute)) {
          values.set(attribute + '=' + value, { [attribute]: value });
        }
      });
      for (const arm of selector.first.nodes ?? []) {
        const parts = new Set();
        const components = new Set();
        const states = [];
        arm.walkAttributes(({ attribute, value = '' }) => {
          if (attribute === 'data-uifn-component') {
            if (value) components.add(value);
          } else if (attribute === 'data-uifn-part') {
            if (value) parts.add(value);
          } else states.push([attribute, value]);
        });
        if (!components.size) components.add('button');
        if (!parts.size) parts.add('root');
        for (const component of components) for (const part of parts) {
          for (const attrs of [{}, ...states.map(([key, value]) => ({ [key]: value }))]) {
            const key = JSON.stringify([component, part, attrs]);
            if (!seen.has(key)) add(component, part, attrs);
            seen.add(key);
          }
        }
      }
    }
  });
  for (const { id, anatomy } of primitives) {
    const root = add(id, 'root');
    for (const part of anatomy) add(id, part.id, {}, root);
    if (trio.includes(id)) for (const attrs of values.values()) add(id, 'root', attrs);
    for (const state of ['hover', 'active', 'focus-visible', 'focus-within', 'disabled']) {
      add(id, 'root', { [state === 'disabled' ? state : 'data-test-' + state]: '' });
    }
  }
  add('select', 'native', { 'data-test-user-invalid': '' });
  const probe = add('', null, { 'data-state': 'open' });
  add('unknown', 'trigger', { 'data-state': 'open' });
  const input = add('input', 'root', {}, add('fieldset', 'content'));
  const field = add('field', 'control', { 'aria-invalid': 'true' });
  add('textarea', 'root', {}, field);
  const native = add(null, null, {}, field, 'select');
  add('badge', 'root', {}, add('tabs', 'trigger'));
  add('input-group', 'input', { 'aria-invalid': 'true' }, add('input-group', 'root'));
  const progress = add('progress', 'range', { 'data-state': 'indeterminate' });
  const dialog = add('dialog', 'content', { 'data-state': 'closing' });
  const unstyled = add('button', 'root', { 'data-uifn-unstyled': 'true' });
  const hidden = add('button', 'root', { hidden: '', 'data-uifn-unstyled': 'true' });
  for (const id of ids.slice(1)) add(id, 'root', { 'data-uifn-unstyled': 'true' });
  return { document, native, hidden, probe, input, progress, dialog, unstyled };
}

// Match the emitted selectors independently of routing. Cache the intersection
// of two real DOM queries for repeated guards. Pseudo-elements have their own
// cascade on the originating node. Simulate interaction states with attributes.
function matcher(document) {
  const cache = new Map();
  function query(selector) {
    if (!cache.has(selector)) {
      const simulated = selector.replace(/:(hover|active|focus-visible|focus-within|user-invalid)\b/g, '[data-test-$1]');
      cache.set(selector, new Set(document.querySelectorAll(simulated)));
    }
    return cache.get(selector);
  }
  return (selectors) => {
    const targets = new Map();
    for (const selector of selectors) {
      const pseudo = selector.match(/::[\w-]+$/)?.[0] ?? '';
      const host = selector.slice(0, selector.length - pseudo.length);
      const guard = host.match(/:where\((?:\[data-uifn-component="[-\w]+"\]|:not\(\[data-uifn-component="[^()]+\))\)$/)?.[0];
      const candidates = query(guard && guard !== host ? host.slice(0, -guard.length) : host);
      if (!targets.has(pseudo)) targets.set(pseudo, new Set());
      for (const element of candidates) {
        if (!guard || query(guard).has(element)) targets.get(pseudo).add(element);
      }
    }
    return targets;
  };
}

function collect(sheet, match) {
  const blocks = [];
  function visit(node, selectors, layer, conditions, depth = 0) {
    if (node.name === 'keyframes' || node.name === 'property') return;
    if (node.name === 'layer' && node.params === 'base') {
      assert.ok(layer >= 0);
      depth++;
    } else if (node.name === 'layer') layer = layers.indexOf(node.params);
    else if (node.type === 'atrule') conditions = [...conditions, (node.name + ' ' + node.params).trim()];
    if (node.type === 'rule') {
      selectors = node.selectors.flatMap((s) => s.startsWith('&') ? selectors.map((p) => p + s.slice(1)) : [s]);
    }
    const declarations = node.nodes.filter((n) => n.type === 'decl');
    if (declarations.length) {
      assert.ok(layer >= 0);
      blocks.push({ targets: match(selectors), layer, depth, conditions, declarations });
    }
    for (const child of node.nodes) if (child.nodes) visit(child, selectors, layer, conditions, depth);
  }
  visit(sheet, [], -1, []);
  return blocks;
}

// Check source order within each set of potentially competing properties,
// including shorthands. Unrelated properties can move past one another.
function inputGroup(prop) {
  if (prop.startsWith('--')) return prop;
  if (/^(min-|max-)?(width|height|inline-size|block-size)$/.test(prop)) return 'size';
  if (['left', 'right', 'top', 'bottom'].includes(prop)) return 'inset';
  if (prop === 'line-height') return 'font';
  if (prop.endsWith('-gap')) return 'gap';
  if (/^(align|place|justify)-/.test(prop)) return 'alignment';
  return prop.replace(/^-webkit-/, '').split('-')[0];
}

// Every selector has zero specificity apart from the pseudo-element, which
// has its own cascade. Visit weaker sublayers first, reversing for important.
// Resolve revert-layer at that exact depth before combining the layers.
function compute(blocks, active, selection) {
  const styles = new Map();
  const enabled = blocks.filter(({ conditions }) => conditions.every((c) => active.includes(c)));
  for (const important of [false, true]) {
    const sorted = [...enabled].sort((a, b) => (important ? 1 : -1) * (a.depth - b.depth));
    for (const { targets, layer, depth, declarations } of sorted) {
      const entries = declarations.filter((decl) => !!decl.important === important);
      if (!entries.length) continue;
      const rank = important ? 2 * layers.length - layer : layer;
      for (const [pseudo, elements] of targets) for (const element of elements) {
        if (selection && !selection.includes(element.dataset.uifnComponent)) continue;
        if (!styles.has(element)) styles.set(element, new Map());
        const parts = styles.get(element);
        if (!parts.has(pseudo)) parts.set(pseudo, { byRank: [], inputs: [] });
        const { byRank, inputs } = parts.get(pseudo);
        const sublayers = byRank[rank] ??= new Map();
        if (!sublayers.has(depth)) sublayers.set(depth, {});
        const values = sublayers.get(depth);
        const trace = inputs[rank] ??= new Map();
        for (const decl of entries) {
          const { prop, value } = decl;
          // Repeating an identical declaration changes its position but adds no other cascade effect.
          const declaration = JSON.stringify([prop, value]);
          trace.delete(declaration);
          trace.set(declaration, prop);
          if (value === 'revert-layer' && prop !== 'all') delete values[prop];
          else if (prop === 'all' && value === 'revert-layer') {
            for (const key in values) {
              if (!key.startsWith('--') && !['direction', 'unicode-bidi'].includes(key)) delete values[key];
            }
          } else values[prop] = value;
        }
      }
    }
  }
  for (const parts of styles.values()) for (const style of parts.values()) {
    style.byRank = style.byRank.map((levels) => Object.assign({}, ...levels.values()));
    style.values = Object.assign({}, ...style.byRank);
    style.inputs = style.inputs.map((trace) => {
      const groups = {};
      for (const [index, prop] of trace) (groups[inputGroup(prop)] ??= []).push(index);
      return groups;
    });
  }
  return styles;
}

test('normal rules, important rules and layer resets use the correct sublayer order', () => {
  const { document } = new JSDOM('<button></button>').window;
  const sheet = postcss.parse(`
    @layer uifn.reset { :where(button) { padding: inherit } }
    @layer uifn.components {
      :where(button) { color: inherit; display: block !important; padding: revert-layer }
      @layer base {
        :where(button) { color: initial; display: none !important; padding: initial }
      }
    }
  `);
  const blocks = collect(sheet, matcher(document));
  for (const order of [blocks, [...blocks].reverse()]) {
    const styles = compute(order, []).get(document.querySelector('button')).get('');
    assert.deepEqual(styles.values, { color: 'inherit', display: 'none', padding: 'initial' });
  }
});

test('an earlier rule in the component layer preserves the Switch focus ring', () => {
  const { document } = new JSDOM(
    '<button data-uifn-component="switch" data-uifn-part="control" data-test-focus-visible></button>',
  ).window;
  const match = matcher(document);
  const app = collect(postcss.parse(`
    @layer uifn.components {
      :where([data-uifn-component="switch"][data-uifn-part="control"]:focus-visible) { outline-offset: 0 }
    }
  `), match);
  const offset = (blocks) => compute([...app, ...blocks], []).get(document.querySelector('button')).get('').values['outline-offset'];
  const expected = offset(collect(original, match));
  assert.equal(expected, 'max(2px, .125rem)');
  assert.equal(offset(['base', 'switch'].flatMap((id) => collect(sheets.get(id), match))), expected);
});

test('the full cascade survives three import orders and both component subsets', () => {
  const { document, native, hidden, input, probe, progress, dialog, unstyled } = page();
  const match = matcher(document);
  const baseline = collect(original, match);
  const files = new Map(ids.map((id) => [id, collect(sheets.get(id), match)]));
  // Every declaration competes in its original layer, including with the app's own rules.
  for (const [id, blocks] of files) {
    for (const { layer, depth, targets } of blocks) {
      if (layers[layer] === 'uifn.reset') {
        assert.equal(id, 'base');
        continue;
      }
      assert.equal(depth, 0);
      if (id !== 'base') for (const nodes of targets.values()) for (const node of nodes) {
        assert.equal(id, node.dataset.uifnComponent);
      }
    }
  }
  const components = ids.slice(1);
  const shuffled = [...components];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = (i * 37 + 11) % (i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const touch = 'media (pointer: coarse)';
  const reduce = 'media (prefers-reduced-motion: reduce)';
  const forced = 'media (forced-colors: active)';
  const supports = 'supports (interactivity: inert)';
  for (const active of [['supports not (interactivity: inert)'], [touch, supports, 'starting-style'],
    [forced, reduce, forced + ' and (prefers-reduced-motion: reduce)', supports]]) {
    const expected = compute(baseline, active);
    const values = (node) => expected.get(node).get('').values;
    assert.equal(values(input)['inline-size'], '1.125rem');
    assert.equal(values(probe)['--uifn-part-accent'], 'var(--uifn-component-accent)');
    if (active.includes(supports)) assert.equal(values(dialog).interactivity, 'inert');
    else assert.equal(values(dialog).display, 'none');
    assert.equal(values(native)['inline-size'], '100%');
    assert.equal(values(hidden).display, 'none');
    assert.equal(values(unstyled).color, active.includes(forced) ? 'CanvasText' : undefined);
    assert.equal(values(unstyled).cursor, undefined);
    assert.equal(values(unstyled)['box-sizing'], 'border-box');
    if (active.includes(touch)) assert.equal(values(input)['font-size'], 'max(16px, var(--uifn-typography-size-md, .875rem))');
    if (active.includes(reduce)) {
      assert.equal(values(progress).animation, 'none');
      assert.match(values(progress).background, /CanvasText/);
    }
    for (const order of [ids, ['base', ...[...components].reverse()], ['base', ...shuffled], ['base', ...trio], ['base', ...dozen]]) {
      const subset = order.length < ids.length ? order.slice(1) : null;
      const actual = compute(order.flatMap((id) => files.get(id)), active, subset);
      for (const [element, styles] of expected) {
        if (subset && !subset.includes(element.dataset.uifnComponent)) continue;
        assert.deepEqual(actual.get(element), styles, `${element.dataset.uifnComponent}.${element.dataset.uifnPart} ${active}`);
        actual.delete(element);
      }
      assert.equal(actual.size, 0);
    }
  }
});
