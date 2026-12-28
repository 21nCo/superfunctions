// The exact-command path of .depot/workflows/agent-check.yml must not run anything from the checkout while the job holds
// its credentials. Every step after the shared-script step is listed here with its whole `if:` expression: the manual
// selection steps are gated on steps.exact.outputs.present == 'false' (the filters and select steps that produce the
// outputs the later ones test are gated that way themselves), and only credential-safe steps have no condition.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const text = readFileSync(new URL('../.depot/workflows/agent-check.yml', import.meta.url), 'utf8');
const steps = text.split(/^ {6}- /m).slice(1).map((block) => ({
  name: block.match(/^name: (.*)$/m)?.[1]?.trim(),
  id: block.match(/^ {8}id: (.*)$/m)?.[1]?.trim(),
  run: [...block.matchAll(/^ {10}(?!#)(.*)$/gm), ...block.matchAll(/^ {8}run: (?!\|)(.*)$/gm)].map((line) => line[1].trim()),
  condition: block.match(/^ {8}if: (.*)$/m)?.[1] ?? '',
}));
const PRESENT_FALSE = "steps.exact.outputs.present == 'false'";
const EXPECTED = new Map([
  ['Configure the pnpm store', ''],
  ['Checkout', ''],
  ['Setup Node.js', ''],
  ['Restore pnpm store', ''],
  ['Verify the shared script and read the command', ''],
  ['Commit the uploaded changes', PRESENT_FALSE],
  ['Read the filters file', PRESENT_FALSE],
  ['Plan the affected packages', `${PRESENT_FALSE} && steps.filters.outputs.from_file != 'true'`],
  ['Select packages', PRESENT_FALSE],
  ['Set up pnpm', PRESENT_FALSE],

  ['Install dependencies', PRESENT_FALSE],
  ['Build trusted native bindings', PRESENT_FALSE],
  ['Install Rust WASM target', ''],
  ['Run the exact command as an isolated user', "steps.exact.outputs.present == 'true'"],
  ['Check the filters select checks', "steps.filters.outputs.from_file == 'true'"],
  ['Build', "steps.select.outputs.build == 'true'"],
  ['Typecheck', "steps.select.outputs.typecheck == 'true'"],
  ['Test', "steps.select.outputs.test == 'true'"],
  ['DevFn tests', "${{ !cancelled() && steps.select.outputs.devfn == 'true' }}"],
  ['Report test results to Depot', "${{ !cancelled() && (steps.select.outputs.test == 'true' || steps.select.outputs.devfn == 'true') }}"],
  ['Save pnpm store', `success() && ${PRESENT_FALSE} && steps.pnpm-cache.outputs.cache-hit != 'true'`],
]);

test('every step is named and its condition is the reviewed one', () => {
  for (const step of steps) assert.ok(step.name, 'a step without a name: line');
  assert.deepEqual(steps.map((step) => step.name), [...EXPECTED.keys()]);
  for (const step of steps) assert.equal(step.condition, EXPECTED.get(step.name), step.name);
});

test('the shared script steps are wired', () => {
  const reader = steps.find((step) => step.name === 'Verify the shared script and read the command');
  const runner = steps.find((step) => step.name === 'Run the exact command as an isolated user');
  assert.equal(reader.id, 'exact', 'later steps read steps.exact.outputs');
  assert.ok(reader.run.includes('exec bash "$script" read'));
  assert.ok(runner.run.includes('exec bash "$SHARED_SCRIPT" run'));
});
