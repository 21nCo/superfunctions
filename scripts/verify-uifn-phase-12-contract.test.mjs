import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PHASE_12_MUTATION_CODES,
  classifyPhase12Mutations,
  svelteDomBindingWiringIssues,
  verifyPhase12Contract,
} from './verify-uifn-phase-12-contract.mjs';

test('TV-SVELTE-001-P accepts the canonical source contract', () => {
  assert.deepEqual(verifyPhase12Contract(), []);
});

test('TV-SVELTE-001-N classifies raw source exports exactly', () => {
  assert.deepEqual(
    classifyPhase12Mutations({ rawSourceExport: true }),
    [PHASE_12_MUTATION_CODES.rawSourceExport],
  );
});

test('TV-SVELTE-001-N classifies controller recreation exactly', () => {
  assert.deepEqual(
    classifyPhase12Mutations({ recreateControllerOnUpdate: true }),
    [PHASE_12_MUTATION_CODES.recreateControllerOnUpdate],
  );
});

test('TV-SVELTE-001-N preserves deterministic multi-mutation ordering', () => {
  assert.deepEqual(
    classifyPhase12Mutations({ rawSourceExport: true, recreateControllerOnUpdate: true }),
    ['UIFN_PACKAGE_RAW_SOURCE_EXPORT', 'UIFN_SERVICE_RECREATED_ON_UPDATE'],
  );
});

test('TV-SVELTE-001-N expects exactly svelteFileUploadBinding, and only for FileUpload', () => {
  const { primitives } = JSON.parse(readFileSync('uifn/catalog/generated/catalog.json', 'utf8'));
  const named = (name) => primitives.find((primitive) => primitive.name === name);
  const read = (id) => readFileSync(`uifn/svelte/lib/generated/${id}/definition.ts`, 'utf8');
  const issues = (name, source) => svelteDomBindingWiringIssues(named(name), source).length;
  const field = '\n  domBindings: [svelteFileUploadBinding],';
  const upload = read('file-upload');
  assert.equal(issues('FileUpload', upload), 0);
  for (const wrong of ['', '\n  domBindings: [],', '\n  domBindings: [otherBinding],', '\n  domBindings: [svelteFileUploadBinding, otherBinding],', `${field}\n  domBindings: [otherBinding],`]) {
    assert.notEqual(issues('FileUpload', upload.replace(field, wrong)), 0, JSON.stringify(wrong));
  }
  assert.equal(issues('FileUpload', upload.replace('file-upload-binding.js', 'other.js')), 1);
  const contract = /\n  (?:contract|createController)[:,]/;
  for (const [name, id] of [['Badge', 'badge'], ['Input', 'input'], ['Tabs', 'tabs']]) {
    const source = read(id);
    assert.equal(issues(name, source), 0);
    const wrong = source.includes('domBindings: [') ? source.replace(/\n {2}domBindings: \[.*\],/, field) : source.replace(contract, (line) => `${field}${line}`);
    assert.notEqual(wrong, source);
    assert.equal(issues(name, wrong), 1);
  }
});
