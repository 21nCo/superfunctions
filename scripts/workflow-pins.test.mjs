import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/** CI, the JavaScript test results reporter (it holds an OIDC token), the two publish workflows, the Depot CI workflows and their action. */
const workflows = [
  '.github/workflows/ci.yml',
  '.github/workflows/javascript-test-results.yml',
  '.github/workflows/publish-python.yml',
  '.github/workflows/publish-tag.yml',
  '.depot/workflows/agent-check.yml',
  '.depot/actions/clifn-openapi/action.yml',
  '.depot/workflows/ci.yml',
  '.depot/workflows/clifn-openapi-macos.yml',
  '.depot/workflows/javascript.yml',
  '.depot/workflows/pull-request-ci.yml',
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

test('the CliFn macOS fallback on Depot CI is wired to the GitHub check it stands in for', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const github = read('.github/workflows/clifn-openapi.yml');
  const depot = read('.depot/workflows/clifn-openapi-macos.yml');
  for (const workflow of [github, depot]) assert.match(workflow, /^ +uses: \.\/\.depot\/actions\/clifn-openapi$/m);
  assert.match(github, /^ {4}name: CliFn OpenAPI \(\$\{\{ matrix\.os \}\}\)$/m);
  assert.match(github, /^ {8}os: \[macos-latest, windows-latest\]$/m);
  assert.match(depot, /^# macos-fallback: workflow=clifn-openapi\.yml job="CliFn OpenAPI \(macos-latest\)"$/m);
  // Depot names its check "<workflow name> / <job name>", and the re-run looks for that name.
  const name = depot.match(/^name: (.+)$/m)[1];
  assert.ok(github.includes(`          check: ${name} / macOS\n`));
  // A run started with a local patch reports another name.
  assert.ok(depot.includes("    name: ${{ github.event_name == 'workflow_dispatch' && 'macOS' || 'macOS (local trial)' }}\n"));
  assert.match(depot, /^on:\n {2}workflow_dispatch:\n\n/m);
  assert.match(depot, /^ {4}timeout-minutes: \d+$/m);
});
