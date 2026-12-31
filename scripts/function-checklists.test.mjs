import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from './function-checklists.mjs';
import { REPO_ROOT } from './owners.mjs';

const outputs = ['AGENTS.md', 'skill/SKILL.md', 'reviewfn-lens.json'];
const intro = '# Fixture checklist\n\nReview apps that use the fixture package.\n\n';
const item = '- Avoid unbatched reads. Pass one array. Look for separate calls.\n';

function fixture(t, body = item, heading = intro) {
  const root = mkdtempSync(join(tmpdir(), 'function-checklists-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'datafn'));
  writeFileSync(join(root, 'datafn/checklist.md'), heading + body);
  return root;
}

test('generation is byte-identical and all formats carry the same instructions', (t) => {
  const root = fixture(t);
  const readOutputs = () => outputs.map(file => readFileSync(join(root, 'datafn/client', file)));
  run({ root });
  const first = readOutputs();
  run({ root });
  assert.deepEqual(readOutputs(), first);
  run({ root, check: true });

  const [agents, skill, lens] = first.map(file => file.toString());
  assert.match(agents, /^<!-- Generated from datafn\/checklist\.md/);
  assert.ok(agents.endsWith(intro + item));
  const frontmatterEnd = skill.indexOf('\n---\n', 4);
  assert.match(skill.slice(0, frontmatterEnd), /^---\nname: datafn-checklist\ndescription: "Review apps that use the fixture package\."$/);
  assert.equal(skill.slice(frontmatterEnd + '\n---\n\n'.length), agents);
  assert.deepEqual(JSON.parse(lens), { id: 'datafn-checklist', version: '1', instructions: agents, mode: 'advisory' });
});

for (const file of outputs) {
  test(`check reports an edit to ${file} without writing it`, (t) => {
    const root = fixture(t);
    run({ root });
    const target = join(root, 'datafn/client', file);
    const edited = 'manual edit\n';
    writeFileSync(target, edited);
    assert.throws(() => run({ root, check: true }), error => error.message.includes(`datafn/client/${file}\n`));
    assert.equal(readFileSync(target, 'utf8'), edited);
  });
}

test('check reports all missing outputs', (t) => {
  const root = fixture(t);
  assert.throws(() => run({ root, check: true }), error => outputs.every(file => error.message.includes(`datafn/client/${file}\n`)));
});

test('a source over 60 lines is rejected', (t) => {
  const continuation = '  Verify the query call.\n';
  const root = fixture(t, item + continuation.repeat(56));
  assert.throws(() => run({ root }), /datafn\/checklist\.md: at most 60 lines \(found 61\)/);
});

test('a source over 12 items is rejected', (t) => {
  const root = fixture(t, item.repeat(13));
  assert.throws(() => run({ root }), /datafn\/checklist\.md: use 1 to 12 checklist items \(found 13\)/);
});

test('a plus bullet cannot be used as the purpose', (t) => {
  const root = fixture(t, item.repeat(12), '# Fixture checklist\n\n+ An extra item.\n\n');
  assert.throws(() => run({ root }), /datafn\/checklist\.md: start with a title \(# Title\) and a one-line purpose/);
});

test('nested list items are rejected', (t) => {
  const root = fixture(t, item.repeat(12) + '  - An extra item.\n');
  assert.throws(() => run({ root }), /datafn\/checklist\.md: use a flat checklist without nested list items/);
});

test('the CLI checks the tracked package files', () => {
  const result = spawnSync(process.execPath, ['scripts/function-checklists.mjs', '--check'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 5_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
