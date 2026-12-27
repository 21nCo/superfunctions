// decideScope reduces a push to dev only when the required checks passed on exactly its files. Git is a real fixture
// repository; GitHub's answers are stubbed in the REST API's shape.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ACTIONS_APP_ID, CHECKS_APP_ID, REQUIRED_CHECKS, changedVersions, decideScope } from './dev-ci-scope.mjs';

const REPO_ROOT = path.join(import.meta.dirname, '..');
const check = (name, over = {}) => ({ name, status: 'completed', conclusion: 'success', app: { id: CHECKS_APP_ID }, ...over });
const green = REQUIRED_CHECKS.map(name => check(name));

/** dev with one squash merge on top; `edit` changes the merged files. Returns a runner over stubbed API answers, in a clone
 * whose history a depth-1 fetch of dev cut at that merge, as ci.yml's Plan leaves it. */
function merged(t, edit = put => put('fn/src/index.ts', 'changed\n')) {
  const root = mkdtempSync(path.join(tmpdir(), 'dev-ci-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
  const git = (...args) => execFileSync('git', [...identity, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
    return path.join(root, file);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '--quiet', '--initial-branch=dev');
  put('fn/package.json', '{"name":"@example/fn","version":"0.1.0"}\n');
  put('fn/python/pyproject.toml', '[project]\nname = "example-fn"\nversion = "0.1.0"\n');
  put('fn/src/index.ts', 'original\n');
  const before = commit('dev');
  edit(put);
  const sha = commit('Merged (#7)');
  writeFileSync(path.join(root, '.git/shallow'), `${sha}\n`);
  assert.throws(() => git('rev-parse', '--verify', '--quiet', `${sha}^1`));
  const head = 'b'.repeat(40);
  const decide = ({ own = [], onHead = green, tree = git('rev-parse', `${sha}^{tree}`).trim(), pulls = [{ number: 7, merge_commit_sha: sha, merged_at: '2026-12-24T00:00:00Z', base: { ref: 'dev' }, head: { sha: head } }], ...input } = {}) => {
    const answers = {
      [`commits/${sha}/check-runs`]: { total_count: own.length, check_runs: own },
      [`commits/${head}/check-runs`]: { total_count: onHead.length, check_runs: onHead },
      [`commits/${sha}/pulls`]: pulls,
      [`git/commits/${head}`]: { tree: { sha: tree } },
    };
    return decideScope({ event: 'push', ref: 'refs/heads/dev', attempt: '1', before, sha, git, api: async url => answers[url.split('?')[0]], ...input });
  };
  return { before, sha, git, decide };
}

test('a merge whose files passed the required checks is reduced', async t => {
  const { decide } = merged(t);
  assert.deepEqual(await decide(), { reduced: true, why: 'the required checks passed on the same files in pull request #7' });
  // A merge queue reports them on the commit it lands, whose files the pull request's head need not have.
  assert.equal((await decide({ own: green, pulls: [] })).reduced, true);
});

test('anything that does not prove it runs every job', async t => {
  const { decide } = merged(t);
  const [plan, javascript, python] = green;
  for (const [input, why] of [
    [{ event: 'schedule' }, /only a push to dev/],
    [{ event: 'workflow_dispatch' }, /only a push to dev/],
    [{ ref: 'refs/heads/next' }, /only a push to dev/],
    [{ attempt: '2' }, /a re-run always runs every job/],
    [{ attempt: undefined }, /a re-run always runs every job/],
    [{ before: '0'.repeat(40) }, /names no previous commit/],
    [{ pulls: [] }, /no pull request merged as this commit/],
    [{ tree: 'c'.repeat(40) }, /files differ from the head of pull request #7/],
    [{ onHead: [] }, /Plan did not report on pull request #7/],
    [{ onHead: [plan, javascript] }, /Python did not report/],
    [{ onHead: [plan, check(javascript.name, { conclusion: 'failure' }), python] }, /JavaScript is failure/],
    [{ onHead: [plan, check(javascript.name, { conclusion: 'skipped' }), python] }, /JavaScript is skipped/],
    [{ onHead: [plan, check(javascript.name, { status: 'in_progress', conclusion: null }), python] }, /JavaScript is in_progress/],
    [{ onHead: [plan, check(javascript.name, { app: { id: 15368 } }), python] }, /JavaScript did not report/],
  ]) {
    const result = await decide(input);
    assert.equal(result.reduced, false, String(why));
    assert.match(result.why, why);
  }
  // An API error is never a reason to skip: the command turns it into a full run.
  await assert.rejects(decide({ api: async () => { throw new Error('GitHub answered 502'); } }), /502/);
});

test('the required checks count from GitHub Actions too, without this push\'s own run', async t => {
  const { decide } = merged(t);
  const url = run => `https://github.com/21nCo/superfunctions/actions/runs/${run}/job/1`;
  const actions = REQUIRED_CHECKS.map(name => check(name.replace('Pull request CI / ', ''), { app: { id: ACTIONS_APP_ID }, details_url: url(41) }));
  const [plan, javascript, python] = actions;
  const running = { ...plan, status: 'in_progress', conclusion: null, details_url: url(42) };
  for (const own of [actions, [...actions, running]]) assert.equal((await decide({ own, runId: '42', onHead: [], pulls: [] })).reduced, true);
  assert.equal((await decide({ onHead: actions, runId: '42' })).reduced, false, 'a pull request into next reports the same names');
  for (const own of [
    [running],
    [javascript, python, running],
    [...actions, { ...running, details_url: url(43) }],
    [plan, { ...javascript, conclusion: 'skipped' }, python],
    [plan, { ...javascript, app: { id: CHECKS_APP_ID } }, python],
    // One provider has to have run all of them.
    [plan, javascript, green[2]],
    actions.map(run => ({ ...run, app: { id: 1 } })),
  ]) assert.equal((await decide({ own, runId: '42', onHead: [], pulls: [] })).reduced, false);
  assert.equal((await decide({ own: [...actions, running], pulls: [] })).reduced, false, 'an unknown run is no proof');
});

test('a push of more than the merged pull request runs every job', async t => {
  const { decide, sha, git } = merged(t);
  const root = git('commit-tree', `${sha}^{tree}`, '-m', 'elsewhere').trim();
  assert.match((await decide({ before: root })).why, /the push holds more than pull request #7/);
});

test('a commit that changes a package version runs every job', async t => {
  for (const [edit, expected] of [
    [put => put('fn/package.json', '{"name":"@example/fn","version":"0.2.0"}\n'), ['fn/package.json']],
    [put => put('fn/python/pyproject.toml', '[project]\nname = "example-fn"\nversion = "0.2.0"\n'), ['fn/python/pyproject.toml']],
    // Whatever the edit is: a version can be written in more ways than a pattern would find.
    [put => put('fn/python/pyproject.toml', '[project]\nname = "example-fn"\n  version = "0.1.0"\n'), ['fn/python/pyproject.toml']],
    [put => put('new/package.json', '{"name":"@example/new","version":"0.0.1"}\n'), ['new/package.json']],
    [put => put('new/package.json', '{"name":"new-private","private":true}\n'), []],
    [put => rmSync(put('fn/python/pyproject.toml', '')), []],
    [put => put('fn/package.json', '{"name":"@example/fn","version":"0.1.0","license":"MIT"}\n'), []],
  ]) {
    const { before, sha, git, decide } = merged(t, edit);
    assert.deepEqual(changedVersions({ before, sha, git }), expected);
    assert.equal((await decide()).reduced, expected.length === 0, expected[0]);
  }
  // A manifest that cannot be read is never taken for an unchanged one.
  const { decide, git } = merged(t, put => put('fn/package.json', '{"name":"@example/fn","version":"0.2.0"}\n'));
  await assert.rejects(decide({ git: (...args) => { if (args[0] === 'show') throw new Error('unreadable'); return git(...args); } }), /unreadable/);
});

test('ci.yml skips the package jobs only on the decision, and the checks are the ones the Depot workflow reports', () => {
  const source = readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(source, /if: vars\.CI_DEV_SKIP_TESTED == 'true' && github\.event_name == 'push' && github\.ref == 'refs\/heads\/dev'\n/);
  for (const output of ['run_js', 'run_python']) {
    assert.ok(source.includes(`      ${output}: \${{ steps.scope.outputs.reduced != 'true' && steps.plan.outputs.${output} }}\n`), output);
  }
  assert.equal([...source.matchAll(/steps\.scope\.outputs/g)].length, 3);
  const required = readFileSync(path.join(REPO_ROOT, '.depot/workflows/pull-request-ci.yml'), 'utf8');
  const workflow = /^name: (.+)$/m.exec(required)[1];
  assert.deepEqual([...required.matchAll(/ && '([^']+)' \|\| '\1 \(not run\)' \}\}$/gm)].map(match => `${workflow} / ${match[1]}`), REQUIRED_CHECKS);
});
