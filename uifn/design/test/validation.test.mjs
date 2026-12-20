import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

import { migrateDesign, validateDesign } from '../dist/index.mjs';
import { catalog, example, schema, theme } from './fixtures.mjs';

const matchesSchema = new Ajv2020({ strict: true, allowUnionTypes: true }).compile(schema);
const card = (design) => design.nodes[0];
const group = (design) => card(design).slots.content[1];
const meter = (design) => card(design).slots.content[3];
const firstButton = (design) => group(design).alternatives[0].nodes[0];
const groupPath = '/nodes/0/slots/content/1';
const tokenPath = '/nodes/0/slots/content/3/props/value';

function expectFailure(result, path) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(result.diagnostics.some((item) => item.path === path && item.reason), JSON.stringify(result));
}

test('the checked-in file round-trips without altering the theme, ordered tree or references', () => {
  assert.equal(validateDesign({ ...example, theme }, catalog).ok, true);
  assert.equal(matchesSchema(example), true, JSON.stringify(matchesSchema.errors));
  const source = JSON.stringify(example);
  const original = JSON.parse(source);
  for (const check of [validateDesign, migrateDesign]) {
    const result = check(original, catalog);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.design, original);
    assert.equal(JSON.stringify(result.design), source);
    assert.deepEqual(card(result.design).slots.content.map(({ kind }) => kind), ['text', 'alternatives', 'text', 'component']);
    assert.equal(firstButton(result.design).primitive, 'button');
    assert.deepEqual(meter(result.design).props.value, { $token: 'density.comfortable' });
    assert.deepEqual(group(result.design).alternatives.map(({ name }) => name), ['save', 'apply']);
    assert.equal(group(result.design).default, 'save');
    assert.equal(group(result.design).alternatives[1].nodes[0].slots.label[0].text, 'Apply <changes> {now}');
  }
});

const malformed = [
  ['unknown envelope key', (d) => { d['weird/~'] = true; }, '/weird~1~0'],
  ['non-array node list', (d) => { d.nodes = {}; }, '/nodes'],
  ['unknown node field', (d) => { card(d).html = '<p>Hi</p>'; }, '/nodes/0/html'],
  ['missing primitive', (d) => { delete card(d).primitive; }, '/nodes/0/primitive'],
  ['non-array named slot', (d) => { card(d).slots.title = {}; }, '/nodes/0/slots/title'],
  ['empty named slot', (d) => { card(d).slots[''] = []; }, '/nodes/0/slots/'],
  ['non-string literal text', (d) => { card(d).slots.title[0].text = 5; }, '/nodes/0/slots/title/0/text'],
  ['unknown node kind', (d) => { d.nodes.push({ kind: 'html' }); }, '/nodes/1/kind'],
  ['malformed reference', (d) => { meter(d).props.value.$token = []; }, `${tokenPath}/$token`],
  ['extra reference field', (d) => { meter(d).props.value.fallback = 1; }, `${tokenPath}/fallback`],
  ['invalid theme token tree', (d) => { d.theme.tokens = null; }, '/theme/tokens'],
  ['malformed token group with a dotted key', (d) => { d.theme.tokens['color.text'] = false; }, '/theme/tokens/color.text'],
  ['malformed reduced-motion value', (d) => { d.theme.tokens.motion.duration.fast.$extensions.uifn.reducedMotionValue = null; }, '/theme/tokens/motion/duration/fast/$extensions/uifn/reducedMotionValue'],
  ['invalid slot name', (d) => { group(d).slot = '_save'; }, `${groupPath}/slot`],
  ['invalid variant name', (d) => { group(d).alternatives[1].name = 'a'.repeat(65); }, `${groupPath}/alternatives/1/name`],
  ['missing default', (d) => { delete group(d).default; }, `${groupPath}/default`],
  ['too few variants', (d) => { group(d).alternatives.pop(); }, `${groupPath}/alternatives`],
  ['too many variants', (d) => { group(d).alternatives = Array.from({ length: 65 }, (_, i) => ({ name: `v${i}`, nodes: [] })); }, `${groupPath}/alternatives`],
  ['unsupported file version', (d) => { d.formatVersion = 2; }, '/formatVersion'],
  ['string file version', (d) => { d.formatVersion = '1'; }, '/formatVersion'],
  ['missing file version', (d) => { delete d.formatVersion; }, '/formatVersion'],
];

for (const [name, change, path] of malformed) {
  test(`schema and runtime reject ${name}`, () => {
    const input = structuredClone(example);
    change(input);
    assert.equal(matchesSchema(input), false);
    expectFailure(validateDesign(input, catalog), path);
    expectFailure(migrateDesign(input, catalog), path);
  });
}

const unresolved = [
  ['catalog version that differs from the supplied catalog', (d) => { d.catalogVersion = '9.0.0'; }, '/catalogVersion'],
  ['unknown primitive in a non-default branch', (d) => { group(d).alternatives[1].nodes[0].primitive = 'unknown'; }, `${groupPath}/alternatives/1/nodes/0/primitive`],
  ['unknown theme-token name', (d) => { meter(d).props.value.$token = 'density.missing'; }, `${tokenPath}/$token`],
  ['unknown theme alias target', (d) => { d.theme.tokens.color.text.primary.$value = '{color.text.missing}'; }, '/theme/tokens/color/text/primary'],
  ['unknown theme contrast target', (d) => {
    d.theme.tokens.color.text.muted.$extensions = { uifn: { contrastAgainst: 'color.text.missing' } };
  }, '/theme/tokens/color/text/muted/$extensions/uifn/contrastAgainst'],
  ['non-color additional theme contrast target', (d) => {
    d.theme.tokens.color.text.muted.$extensions = { uifn: { additionalContrastAgainst: ['color.surface.canvas', 'density.comfortable'] } };
  }, '/theme/tokens/color/text/muted/$extensions/uifn/additionalContrastAgainst/1'],
  ['duplicate nested alternative slot name', (d) => { group(d).alternatives[1].nodes.push(structuredClone(group(d))); }, `${groupPath}/alternatives/1/nodes/1/slot`],
  ['duplicate variant name', (d) => { group(d).alternatives[1].name = 'save'; }, `${groupPath}/alternatives/1/name`],
  ['default absent from its alternative list', (d) => { group(d).default = 'another'; }, `${groupPath}/default`],
];

for (const [name, change, path] of unresolved) {
  test(`runtime rejects ${name}`, () => {
    const input = structuredClone(example);
    change(input);
    assert.equal(matchesSchema(input), true, JSON.stringify(matchesSchema.errors));
    expectFailure(validateDesign(input, catalog), path);
    expectFailure(migrateDesign(input, catalog), path);
  });
}

test('accepts 64 alternatives and 256 groups and rejects a 257th group', () => {
  const alternatives = Array.from({ length: 64 }, (_, i) => ({ name: `V${i}.a_b-`, nodes: [] }));
  const nodes = Array.from({ length: 256 }, (_, i) => ({
    kind: 'alternatives', slot: `S${i}`, default: alternatives[63].name, alternatives,
  }));
  nodes[0].slot = 'x'.repeat(64);
  const input = { ...example, nodes };
  assert.equal(validateDesign(input, catalog).ok, true);
  nodes.push({ ...nodes[0], slot: 'overflow' });
  expectFailure(validateDesign(input, catalog), '/nodes/256/slot');
});

test('plain JSON props and literal text are preserved as data', () => {
  const input = structuredClone(example);
  firstButton(input).props.data = JSON.parse('{"__proto__":{"literal":true},"nested":[null,false,42,{"$token":"plain data"}]}');
  input.theme.tokens.$extensions = { 'studio.note': { label: 'Group metadata' } };
  input.theme.tokens.density.comfortable.$extensions = { 'studio.note': { label: 'Token metadata' } };
  const before = JSON.stringify(input);
  const result = validateDesign(input, catalog);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(JSON.stringify(result.design), before);
});

test('a non-object root is diagnosed at the document root by both APIs', () => {
  for (const input of [null, [], 'text']) {
    for (const check of [validateDesign, migrateDesign]) expectFailure(check(input, catalog), '');
  }
});

test('a non-object node produces one diagnostic at its position', () => {
  const result = validateDesign({ ...example, nodes: [null] }, catalog);
  expectFailure(result, '/nodes/0');
  assert.equal(result.diagnostics.length, 1);
});
