import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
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

test('a dev push keeps one waiting run per workflow, and a merged pull request stops its runs', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  // next has workflows of its own; the public ones all carry the repository guard.
  const texts = Object.fromEntries(readdirSync(directory).filter((file) => file.endsWith('.yml')).map((file) => [file, readFileSync(new URL(file, directory), 'utf8')]).filter(([, text]) => text.includes("github.repository == '21nCo/superfunctions'")));
  const trigger = (text, event) => text.match(new RegExp(`^on:\\n(?:.*\\n)*?( {2}${event}:.*\\n(?:(?: {3,}.*| *#.*)?\\n)*)(?=(?:.*\\n)*?jobs:$)`, 'm'))?.[1];
  const group = (text) => text.match(/^concurrency:\n {2}group: (.+)$/m)?.[1];
  // These see every dev commit: a release needs CI's push run of its own commit, the docs site deploys what each push
  // changed, and next gets one event per push. The catalogs preview deploys and already keeps one waiting run per branch.
  const everyCommit = ['ci.yml', 'notify-next-sync.yml', 'superfunctions-docs-cloudflare-deploy.yml', 'uifn-catalogs-cloudflare-preview.yml'];
  const pushed = Object.keys(texts).filter((file) => /^ +(?:branches: \[.*\bdev\b.*\]|- ["']?dev["']?)$/m.test(trigger(texts[file], 'push') ?? ''));
  assert.ok(pushed.length > everyCommit.length);
  for (const file of everyCommit) assert.ok(pushed.includes(file), file);
  assert.ok(group(texts['ci.yml']).endsWith(" || format('run-{0}', github.run_id) }}") && !group(texts['ci.yml']).includes('github.ref'), 'every CI push run keeps a group of its own');
  for (const file of pushed.filter((file) => !everyCommit.includes(file))) {
    assert.equal(
      group(texts[file]),
      `${file.slice(0, -4)}-\${{ github.run_attempt == '1' && (github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'push' && github.ref) || format('run-{0}', github.run_id) }}`,
      file,
    );
    assert.match(texts[file], /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m, file);
  }

  const merged = texts['merged-pull-request.yml'];
  assert.equal(trigger(merged, 'pull_request').trim(), 'pull_request:\n    types: [closed]');
  assert.match(merged, /^ {4}if: github\.repository == '21nCo\/superfunctions' && \(github\.event\.pull_request\.merged\)$/m);
  assert.match(merged, /^ {4}concurrency:\n {6}group: \$\{\{ matrix\.group \}\}-pr-\$\{\{ github\.event\.pull_request\.number \}\}\n {6}cancel-in-progress: true\n {4}uses: \.\/\.github\/workflows\/no-op\.yml$/m);
  for (const text of [merged, texts['no-op.yml']]) assert.match(text, /^permissions: \{\}$/m);
  assert.equal(texts['no-op.yml'].match(/runs-on:/g).length, 1);
  assert.match(texts['no-op.yml'], /^ {4}if: github\.repository == '21nCo\/superfunctions' && \(false\)$/m);
  const listed = merged.match(/^ {8}group:\n((?: {10}- .+\n)+)/m)[1].trim().split(/\s*- /).filter(Boolean);
  // The preview deploys, and the edit check and this workflow start no package work.
  const notStopped = ['uifn-catalogs-cloudflare-preview.yml', 'uifn-version-bump-retarget.yml', 'merged-pull-request.yml'];
  const onPullRequest = Object.keys(texts).filter((file) => trigger(texts[file], 'pull_request') && !notStopped.includes(file));
  const prefixes = onPullRequest.map((file) => {
    assert.match(group(texts[file]), /format\('pr-\{0\}', github\.event\.pull_request\.number\)/, file);
    return group(texts[file]).split(/-\$\{\{ github\.(?:event_name|run_attempt)/)[0].replace('${{ github.workflow }}', texts[file].match(/^name: (.+)$/m)[1]);
  });
  assert.deepEqual(listed, prefixes.sort());
});
