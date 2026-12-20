import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/** Main CI, reporting and publishing, the integration jobs with updated pins, and Depot workflows. */
const workflows = [
  '.github/workflows/ci.yml',
  '.github/workflows/javascript-test-results.yml',
  '.github/workflows/publish-python.yml',
  '.github/workflows/publish-tag.yml',
  '.github/workflows/mailfn-release.yml',
  '.github/workflows/reviewfn-release.yml',
  '.github/workflows/searchfn-client-tests.yml',
  '.depot/workflows/agent-check.yml',
  '.depot/workflows/ci.yml',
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
