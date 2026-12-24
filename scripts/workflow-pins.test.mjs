import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

const workflowText = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');

test('the UIFn version bump installs and checks unless it finds that nothing it reads changed', () => {
  const steps = ['ci.yml', 'uifn-version-bump-retarget.yml'].map((file) => {
    const job = workflowText(file).split(/^ {2}uifn-version-bump:\n/m)[1].split(/^ {2}[a-z][a-z-]*:\n/m)[0];
    return job.replace(/^\s*#.*\n/gm, '').split(/^ {6}- (?=name: )/m).slice(1).map((step) => step.trim());
  });
  assert.deepEqual(steps[1], steps[0], 'both workflows run the same steps');
  const [checkout, merge, scope, ...checks] = steps[0];
  for (const step of [checkout, merge, scope]) assert.doesNotMatch(step, /^ +if:/m);
  assert.match(merge, /echo "UIFN_BASE=\$B" >> "\$GITHUB_ENV"$/);
  assert.match(scope, /^ +id: changes\n +run: node scripts\/verify-uifn-version-bump\.mjs --affected --base "\$UIFN_BASE" >> "\$GITHUB_OUTPUT" \|\| echo "affected=true" >> "\$GITHUB_OUTPUT"$/m);
  assert.equal(checks.length, 5);
  for (const step of checks) assert.match(step, /^name: .+\n +if: steps\.changes\.outputs\.affected != 'false'\n/);
});

test('uifn browser tests run on a dev push for the paths of a pull request, and every night in full', () => {
  const text = workflowText('uifn-browser.yml');
  const paths = [...text.matchAll(/^ {4}paths:\n((?: {6}.*\n)+)/gm)].map((match) => match[1]);
  assert.equal(paths.length, 2);
  assert.equal(paths[1], paths[0]);
  assert.match(text, /^ {2}schedule:\n {4}- cron: "\d+ \d+ \* \* \*"$/m);
});

test('a dev push analyzes Swift when its files changed since the last Swift analysis, and always every other language', (t) => {
  const script = workflowText('codeql.yml').match(/^ {8}id: detect\n[\s\S]*?^ {8}run: \|\n((?: {10}.*\n|\n)+)/m)[1].replace(/^ {10}/gm, '');
  const root = mkdtempSync(path.join(tmpdir(), 'codeql-languages-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: path.join(root, 'repo'), env, encoding: 'utf8' }).trim();
  for (const dir of ['repo', 'bin']) mkdirSync(path.join(root, dir));
  git('init', '--quiet', '--initial-branch=dev');
  git('remote', 'add', 'origin', '.');
  const commit = (file) => {
    mkdirSync(path.dirname(path.join(root, 'repo', file)), { recursive: true });
    writeFileSync(path.join(root, 'repo', file), `${file} ${Math.random()}\n`);
    git('add', '-A');
    git('commit', '--quiet', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  // gh answers with ANALYZED on the page that holds it, and fails when it is unset.
  writeFileSync(path.join(root, 'bin', 'gh'), '#!/bin/bash\n[ -n "${ANALYZED+set}" ] || exit 1\ncase "$2" in *"&page=${FAIL:-none}") exit 1 ;; *"&page=$PAGE") echo "$ANALYZED" ;; *) echo ;; esac\n', { mode: 0o755 });
  const languages = (extra) => {
    const output = path.join(root, 'output');
    writeFileSync(output, '');
    const run = spawnSync('bash', ['-e', '-c', script], { cwd: path.join(root, 'repo'), encoding: 'utf8', env: { ...env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: output, RUNNER_TEMP: root, GITHUB_REPOSITORY: 'example/repo', EVENT_NAME: 'push', REF: 'refs/heads/dev', PAGE: '1', ...extra } });
    assert.equal(run.status, 0, run.stderr);
    const text = readFileSync(output, 'utf8');
    const names = JSON.parse(text.match(/^matrix=(.*)$/m)[1]).include.map((entry) => entry.language);
    assert.equal(text.match(/^changed=(.*)$/m)[1], String(names.includes('swift')));
    return names.join(' ');
  };
  const others = 'actions javascript-typescript python rust';
  const all = `${others} swift`;
  const start = commit('README.md');
  const swift = commit('uifn/swift/Sources/A.swift');
  const later = commit('datafn/core/src/index.ts');
  assert.equal(languages({ ANALYZED: swift }), others, 'no Swift change since the analysis');
  assert.equal(languages({ ANALYZED: swift, PAGE: '4' }), others, 'the analysis is on a later page');
  assert.equal(languages({ ANALYZED: start }), all, 'the run of an earlier Swift push was replaced');
  assert.equal(languages({}), all, 'the analyses cannot be read');
  assert.equal(languages({ ANALYZED: swift, PAGE: '2', FAIL: '1' }), all, 'a page before the analysis cannot be read');
  assert.equal(languages({ ANALYZED: '' }), all, 'no analysis exists');
  assert.equal(languages({ ANALYZED: '0'.repeat(39) + '1' }), all, 'the analyzed commit cannot be fetched');
  for (const extra of [{ REF: 'refs/heads/main' }, { EVENT_NAME: 'schedule' }, { EVENT_NAME: 'workflow_dispatch' }]) assert.equal(languages({ ANALYZED: later, ...extra }), all, JSON.stringify(extra));
  assert.equal(languages({ EVENT_NAME: 'pull_request', REF: 'refs/pull/1/merge' }), 'javascript-typescript', 'a pull request narrows every language');
  commit('.github/workflows/codeql.yml');
  assert.equal(languages({ ANALYZED: later }), all, 'this workflow changed');
  assert.equal(languages({ EVENT_NAME: 'pull_request', REF: 'refs/pull/1/merge' }), 'actions javascript-typescript python', 'on a pull request that starts no Swift analysis');
});
