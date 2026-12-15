// The exact-command path of .depot/workflows/agent-check.yml must not run anything from the checkout while the job holds
// its credentials: every step after the shared-script step either belongs to the manual selection (guarded by
// steps.exact.outputs.present == 'false' or by outputs only that path sets) or is a known credential-safe step.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const text = readFileSync(new URL('../.depot/workflows/agent-check.yml', import.meta.url), 'utf8');
const steps = text.split(/^ {6}- name: /m).slice(1).map((block) => ({
  name: block.split('\n', 1)[0].trim(),
  condition: block.match(/^ {8}if: (.*)$/m)?.[1] ?? '',
  runs: /^ {8}run:/m.test(block) || /^ {8}uses:/m.test(block),
}));
const SAFE_BEFORE_EXACT = ['Checkout', 'Setup Node.js', 'Restore npm downloads', 'Verify the shared script and read the command'];
const SAFE_ANYTIME = ['Install Rust WASM target', 'Report test results to Depot'];

test('the shared script step exists and sets the exact output', () => {
  assert.ok(text.includes('id: exact'));
  assert.ok(text.includes('exec bash "$script" read'));
  assert.ok(text.includes('exec bash "$SHARED_SCRIPT" run'));
});

test('every step that runs checkout code is gated away from the exact command', () => {
  const exactIndex = steps.findIndex((step) => step.name === 'Verify the shared script and read the command');
  assert.ok(exactIndex > 0);
  for (const [index, step] of steps.entries()) {
    if (index <= exactIndex || SAFE_ANYTIME.includes(step.name)) continue;
    if (step.name === 'Run the exact command as an isolated user') {
      assert.match(step.condition, /steps\.exact\.outputs\.present == 'true'/);
      continue;
    }
    assert.match(
      step.condition,
      /steps\.exact\.outputs\.present == 'false'|steps\.(filters|select)\.outputs\./,
      `${step.name}: must not run for an exact command`
    );
  }
  for (const name of SAFE_BEFORE_EXACT) assert.ok(steps.some((step) => step.name === name), name);
});
