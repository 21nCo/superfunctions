import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const ids = JSON.parse(read('../../catalog/generated/catalog.json')).primitives.map(({ id }) => id);
for (const id of ids) {
  if (id === 'base' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) throw new Error(`Invalid component id: ${id}`);
}
const attribute = 'data-uifn-component';
const marker = (id) => `[${attribute}="${id}"]`;
const fileIds = ['base', ...ids];
// At this many guarded copies, start a fresh pair of layers instead.
const copyLimit = 12;

function unsupported(node) {
  throw node.error(`Cannot split ${node.selector ?? '@' + node.name + ' ' + node.params}`);
}

function parseSelector(rule) {
  let parsed;
  try {
    parsed = selectorParser().astSync(rule.selector, { lossless: false });
  } catch {
    unsupported(rule);
  }
  parsed.walkAttributes((node) => {
    if (node.attribute !== attribute) return;
    if (node.namespace || node.insensitive || (node.operator && (node.operator !== '=' || !ids.includes(node.value)))) {
      unsupported(rule);
    }
  });
  return parsed.nodes;
}

// Inside :where(), pruning positive alternatives cannot change specificity.
// Only the last compound constrains the subject. Preserve ancestors, siblings,
// :not() and :has() verbatim, even when they mention another component.
function project(nodes, id) {
  const start = nodes.findLastIndex((n) => n.type === 'combinator') + 1;
  let text = nodes.slice(0, start).join('');
  let part, tag;
  let bounded = false;
  let specific = false;
  for (const node of nodes.slice(start)) {
    if (node.type === 'attribute' && node.attribute === attribute && node.operator === '=') {
      if (node.value !== id) return;
      bounded = specific = true;
    }
    if (node.type === 'tag') tag = node.value.toLowerCase();
    if (node.attribute === 'data-uifn-part' && node.operator === '=' && !node.insensitive) part = node.value;
    if (id !== 'base' && node.type === 'pseudo' && node.value === ':not' && node.nodes.some((arm) =>
      arm.nodes.length === 1 && arm.first.attribute === attribute && !arm.first.operator)) return;
    if (node.type === 'pseudo' && [':where', ':is'].includes(node.value)) {
      const arms = node.nodes.map((arm) => project(arm.nodes, id)).filter(Boolean);
      if (!arms.length) return;
      if (arms.every((arm) => arm.part === arms[0].part)) part ??= arms[0].part;
      if (arms.every((arm) => arm.tag === arms[0].tag)) tag ??= arms[0].tag;
      bounded ||= arms.every((arm) => arm.bounded);
      specific ||= arms.some((arm) => arm.specific);
      text += `${node.value}(${arms.map((arm) => arm.text).join(',')})`;
    } else text += node;
  }
  return { text, bounded, specific, part, tag };
}

// Group possible shorthand, longhand and logical/physical collisions. It is
// safe to overestimate: a false positive only costs an extra guarded rule.
function family(prop) {
  if (prop.startsWith('--')) return prop;
  prop = prop.toLowerCase();
  const size = prop.match(/^(min-|max-)?(inline-size|block-size|width|height)$/);
  if (size) return (size[1] ?? '') + 'size';
  if (/^(left|right|top|bottom)$/.test(prop)) return 'inset';
  if (prop === 'line-height') return 'font';
  if (/^(column|row)-gap$/.test(prop)) return 'gap';
  if (/^(align|justify|place)-/.test(prop)) return 'alignment';
  return prop.replace(/^-webkit-/, '').split('-')[0];
}

function overlaps(a, b) {
  if (a.pseudo !== b.pseudo || (a.part && b.part && a.part !== b.part) ||
    (a.tag && b.tag && a.tag !== b.tag)) return false;
  return a.properties.has('all') || b.properties.has('all') ||
    [...a.properties].some((prop) => b.properties.has(prop));
}

function describe(rule) {
  const properties = new Set();
  let important = false;
  rule.walkDecls((decl) => {
    if (decl.important) important = true;
    else properties.add(family(decl.prop));
  });
  const candidates = new Map();
  for (const selector of parseSelector(rule)) {
    const nodes = [...selector.nodes];
    const pseudo = nodes.at(-1)?.value?.startsWith('::') ? nodes.pop().toString() : '';
    if (!nodes.length || nodes.some((node) => node.type !== 'pseudo' || node.value !== ':where')) unsupported(rule);
    for (const id of fileIds) {
      const branch = project(nodes, id);
      if (!branch) continue;
      if (!candidates.has(id)) candidates.set(id, []);
      candidates.get(id).push({ ...branch, pseudo, properties });
    }
  }
  return { candidates, important };
}

function route({ candidates, important }, history, importantIds) {
  const targets = new Map();
  const next = new Map(history);
  let copies = 0;
  for (const [id, branches] of candidates) {
    const earlier = history.get(id) ?? [];
    const keep = branches.filter((branch) => id === 'base' || branch.specific ||
      (important && importantIds.has(id)) || earlier.some((prior) => overlaps(branch, prior)));
    if (!keep.length) continue;
    if (id !== 'base') {
      next.set(id, earlier.concat(keep));
      if (keep.some((branch) => !branch.specific)) copies++;
    }
    const selectors = keep.map(({ text, bounded, pseudo }) => {
      let guard = '';
      if (id !== 'base' && !bounded) guard = `:where(${marker(id)})`;
      if (id === 'base' && important && importantIds.size) {
        guard = `:where(:not(${[...importantIds].map(marker).join(',')}))`;
      }
      return text + guard + pseudo;
    });
    targets.set(id, selectors.join(','));
  }
  return { targets, copies, next };
}

// Important declarations reverse layer order. Find every file needing a
// local important rule (including mixed rules with a normal conflict), then
// route all its shared important declarations locally, excluding it in base.
// The first pass ignores section boundaries, so it can only overestimate.
function plan(layer) {
  const rules = new Map();
  let history = new Map();
  const importantIds = new Set();
  layer.walkRules((rule) => {
    if (rule.selector.startsWith('&')) return;
    const info = describe(rule);
    rules.set(rule, info);
    const { targets, next } = route(info, history, importantIds);
    history = next;
    if (info.important) {
      for (const id of targets.keys()) if (id !== 'base') importantIds.add(id);
    }
  });
  return { rules, importantIds, history: new Map() };
}

// A nested condition on & keeps the parent's subject. A nested descendant
// would need its own routing and cannot simply travel with the parent.
function checkNesting(parent) {
  for (const child of parent.nodes) {
    if (child.type === 'decl' || child.type === 'comment') continue;
    if (child.type === 'rule') {
      for (const { nodes } of parseSelector(child)) {
        if (nodes[0]?.type !== 'nesting' || nodes.slice(1).some((n) => n.value !== ':where')) unsupported(child);
      }
    } else if (!child.nodes || !['media', 'supports', 'starting-style'].includes(child.name)) unsupported(child);
    checkNesting(child);
  }
}

export function splitStyles(css) {
  const source = postcss.parse(css, { from: 'styles.css' });
  const [order, ...blocks] = source.nodes.filter((node) => node.type !== 'comment');
  if (!order || order.name !== 'layer' || order.nodes) throw source.error('Expected a layer order before style rules');
  const keyframes = blocks.filter((node) => node.name === 'keyframes');
  const frames = new Map(keyframes.map((node) => [node.params, new Set()]));
  for (const node of keyframes) node.remove();

  // Drop formatting between nodes, without rewriting declaration values.
  source.walkComments((node) => { node.remove(); });
  source.walk((node) => {
    node.raws.semicolon = false;
    node.raws.before = '';
    node.raws.between = node.type === 'decl' ? ':' : '';
    node.raws.after = '';
  });
  const sheets = new Map(fileIds.map((id) => [id, postcss.root({ nodes: [order.clone()] })]));

  function distribute(nodes, parents, state, reset) {
    let canSplit = !!reset;
    for (const node of nodes) {
      if (node.type === 'rule') {
        checkNesting(node);
        const info = state?.rules.get(node);
        if (!info) unsupported(node);
        let batch = route(info, state.history, state.importantIds);
        if (canSplit && batch.copies >= copyLimit && !info.important && node !== reset) {
          // Finish both sublayers with their own reset. Two extra levels
          // put the preceding local rules below the next shared rules.
          // Nested layers need no order statement across imports.
          distribute([reset], parents, state);
          for (const [id, group] of parents) {
            if (!group.nodes.length) continue;
            const outer = group.clone({ nodes: [] });
            const inner = group.assign({ params: 'base' });
            parents.set(id, outer.append(inner.clone({ nodes: [] }).append(inner)));
          }
          batch = route(info, new Map(), state.importantIds);
        }
        const { targets, next } = batch;
        state.history = next;
        if (info.important) canSplit = false;
        node.walkDecls(/^animation(-name)?$/, ({ value }) => {
          for (const animation of postcss.list.comma(value)) {
            if (animation === 'none') continue;
            const names = postcss.list.space(animation).filter((word) => frames.has(word));
            if (names.length !== 1) unsupported(node);
            for (const id of targets.keys()) frames.get(names[0]).add(id);
          }
        });
        for (const [id, selector] of targets) parents.get(id).append(node.clone({ selector }));
      } else if (node.name === 'layer' && node.params === 'uifn.reset') {
        // The reset occupies its own layer, with no source-order ties.
        parents.get('base').append(node.clone());
      } else if (['layer', 'media', 'supports', 'starting-style'].includes(node.name) && node.nodes) {
        const groups = new Map([...parents.keys()].map((id) => [id, node.clone({ nodes: [] })]));
        const layer = node.name === 'layer';
        const last = node.last;
        const resetRule = layer && last?.type === 'rule' && last.nodes.length === 1 &&
          last.first.prop === 'all' && last.first.value === 'revert-layer' ? last : null;
        distribute(node.nodes, groups, layer ? plan(node) : state, resetRule);
        canSplit = false;
        const base = groups.get('base');
        if (node.name === 'layer' && base.nodes.length) {
          // Keep the shared all: revert-layer here too, so reverting a
          // component never uncovers shared defaults on unstyled parts.
          groups.set('base', node.clone({ nodes: [] }).append(base.assign({ params: 'base' })));
        }
        for (const [id, group] of groups) if (group.nodes.length) parents.get(id).append(group);
      } else unsupported(node);
    }
  }

  distribute(blocks.filter((node) => node.name !== 'keyframes'), sheets);
  for (const node of keyframes) {
    const users = frames.get(node.params);
    sheets.get(users.size === 1 ? [...users][0] : 'base').append(node);
  }
  return new Map([...sheets].map(([id, root]) => [id, root.toString().trim() + '\n']));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const files = splitStyles(read('../src/styles.css'));
  const directory = new URL('../dist/styles/', import.meta.url);
  mkdirSync(directory, { recursive: true });
  for (const [id, css] of files) writeFileSync(new URL(`${id}.css`, directory), css);
}
