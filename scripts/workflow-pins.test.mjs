import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/** CI, the JavaScript test results reporter (it holds an OIDC token), the two publish workflows, the Depot CI workflows and their isolation check. */
const workflows = [
  '.github/workflows/ci.yml',
  '.github/workflows/javascript-test-results.yml',
  '.github/workflows/publish-python.yml',
  '.github/workflows/publish-tag.yml',
  '.github/workflows/depot-agent-check.yml',
  '.depot/workflows/agent-check.yml',
  '.depot/workflows/javascript.yml',
];

for (const workflow of workflows) {
  test(`${workflow} pins every external action to a commit SHA`, () => {
    const text = readFileSync(new URL(`../${workflow}`, import.meta.url), 'utf8');
    const uses = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((match) => match[1]);
    assert.ok(uses.length > 0);
    for (const ref of uses) {
      if (ref.startsWith('./')) continue;
      assert.match(ref, /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+@[0-9a-f]{40}$/, ref);
    }
  });
}
