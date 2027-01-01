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
    // Identifier values need no quotes. Keep quoted values that need escapes or cannot be CSS identifiers.
    if (node.quoteMark && /^[a-zA-Z_][a-zA-Z_0-9-]*$/.test(node.value)) {
      node.setValue(node.value, { quoteMark: null });
    }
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
  let parts, tags;
  let bounded = false;
  let specific = false;
  for (const node of nodes.slice(start)) {
    if (node.type === 'attribute' && node.attribute === attribute && node.operator === '=') {
      if (node.value !== id) return;
      bounded = specific = true;
    }
    if (node.type === 'tag') tags = new Set([node.value.toLowerCase()]);
    if (node.attribute === 'data-uifn-part' && node.operator === '=' && !node.insensitive) parts = new Set([node.value]);
    if (id !== 'base' && node.type === 'pseudo' && node.value === ':not' && node.nodes.some((arm) =>
      arm.nodes.length === 1 && arm.first.attribute === attribute && !arm.first.operator)) return;
    if (node.type === 'pseudo' && [':where', ':is'].includes(node.value)) {
      const arms = node.nodes.map((arm) => project(arm.nodes, id)).filter(Boolean);
      if (!arms.length) return;
      if (!parts && arms.every((arm) => arm.parts)) parts = new Set(arms.flatMap((arm) => [...arm.parts]));
      if (!tags && arms.every((arm) => arm.tags)) tags = new Set(arms.flatMap((arm) => [...arm.tags]));
      bounded ||= arms.every((arm) => arm.bounded);
      specific ||= arms.some((arm) => arm.specific);
      text += `${node.value}(${arms.map((arm) => arm.text).join(',')})`;
    } else text += node;
  }
  return { text, bounded, specific, parts, tags };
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

const declarationFamily = (decl) => (decl.important ? '!' : '') + family(decl.prop);

function sharesSubject(a, b) {
  if (a.pseudo !== b.pseudo || (a.parts && b.parts && ![...a.parts].some((part) => b.parts.has(part))) ||
    (a.tags && b.tags && ![...a.tags].some((tag) => b.tags.has(tag)))) return false;
  return true;
}

function competes(prop, others) {
  if (others.has(prop)) return true;
  const important = prop.startsWith('!');
  const name = important ? prop.slice(1) : prop;
  if (name.startsWith('--')) return false;
  const all = important ? '!all' : 'all';
  return prop === all
    ? [...others].some((other) => other.startsWith('!') === important && !other.replace(/^!/, '').startsWith('--'))
    : others.has(all);
}

function describe(rule) {
  const properties = new Set();
  rule.walkDecls((decl) => { properties.add(declarationFamily(decl)); });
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
  return candidates;
}

function route(candidates, history) {
  const targets = new Map();
  for (const [id, branches] of candidates) {
    const earlier = history.get(id) ?? [];
    const local = [];
    const groups = new Map();
    for (const branch of branches) {
      const { text, bounded, pseudo } = branch;
      const wholeRule = id === 'base' || branch.specific;
      const competitors = wholeRule ? [] : earlier.filter((prior) => sharesSubject(branch, prior));
      const properties = wholeRule ? branch.properties : new Set([...branch.properties].filter((prop) =>
        competitors.some((prior) => competes(prop, prior.properties))));
      if (!properties.size) continue;
      const guard = id !== 'base' && !bounded ? `:where(${marker(id)})` : '';
      const key = [...properties].join(',');
      if (!groups.has(key)) groups.set(key, { properties, selectors: [] });
      groups.get(key).selectors.push(text + guard + pseudo);
      local.push({ ...branch, properties });
    }
    if (local.length && id !== 'base') history.set(id, earlier.concat(local));
    if (groups.size) targets.set(id, groups.values());
  }
  return targets;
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

  function distribute(nodes, parents, history) {
    for (const node of nodes) {
      if (node.type === 'rule') {
        checkNesting(node);
        if (!history) unsupported(node);
        // Stay in the source layer so consumer rules keep their precedence. Base loads first, so replay a later
        // shared rule in each component file where it can compete with an earlier local declaration.
        const targets = route(describe(node), history);
        for (const [id, groups] of targets) for (const { properties, selectors } of groups) {
          const copy = node.clone({ selector: selectors.join(',') });
          copy.walkDecls((decl) => {
            if (!properties.has(declarationFamily(decl))) {
              decl.remove();
              return;
            }
            if (!/^animation(-name)?$/.test(decl.prop)) return;
            for (const animation of postcss.list.comma(decl.value)) {
              if (animation === 'none') continue;
              const names = postcss.list.space(animation).filter((word) => frames.has(word));
              if (names.length !== 1) unsupported(node);
              frames.get(names[0]).add(id);
            }
          });
          copy.walk((child) => { if (child.nodes && !child.nodes.length) child.remove(); });
          parents.get(id).append(copy);
        }
      } else if (node.name === 'property' || (node.name === 'layer' && node.params === 'uifn.reset')) {
        // Registrations and reset rules are shared by all the component sheets.
        parents.get('base').append(node.clone());
      } else if (['layer', 'media', 'supports', 'starting-style'].includes(node.name) && node.nodes) {
        const groups = new Map([...parents.keys()].map((id) => [id, node.clone({ nodes: [] })]));
        distribute(node.nodes, groups, node.name === 'layer' ? new Map() : history);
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
