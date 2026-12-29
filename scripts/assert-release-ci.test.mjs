import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FULL_RUN_JOB, ReleaseCiError, assertReleaseCi, evaluateCiRuns } from './assert-release-ci.mjs';
import { DEFAULT_RELEASE_CI } from './owners.mjs';

const PUBLIC_REPO = '21nCo/superfunctions';
const NEXT_REPO = '21nCo/super-functions.next';
const RELEASE_SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const TOKEN = 'test-github-token';
const script = path.join(import.meta.dirname, 'assert-release-ci.mjs');

// Trimmed recordings of GET /repos/{repo}/actions/workflows/{file}/runs?head_sha=... (workflow runs) and
// GET /repos/{repo}/commits/{sha}/check-runs (Depot check runs on next), keeping the fields the gate reads plus enough
// context to show the real shape. `ref` adds the "@<ref>" suffix GitHub may report on a workflow run's path.
const workflowRun = ({ id = 1, name = 'CI', file = 'ci.yml', ref = '', event = 'push', sha = RELEASE_SHA, status = 'completed', conclusion = 'success' } = {}) => ({
  id,
  name,
  path: `.github/workflows/${file}${ref}`,
  head_branch: 'dev',
  head_sha: sha,
  event,
  status,
  conclusion,
  run_attempt: 1,
  html_url: `https://github.com/${PUBLIC_REPO}/actions/runs/${id}`,
});
/** GET /repos/{repo}/actions/runs/{id}/attempts/{attempt}/jobs, trimmed: a push run whose package jobs ended as given. */
const jobsOf = conclusion => {
  const jobs = [{ name: 'Plan', conclusion: 'success' }, { name: 'JavaScript packages', conclusion }, { name: 'JavaScript', conclusion: 'success' }];
  return { total_count: jobs.length, jobs };
};
const JOBS_PATH = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/\d+\/attempts\/\d+\/jobs$/;
const workflowRuns = (...runs) => ({ total_count: runs.length, workflow_runs: runs });
/** A checkout whose manifests carry the given `ci` sections. */
function checkout(t, { publicCi, nextCi } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'release-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pub = { version: 1, paths: { datafn: 'public' }, rootFiles: { public: [] }, releases: { 'datafn-core': 'public' } };
  // nextCi: undefined writes no next manifest, null a next manifest without a ci section.
  if (publicCi) pub.ci = publicCi;
  writeFileSync(path.join(root, 'superfunctions.owners.json'), JSON.stringify(pub));
  if (nextCi !== undefined) {
    const next = { version: 1, releases: { 'docsfn-core': 'next' } };
    if (nextCi) next.ci = nextCi;
    writeFileSync(path.join(root, 'superfunctions.owners.next.json'), JSON.stringify(next));
  }
  return root;
}

/** A fetch that serves recorded bodies by URL path and records each request; a body may carry a `link` header. */
function recordedFetch(routes) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    requests.push({ url: parsed, headers: init.headers });
    const route = routes[parsed.pathname] ?? (JOBS_PATH.test(parsed.pathname) ? jobsOf('success') : undefined);
    if (route === undefined) return new Response('{"message":"Not Found"}', { status: 404 });
    const { link, ...body } = typeof route === 'function' ? route(parsed) : route;
    return Response.json(body, link ? { headers: { link } } : undefined);
  };
  return { fetchImpl, requests };
}

const refuses = async (promise, code, ...fragments) =>
  assert.rejects(promise, error => {
    assert.ok(error instanceof ReleaseCiError, `expected ReleaseCiError, got ${error}`);
    assert.equal(error.code, code, error.message);
    for (const fragment of fragments) assert.ok(error.message.includes(fragment), `${JSON.stringify(error.message)} lacks ${JSON.stringify(fragment)}`);
    return true;
  });

const RUNS_PATH = `/repos/${PUBLIC_REPO}/actions/workflows/ci.yml/runs`;

test('public: a successful push run of ci.yml on the release commit passes, read with the token for that SHA', async t => {
  const root = checkout(t);
  const { fetchImpl, requests } = recordedFetch({
    [RUNS_PATH]: workflowRuns(workflowRun({ id: 7, event: 'pull_request', conclusion: 'failure' }), workflowRun({ id: 8 }), workflowRun({ id: 9, sha: OTHER_SHA, conclusion: 'failure' })),
  });
  const result = await assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl });
  assert.deepEqual(result.ci, DEFAULT_RELEASE_CI);
  assert.match(result.message, /workflow \.github\/workflows\/ci\.yml \(push run\) succeeded on a{40} \(https:\/\/github.com\/21nCo\/superfunctions\/actions\/runs\/8\)/);
  // Only the run that counts has its jobs read.
  assert.deepEqual(requests.map(request => request.url.pathname), [RUNS_PATH, `/repos/${PUBLIC_REPO}/actions/runs/8/attempts/1/jobs`]);
  assert.equal(requests[0].url.searchParams.get('head_sha'), RELEASE_SHA);
  for (const request of requests) assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
});

test('public: a push run that skipped the package jobs does not count until all its jobs are re-run', async t => {
  const root = checkout(t);
  const jobsPath = `/repos/${PUBLIC_REPO}/actions/runs/1/attempts/1/jobs`;
  const gate = (jobs, run) => assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: recordedFetch({ [RUNS_PATH]: workflowRuns({ ...workflowRun(), ...run }), [jobsPath]: jobs }).fetchImpl });
  await refuses(gate(jobsOf('skipped')), 'missing', 'actions/runs/1 ran without the package jobs: re-run all its jobs');
  assert.match((await gate(jobsOf('success'))).message, /succeeded on a{40}/);
  // Runs from before the job had its own name have only the result job. In a later run its absence proves nothing.
  const unnamed = { total_count: 1, jobs: [{ name: 'JavaScript', conclusion: 'success' }] };
  assert.match((await gate(unnamed, { created_at: '2026-12-22T10:00:00Z' })).message, /succeeded on a{40}/);
  for (const created_at of ['2026-12-24T10:00:00Z', undefined]) await refuses(gate(unnamed, { created_at }), 'missing', 'ran without the package jobs');
  for (const unreadable of [{ total_count: 0, jobs: [] }, { total_count: 101, jobs: jobsOf('success').jobs }, {}]) await refuses(gate(unreadable), 'api-error', 'no complete jobs list');
  // The name comes from the parts Plan writes. A push of the whole tree gets exactly one, with this name.
  const workflow = readFileSync(path.join(import.meta.dirname, '../.github/workflows/ci.yml'), 'utf8');
  assert.match(workflow, /^ {2}javascript:\n {4}name: \$\{\{ matrix\.part\.name \}\}\n(?: {4}.*\n)*? {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}part: \$\{\{ fromJson\(needs\.plan\.outputs\.js_parts\) \}\}$/m);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8', env });
  assert.equal(revision.status, 0, revision.stderr);
  const head = revision.stdout.trim();
  writeFileSync(path.join(root, 'event.json'), JSON.stringify({ before: head }));
  const planned = spawnSync(process.execPath, ['scripts/ci-plan.mjs'], {
    cwd: path.join(import.meta.dirname, '..'),
    encoding: 'utf8',
    env: { ...env, CI_PLAN_MODE: 'full', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: path.join(root, 'event.json'), GITHUB_OUTPUT: path.join(root, 'outputs'), GITHUB_STEP_SUMMARY: '' },
  });
  assert.equal(planned.status, 0, planned.stderr);
  const parts = JSON.parse(/^js_parts<<__CI_EOF__\n(.*)\n__CI_EOF__$/m.exec(readFileSync(path.join(root, 'outputs'), 'utf8'))[1]);
  assert.deepEqual(parts.map(part => part.name), [FULL_RUN_JOB]);
  // GitHub can show a skipped matrix job under its unevaluated name: such a push did not run the package jobs either.
  const unevaluated = { total_count: 2, jobs: [{ name: '${{ matrix.part.name }}', conclusion: 'skipped' }, { name: 'JavaScript', conclusion: 'success' }] };
  await refuses(gate(unevaluated, { created_at: '2026-12-30T10:00:00Z' }), 'missing', 'ran without the package jobs');
});

test('public: a failed, in-progress, missing or other-commit CI run is refused', async t => {
  const root = checkout(t);
  const cases = [
    ['failed', workflowRuns(workflowRun({ conclusion: 'failure' })), 'concluded failure (https://github.com/21nCo/superfunctions/actions/runs/1), not success'],
    ['failed', workflowRuns(workflowRun({ conclusion: 'cancelled' }), workflowRun({ id: 2, conclusion: 'skipped' })), 'concluded cancelled (https://github.com/21nCo/superfunctions/actions/runs/1), skipped'],
    ['in-progress', workflowRuns(workflowRun({ status: 'in_progress', conclusion: null })), 'has not completed (in_progress)'],
    ['in-progress', workflowRuns(workflowRun({ conclusion: 'failure' }), workflowRun({ id: 2, status: 'queued', conclusion: null })), 'queued'],
    ['missing', workflowRuns(), 'no GitHub Actions workflow .github/workflows/ci.yml'],
    // A pull_request run tests the merge of the tagged commit into its base, not the tagged commit itself.
    ['missing', workflowRuns(workflowRun({ event: 'pull_request' })), '1 pull_request run(s) on it are not push runs'],
    // A dispatch run of a commit already on dev plans an empty diff, so it proves nothing about the packages.
    ['missing', workflowRuns(workflowRun({ event: 'workflow_dispatch' })), '1 workflow_dispatch run(s) on it are not push runs'],
    ['failed', workflowRuns(workflowRun({ conclusion: 'failure' }), workflowRun({ id: 2, event: 'pull_request' }), workflowRun({ id: 3, event: 'workflow_dispatch' })), 'concluded failure'],
    // A failed push run on the commit is not outvoted by a successful one.
    ['failed', workflowRuns(workflowRun({ id: 1 }), workflowRun({ id: 2, conclusion: 'failure' })), 'concluded failure (https://github.com/21nCo/superfunctions/actions/runs/2)'],
    ['in-progress', workflowRuns(workflowRun({ id: 1 }), workflowRun({ id: 2, status: 'in_progress', conclusion: null })), 'has not completed'],
    // Any workflow can set its run name to "CI" (pullfrog.yml takes it as an input); only ci.yml's runs count.
    ['missing', workflowRuns(workflowRun({ name: 'CI', file: 'pullfrog.yml' })), 'no GitHub Actions workflow'],
    ['missing', workflowRuns(workflowRun({ name: 'CI', file: 'pullfrog.yml', ref: '@main' })), 'no GitHub Actions workflow'],
    ['missing', workflowRuns(workflowRun({ file: 'ci.yml.bak', ref: '@main' })), 'no GitHub Actions workflow'],
    // An "@<ref>" suffix on the path changes neither which runs count nor what the diagnostics say.
    ['failed', workflowRuns(workflowRun({ ref: '@main' }), workflowRun({ id: 2, ref: '@refs/heads/dev', conclusion: 'failure' })), 'concluded failure (https://github.com/21nCo/superfunctions/actions/runs/2)'],
    ['missing', workflowRuns(workflowRun({ ref: '@main', event: 'workflow_dispatch' })), '1 workflow_dispatch run(s) on it are not push runs'],
    ['missing', workflowRuns(workflowRun({ ref: '@main', sha: OTHER_SHA })), '1 matching run(s) belong to other commits'],
    ['missing', workflowRuns(workflowRun({ sha: OTHER_SHA })), '1 matching run(s) belong to other commits'],
  ];
  for (const [code, body, fragment] of cases) {
    const { fetchImpl } = recordedFetch({ [RUNS_PATH]: body });
    await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl }), code, fragment);
  }
});

test('public: a successful push run whose path GitHub reports with an @<ref> suffix passes', async t => {
  const root = checkout(t);
  for (const ref of ['@main', '@refs/heads/dev']) {
    const { fetchImpl } = recordedFetch({ [RUNS_PATH]: workflowRuns(workflowRun({ ref })) });
    const result = await assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl });
    assert.match(result.message, /workflow \.github\/workflows\/ci\.yml \(push run\) succeeded on a{40}/);
  }
});

test('next refuses every CI-gated tag as unproven, even with a green Depot check run its manifest names (owner decision 2026-11-21)', async t => {
  // A green Depot check run of the configured name and app on the exact commit, plus green synced GitHub Actions runs:
  // neither shows that a full push run tested the tagged commit, so neither is read.
  const greenDepot = { total_count: 1, check_runs: [{ id: 1, name: 'Depot CI', head_sha: RELEASE_SHA, status: 'completed', conclusion: 'success', app: { slug: 'depot' } }] };
  const { fetchImpl, requests } = recordedFetch({
    [`/repos/${NEXT_REPO}/commits/${RELEASE_SHA}/check-runs`]: greenDepot,
    [`/repos/${NEXT_REPO}/actions/workflows/ci.yml/runs`]: workflowRuns(workflowRun()),
  });
  const roots = [
    checkout(t, { nextCi: { checkRun: 'Depot CI', app: 'depot' } }),
    checkout(t, { nextCi: { checkRun: 'Depot CI', app: 'depot-checks' } }),
    checkout(t, { nextCi: { workflow: 'ci.yml' } }),
    checkout(t, { publicCi: { workflow: 'ci.yml' }, nextCi: null }),
    checkout(t),
  ];
  for (const root of roots) {
    for (const token of [TOKEN, '']) {
      await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: NEXT_REPO, token, root, fetchImpl }), 'unproven', '21nCo/super-functions.next: its CI is unproven', 'SFNS-160');
    }
  }
  assert.equal(requests.length, 0);
  // The public gate is unchanged by the same manifests.
  const pub = recordedFetch({ [RUNS_PATH]: workflowRuns(workflowRun()) });
  await assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root: roots[0], fetchImpl: pub.fetchImpl });
});

test('public refuses a check-run ci section: its releases need a GitHub Actions workflow', async t => {
  const root = checkout(t, { publicCi: { checkRun: 'CI', app: 'some-other-app' } });
  const { fetchImpl, requests } = recordedFetch({});
  await refuses(
    assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl }),
    'missing-config',
    'public releases require a GitHub Actions workflow',
  );
  assert.equal(requests.length, 0);
});

test('public uses its own manifest ci section when present', async t => {
  const root = checkout(t, { publicCi: { workflow: 'release-ci.yml' }, nextCi: { checkRun: 'Depot CI', app: 'depot' } });
  const { fetchImpl, requests } = recordedFetch({ [`/repos/${PUBLIC_REPO}/actions/workflows/release-ci.yml/runs`]: workflowRuns(workflowRun({ file: 'release-ci.yml' })) });
  const result = await assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl });
  assert.deepEqual(result.ci, { kind: 'workflow', name: 'release-ci.yml', app: null });
  assert.equal(requests.length, 1);
});

test('every page of runs is read before deciding', async t => {
  const root = checkout(t);
  const filler = Array.from({ length: 100 }, (_, index) => workflowRun({ id: index + 10, event: 'pull_request' }));
  const { fetchImpl, requests } = recordedFetch({
    [RUNS_PATH]: url => (url.searchParams.get('page') === '1' ? { total_count: 101, workflow_runs: filler } : { total_count: 101, workflow_runs: [workflowRun({ id: 9 })] }),
  });
  await assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl });
  assert.deepEqual(requests.filter(request => request.url.pathname === RUNS_PATH).map(request => request.url.searchParams.get('page')), ['1', '2']);
});

test('a short page is not the last page while total_count or the Link header says more remain', async t => {
  const root = checkout(t);
  const nextLink = page => `<https://api.github.com${RUNS_PATH}?page=${page}>; rel="next"`;
  const byTotal = recordedFetch({
    [RUNS_PATH]: url => (url.searchParams.get('page') === '1' ? { total_count: 2, workflow_runs: [workflowRun({ id: 1 })] } : { total_count: 2, workflow_runs: [workflowRun({ id: 2, conclusion: 'failure' })] }),
  });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: byTotal.fetchImpl }), 'failed');
  assert.equal(byTotal.requests.length, 2);
  const byLink = recordedFetch({
    [RUNS_PATH]: url => (url.searchParams.get('page') === '1' ? { link: nextLink(2), workflow_runs: [workflowRun()] } : { workflow_runs: [workflowRun({ id: 2, conclusion: 'failure' })] }),
  });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: byLink.fetchImpl }), 'failed');
  assert.equal(byLink.requests.length, 2);
  // A response that promises more but delivers an empty page refuses.
  const truncated = recordedFetch({ [RUNS_PATH]: url => (url.searchParams.get('page') === '1' ? { total_count: 3, workflow_runs: [workflowRun()] } : { total_count: 3, workflow_runs: [] }) });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: truncated.fetchImpl }), 'api-error', 'end early (1 of 3)');
  // A later page that drops total_count and the Link header does not cancel the results page 1 advertised.
  const dropped = recordedFetch({ [RUNS_PATH]: url => (url.searchParams.get('page') === '1' ? { total_count: 2, workflow_runs: [workflowRun()] } : { workflow_runs: [] }) });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: dropped.fetchImpl }), 'api-error', 'end early (1 of 2)');
  // An empty answer to a page the Link header promised is truncation, even without counts.
  const linkOnly = recordedFetch({
    [RUNS_PATH]: url => (url.searchParams.get('page') === '1' ? { link: nextLink(2), workflow_runs: [workflowRun()] } : { workflow_runs: [] }),
  });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: linkOnly.fetchImpl }), 'api-error', 'end early (1 of more)');
  // A run added mid-read shifts offset paging: page 2 repeats a page-1 result, and an unseen run may be skipped.
  const shifted = recordedFetch({
    [RUNS_PATH]: url =>
      url.searchParams.get('page') === '1'
        ? { total_count: 101, workflow_runs: Array.from({ length: 100 }, (_, index) => workflowRun({ id: index + 1 })) }
        : { total_count: 102, workflow_runs: [workflowRun({ id: 100 }), workflowRun({ id: 101 })] },
  });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: shifted.fetchImpl }), 'api-error', 'repeat result 100');
});

test('more results than the gate can page through refuse instead of deciding on part of them', async t => {
  const root = checkout(t);
  const { fetchImpl, requests } = recordedFetch({
    [RUNS_PATH]: url => {
      const offset = (Number(url.searchParams.get('page')) - 1) * 100;
      return { total_count: 1001, workflow_runs: Array.from({ length: 100 }, (_, index) => workflowRun({ id: offset + index + 10 })) };
    },
  });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl }), 'api-error', 'more than 1000 results');
  assert.equal(requests.length, 10);
});

test('bad input, a missing token, an API error or an unknown repository refuses', async t => {
  const root = checkout(t);
  const { fetchImpl } = recordedFetch({});
  await refuses(assertReleaseCi({ sha: 'HEAD', repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl }), 'invalid-commit');
  await refuses(assertReleaseCi({ sha: RELEASE_SHA.toUpperCase(), repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl }), 'invalid-commit');
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: '', root, fetchImpl }), 'missing-token');
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl }), 'api-error', 'GitHub returned 404');
  const broken = recordedFetch({ [RUNS_PATH]: { message: 'unexpected' } }).fetchImpl;
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: broken }), 'api-error', 'no workflow_runs list');
  const offline = async () => {
    throw new Error('getaddrinfo ENOTFOUND api.github.com');
  };
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl: offline }), 'api-error', 'ENOTFOUND');
  await assert.rejects(assertReleaseCi({ sha: RELEASE_SHA, repository: 'someone/fork', token: TOKEN, root, fetchImpl }), /only public/);
});

test('a failure on the release commit is not outvoted; runs on other commits never count', () => {
  const runs = [
    { path: '.github/workflows/ci.yml', event: 'push', headSha: OTHER_SHA, status: 'completed', conclusion: 'success' },
    { path: '.github/workflows/ci.yml', event: 'push', headSha: RELEASE_SHA, status: 'completed', conclusion: 'failure' },
    { path: '.github/workflows/ci.yml', event: 'push', headSha: RELEASE_SHA, status: 'completed', conclusion: 'success' },
  ];
  assert.throws(() => evaluateCiRuns({ sha: RELEASE_SHA, ci: DEFAULT_RELEASE_CI, runs }), error => error.code === 'failed');
  assert.match(evaluateCiRuns({ sha: RELEASE_SHA, ci: DEFAULT_RELEASE_CI, runs: [runs[0], runs[2]] }).message, /succeeded/);
  assert.throws(() => evaluateCiRuns({ sha: RELEASE_SHA, ci: DEFAULT_RELEASE_CI, runs: [runs[0]] }), error => error.code === 'missing');
});

test('the command reads GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_API_URL and --root and exits non-zero on refusal', async t => {
  // --root selects the manifests: this one names a workflow file, which the request path shows was used.
  const root = checkout(t, { publicCi: { workflow: 'ci.yml' } });
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    const sha = new URL(request.url, 'http://localhost').searchParams.get('head_sha');
    response.setHeader('content-type', 'application/json');
    if (JOBS_PATH.test(new URL(request.url, 'http://localhost').pathname)) return response.end(JSON.stringify(jobsOf('success')));
    response.end(JSON.stringify(workflowRuns(workflowRun({ conclusion: sha === RELEASE_SHA ? 'success' : 'failure', sha }))));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  const run = sha =>
    new Promise(resolve => {
      const child = spawn(process.execPath, [script, sha, '--root', root], {
        env: { ...process.env, GITHUB_REPOSITORY: PUBLIC_REPO, GITHUB_TOKEN: TOKEN, GH_TOKEN: '', GITHUB_API_URL: apiBase },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
  const passed = await run(RELEASE_SHA);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /succeeded on a{40}/);
  const refused = await run(OTHER_SHA);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /concluded failure \(https:\/\/github.com\/21nCo\/superfunctions\/actions\/runs\/1\), not success/);
  assert.equal(seen[0].authorization, `Bearer ${TOKEN}`);
  assert.ok(seen[0].url.startsWith(`/repos/${PUBLIC_REPO}/actions/workflows/ci.yml/runs?`));
});

test('the command still runs the gate when reached through a symlink', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-ci-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, 'assert-release-ci.mjs');
  symlinkSync(script, link);
  const result = spawnSync(process.execPath, [link, 'HEAD'], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: PUBLIC_REPO } });
  assert.equal(result.status, 1, 'a skipped gate would exit 0');
  assert.match(result.stderr, /full 40-character SHA/);
});

// ---- Depot CI evidence (ci.depot, Orca item 1099) ----

const DEPOT_ORG = 'g1lj9jmwqj';
const DEPOT_TOKEN = 'test-depot-token';
const DEPOT_API = 'https://depot.test';
const NOW = new Date('2026-12-20T00:00:00Z');
const DEPOT = {
  org: DEPOT_ORG,
  workflow: 'ci.yml',
  refs: ['refs/tags/*-v*.*.*', 'refs/tags/python-*-v*'],
  jobs: ['plan', 'javascript', 'python'],
  until: '2027-01-01T00:00:00Z',
};
const LIST_RUNS_PATH = '/depot.ci.v1.CIService/ListRuns';
const RUN_STATUS_PATH = '/depot.ci.v1.CIService/GetRunStatus';
const DEPOT_RUN_STATES = ['queued', 'running', 'finished', 'failed', 'cancelled'];
const GET_PATH = '/depot.ci.v1.CIService/GetWorkflow';
const COMPARE_PATH = `/repos/${PUBLIC_REPO}/compare/${RELEASE_SHA}...dev`;

// Trimmed Depot CI answers (Connect JSON, as `depot ci workflow list/show --output json` shows them), keeping the
// fields the gate reads.
const depotJobs = (status = 'finished') => [
  { jobKey: 'ci.yml:plan', status: 'finished' },
  { jobKey: 'ci.yml:javascript', status },
  { jobKey: 'ci.yml:python:matrix-00', status: 'finished' },
  { jobKey: 'ci.yml:python:matrix-01', status: 'finished' },
];
const depotWorkflow = ({ id = 'wf1', org = DEPOT_ORG, ref = 'refs/tags/authfn-v0.13.0', sha = RELEASE_SHA, headSha = sha, trigger = 'push', path: workflowPath = 'ci.yml', status = 'finished', execution = status, jobs = depotJobs() } = {}) => ({
  orgId: org,
  runId: `run-${id}`,
  repo: PUBLIC_REPO,
  ref,
  sha,
  headSha,
  trigger,
  workflowId: id,
  workflowName: 'CI',
  workflowPath,
  workflowStatus: status,
  executions: [{ executionId: `x-${id}`, execution: 1, status: execution }],
  jobs,
});
/** A ListRuns row for a workflow's parent run. */
const runRow = workflow => ({ runId: workflow.runId, repo: workflow.repo, trigger: workflow.trigger, sha: workflow.sha, headSha: workflow.headSha, ref: workflow.ref, status: workflow.workflowStatus });
/** ListRuns of the workflows' runs, one row per run. */
const runsOf = workflows => ({ runs: [...new Map(workflows.map(workflow => [workflow.runId, runRow(workflow)])).values()] });
/** GetRunStatus of a run: its workflows (id and path) among the given ones. */
const statusOf = (workflows, runId) => ({
  orgId: DEPOT_ORG,
  runId,
  status: 'finished',
  workflows: workflows.filter(workflow => workflow.runId === runId).map(workflow => ({ workflowId: workflow.workflowId, workflowPath: '.depot/workflows/ci.yml', status: workflow.workflowStatus })),
});

/**
 * A fetch serving GitHub (GET, by path) and Depot (POST, by method) answers, recording requests. ListRuns and
 * GetRunStatus describe `listedFrom` (default: `workflows`); GetWorkflow answers from `workflows` by id. `runsBody`
 * (an answer, or a function of the request body) and `statusBody` (a function of the run id) replace those answers.
 */
function depotFetch({ runs = workflowRuns(), workflows = [], listedFrom = workflows, compare = { status: 'ahead', merge_base_commit: { sha: RELEASE_SHA } }, runsBody, statusBody } = {}) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url: parsed, method: init.method ?? 'GET', headers: init.headers, body });
    if (parsed.pathname === RUNS_PATH) return Response.json(runs);
    if (JOBS_PATH.test(parsed.pathname)) return Response.json(jobsOf('success'));
    if (parsed.pathname === COMPARE_PATH) return Response.json(compare);
    if (parsed.origin === DEPOT_API && parsed.pathname === LIST_RUNS_PATH) {
      if (runsBody === undefined) return Response.json(runsOf(listedFrom));
      return Response.json(typeof runsBody === 'function' ? runsBody(body) : runsBody);
    }
    if (parsed.origin === DEPOT_API && parsed.pathname === RUN_STATUS_PATH) return Response.json(statusBody ? statusBody(body?.runId) : statusOf(listedFrom, body?.runId));
    if (parsed.origin === DEPOT_API && parsed.pathname === GET_PATH) {
      const found = workflows.find(workflow => workflow.workflowId === body?.workflowId);
      return found ? Response.json(found) : Response.json({ code: 'not_found' }, { status: 404 });
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  };
  return { fetchImpl, requests };
}

const depotGate = (t, fetchImpl, options = {}) =>
  assertReleaseCi({
    sha: RELEASE_SHA,
    repository: PUBLIC_REPO,
    token: TOKEN,
    root: checkout(t, { publicCi: { workflow: 'ci.yml', depot: options.depot ?? DEPOT } }),
    fetchImpl,
    depotToken: 'depotToken' in options ? options.depotToken : DEPOT_TOKEN,
    depotApiBase: DEPOT_API,
    now: options.now ?? NOW,
  });

test('depot: a successful release tag push run on Depot CI passes while the GitHub push run still waits', async t => {
  const { fetchImpl, requests } = depotFetch({ runs: workflowRuns(workflowRun({ status: 'queued', conclusion: null })), workflows: [depotWorkflow()] });
  const result = await depotGate(t, fetchImpl);
  assert.match(result.message, /Depot CI workflow \.depot\/workflows\/ci\.yml .* succeeded on a{40} \(https:\/\/depot\.dev\/orgs\/g1lj9jmwqj\/workflows\/wf1\); GitHub Actions workflow \.github\/workflows\/ci\.yml \(push run\) is still queued\./);
  const depotCalls = requests.filter(request => request.url.origin === DEPOT_API);
  assert.deepEqual(depotCalls.map(request => request.url.pathname), [LIST_RUNS_PATH, RUN_STATUS_PATH, GET_PATH]);
  for (const request of depotCalls) {
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.authorization, `Bearer ${DEPOT_TOKEN}`);
    assert.equal(request.headers['x-depot-org'], DEPOT_ORG);
  }
  // Every state is asked for: without them ListRuns returns only running and queued runs.
  assert.deepEqual(depotCalls[0].body, { pageSize: 100, repo: PUBLIC_REPO, sha: RELEASE_SHA, trigger: 'push', status: DEPOT_RUN_STATES, pageToken: '' });
  assert.deepEqual(depotCalls[1].body, { runId: 'run-wf1' });
  assert.deepEqual(depotCalls[2].body, { workflowId: 'wf1' });
  // Depot leaves headSha empty for triggers without one: the run's sha is the commit that counts.
  assert.match((await depotGate(t, depotFetch({ workflows: [depotWorkflow({ headSha: '' })] }).fetchImpl)).message, /succeeded on a{40}/);
  // Every page of runs is read.
  const paged = depotFetch({
    workflows: [depotWorkflow()],
    runsBody: request => (request.pageToken === '' ? { runs: [], nextPageToken: 'page-2' } : runsOf([depotWorkflow()])),
  });
  assert.match((await depotGate(t, paged.fetchImpl)).message, /succeeded on a{40}/);
  assert.deepEqual(paged.requests.filter(request => request.url.pathname === LIST_RUNS_PATH).map(request => request.body.pageToken), ['', 'page-2']);
  // The GitHub token, not the Depot token, reads GitHub, including the comparison with dev.
  const compare = requests.find(request => request.url.pathname === COMPARE_PATH);
  assert.equal(compare.headers.authorization, `Bearer ${TOKEN}`);
  // A re-run of the push run (a second execution) and a python-* release tag count as well.
  const rerun = depotWorkflow({ ref: 'refs/tags/python-authfn-v0.2.0' });
  rerun.executions = [{ execution: 1, status: 'failed' }, { execution: 2, status: 'finished' }];
  assert.match((await depotGate(t, depotFetch({ workflows: [rerun] }).fetchImpl)).message, /succeeded on a{40}/);
  // Depot may name the workflow by its repository-relative path as well as by its file under .depot/workflows.
  assert.match((await depotGate(t, depotFetch({ workflows: [depotWorkflow({ path: '.depot/workflows/ci.yml' })] }).fetchImpl)).message, /succeeded on a{40}/);
  // A later release tag's run that only ran Plan, or a run replaced before it started, sits beside the counted one.
  const planOnly = depotWorkflow({ id: 'wf2', jobs: [depotJobs()[0], { jobKey: 'ci.yml:javascript', status: 'skipped' }] });
  const replaced = depotWorkflow({ id: 'wf3', status: 'cancelled', jobs: depotJobs('cancelled').map(job => ({ ...job, status: 'cancelled' })) });
  assert.match((await depotGate(t, depotFetch({ workflows: [planOnly, replaced, depotWorkflow()] }).fetchImpl)).message, /succeeded on a{40} \(https:\/\/depot\.dev\/orgs\/g1lj9jmwqj\/workflows\/wf1\)/);
});

test('depot: a failed or cancelled Depot CI run refuses the release, even next to a green GitHub run', async t => {
  const green = workflowRuns(workflowRun());
  for (const [workflow, fragment] of [
    [depotWorkflow({ status: 'failed', jobs: depotJobs('failed') }), 'workflow failed, latest execution failed, job ci.yml:javascript failed'],
    // Cancelled after a job started (a job has an attempt): it may have hidden a failure.
    [{ ...depotWorkflow({ status: 'cancelled', jobs: depotJobs('cancelled') }), jobs: depotJobs('cancelled').map(job => ({ ...job, attempts: [{ attempt: 1, status: job.status }] })) }, 'workflow cancelled'],
    // A state the gate does not know refuses rather than passes.
    [depotWorkflow({ jobs: depotJobs('errored') }), 'job ci.yml:javascript errored'],
    [depotWorkflow({ status: 'skipped' }), 'workflow skipped'],
    [depotWorkflow({ jobs: [...depotJobs(), { jobKey: 'ci.yml:devfn' }] }), 'job ci.yml:devfn has no state'],
  ]) {
    await refuses(depotGate(t, depotFetch({ runs: green, workflows: [workflow] }).fetchImpl), 'failed', fragment, 'https://depot.dev/orgs/g1lj9jmwqj/workflows/wf1');
  }
  // A failed GitHub push run is not outvoted by a green Depot run either.
  await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun({ conclusion: 'failure' })), workflows: [depotWorkflow()] }).fetchImpl), 'failed', 'concluded failure');
  // Nor is a failed Depot run by a green one.
  const two = [depotWorkflow(), depotWorkflow({ id: 'wf2', status: 'failed', jobs: depotJobs('failed') })];
  await refuses(depotGate(t, depotFetch({ workflows: two }).fetchImpl), 'failed', 'workflows/wf2');
});

test('depot: only a finished push of a release tag, on the release commit, on dev, with every listed job, counts', async t => {
  const queued = workflowRuns(workflowRun({ status: 'queued', conclusion: null }));
  const cases = [
    [depotWorkflow({ trigger: 'workflow_dispatch' }), 'started by workflow_dispatch, not a push'],
    [depotWorkflow({ trigger: 'api' }), 'started by api, not a push'],
    [depotWorkflow({ trigger: 'pull_request' }), 'started by pull_request, not a push'],
    [depotWorkflow({ ref: 'refs/heads/dev' }), 'a push of refs/heads/dev'],
    [depotWorkflow({ ref: 'refs/tags/nightly' }), 'a push of refs/tags/nightly'],
    [depotWorkflow({ ref: 'refs/tags/x/authfn-v1.0.0' }), 'a push of refs/tags/x/authfn-v1.0.0'],
    // A later release tag of the same commit runs only Plan.
    [depotWorkflow({ jobs: [depotJobs()[0], { jobKey: 'ci.yml:javascript', status: 'skipped' }] }), 'it did not run every job (job ci.yml:javascript skipped)'],
    [depotWorkflow({ jobs: depotJobs().slice(0, 2) }), 'it has no python job'],
    [depotWorkflow({ status: 'cancelled', execution: 'cancelled', jobs: depotJobs('cancelled').map(job => ({ ...job, status: 'cancelled' })) }), 'it was cancelled before any job started'],
  ];
  // A cancelled run with any sign that something started keeps its veto, even with a green GitHub run.
  const cancelled = () => depotWorkflow({ status: 'cancelled', execution: 'cancelled', jobs: depotJobs('cancelled').map(job => ({ ...job, status: 'cancelled' })) });
  const startedJob = cancelled();
  startedJob.jobs[1].startedAt = '2026-12-19T10:00:00Z';
  const startedExecution = cancelled();
  startedExecution.executions[0].startedAt = '2026-12-19T10:00:00Z';
  const oddAttempts = cancelled();
  oddAttempts.jobs[1].attempts = 'one';
  // A cancelled run whose execution reports another or no state is not plainly "never started".
  const oddExecution = cancelled();
  oddExecution.executions[0].status = 'paused';
  const noExecutionState = cancelled();
  noExecutionState.executions[0].status = '';
  for (const workflow of [startedJob, startedExecution, oddAttempts, oddExecution, noExecutionState]) {
    await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [workflow] }).fetchImpl), 'failed', 'workflow cancelled');
  }
  for (const [workflow, fragment] of cases) {
    // The GitHub run still decides: queued is in progress.
    await refuses(depotGate(t, depotFetch({ runs: queued, workflows: [workflow] }).fetchImpl), 'in-progress', fragment);
  }
  // A re-run that skipped jobs (or lacks one) cannot clear an earlier execution's failure.
  const skippedRerun = depotWorkflow({ jobs: [depotJobs()[0], { jobKey: 'ci.yml:javascript', status: 'skipped' }] });
  skippedRerun.executions = [{ execution: 1, status: 'failed' }, { execution: 2, status: 'finished' }];
  await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [skippedRerun] }).fetchImpl), 'failed', 'an earlier execution ended failed');
  const partialRerun = depotWorkflow({ jobs: depotJobs().slice(0, 2) });
  partialRerun.executions = [{ execution: 1, status: 'cancelled' }, { execution: 2, status: 'finished' }];
  await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [partialRerun] }).fetchImpl), 'failed', 'it has no python job');
  // A re-run still going cannot lift an earlier failure's veto, even next to a green GitHub run.
  const runningRerun = depotWorkflow({ status: 'running', execution: 'running', jobs: depotJobs('running') });
  runningRerun.executions = [{ execution: 1, status: 'failed' }, { execution: 2, status: 'running' }];
  await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [runningRerun] }).fetchImpl), 'failed', 'the re-run has not finished');
  // Executions must be numbered 1, 2, ... without repeats: an unnumbered failure cannot be outranked.
  for (const executions of [
    [{ status: 'failed' }, { execution: 1, status: 'finished' }],
    [{ execution: 1, status: 'failed' }, { execution: 1, status: 'finished' }],
    [{ execution: 0, status: 'finished' }],
    [{ execution: '2', status: 'finished' }],
    // A history missing execution 1 (say, a failure) cannot clear it.
    [{ execution: 2, status: 'finished' }],
    [{ execution: 1, status: 'finished' }, { execution: 3, status: 'finished' }],
  ]) {
    const odd = depotWorkflow();
    odd.executions = executions;
    await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [odd] }).fetchImpl), 'failed', 'not numbered');
  }
  // Malformed lists refuse.
  for (const field of ['executions', 'jobs']) {
    const malformedList = depotWorkflow();
    malformedList[field] = { 0: 'x' };
    await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [malformedList] }).fetchImpl), 'failed', `its ${field} are malformed`);
  }
  // A green Depot run of a commit that is not on dev does not count: a tag can name any commit.
  for (const compare of [{ status: 'diverged', merge_base_commit: { sha: OTHER_SHA } }, { status: 'behind', merge_base_commit: { sha: OTHER_SHA } }, { status: 'ahead', merge_base_commit: { sha: OTHER_SHA } }]) {
    await refuses(depotGate(t, depotFetch({ runs: queued, workflows: [depotWorkflow()], compare }).fetchImpl), 'in-progress', `it passed, but ${RELEASE_SHA} is not on dev`);
  }
  // Without a GitHub push run, a Depot run that does not count leaves the commit unproven.
  await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow({ ref: 'refs/heads/main' })] }).fetchImpl), 'missing', 'a push of refs/heads/main');
  await refuses(depotGate(t, depotFetch({}).fetchImpl), 'missing', `No Depot CI workflow .depot/workflows/ci.yml`);
  // Runs of another repository or commit, and workflows of another file, are not read.
  const other = depotFetch({
    runsBody: {
      runs: [
        { runId: 'r1', repo: NEXT_REPO, sha: RELEASE_SHA, trigger: 'push' },
        { runId: 'r2', repo: PUBLIC_REPO, sha: OTHER_SHA, trigger: 'push' },
        { runId: 'r3', repo: PUBLIC_REPO, sha: RELEASE_SHA, trigger: 'push' },
      ],
    },
    statusBody: runId => ({ orgId: DEPOT_ORG, runId, workflows: [{ workflowId: 'a', workflowPath: '.depot/workflows/agent-check.yml' }] }),
  });
  await refuses(depotGate(t, other.fetchImpl), 'missing');
  assert.deepEqual(other.requests.filter(request => request.url.pathname === RUN_STATUS_PATH).map(request => request.body.runId), ['r3']);
  assert.equal(other.requests.filter(request => request.url.pathname === GET_PATH).length, 0);
  // A run or workflow that leaves out its repository, commit or file is read in full, so a failure behind it is seen.
  const failed = depotWorkflow({ status: 'failed', jobs: depotJobs('failed') });
  for (const field of ['sha', 'repo']) {
    const row = runRow(failed);
    delete row[field];
    await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [failed], runsBody: { runs: [row] } }).fetchImpl), 'failed', 'job ci.yml:javascript failed');
  }
  const pathless = runId => ({ orgId: DEPOT_ORG, runId, workflows: [{ workflowId: 'wf1' }] });
  await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [failed], statusBody: pathless }).fetchImpl), 'failed', 'job ci.yml:javascript failed');
  // A run row that is not an object refuses.
  await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), runsBody: { runs: [null] } }).fetchImpl), 'api-error', 'listed a run with id ""');
});

test('depot: a Depot CI run still going holds the release when no GitHub run decides it', async t => {
  const running = depotWorkflow({ status: 'running', execution: 'running', jobs: depotJobs('running') });
  await refuses(depotGate(t, depotFetch({ workflows: [running] }).fetchImpl), 'in-progress', 'has not completed', 'job ci.yml:javascript running');
  // A green GitHub push run still passes as before, with a Depot run going.
  assert.match((await depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [running] }).fetchImpl)).message, /GitHub Actions workflow .* succeeded/);
});

test('depot: any Depot or comparison API trouble refuses', async t => {
  const github = url => Response.json(JOBS_PATH.test(new URL(url).pathname) ? jobsOf('success') : workflowRuns(workflowRun()));
  const fail = status => async url => (new URL(url).origin === DEPOT_API ? new Response('{}', { status }) : github(url));
  await refuses(depotGate(t, fail(401)), 'api-error', 'Depot CI returned 401 for ListRuns');
  const offline = async url => {
    if (new URL(url).origin === DEPOT_API) throw new Error('getaddrinfo ENOTFOUND api.depot.dev');
    return github(url);
  };
  await refuses(depotGate(t, offline), 'api-error', 'ENOTFOUND');
  await refuses(depotGate(t, depotFetch({ runsBody: { runs: 'none' } }).fetchImpl), 'api-error', 'no runs list');
  // An answer that is not an object is not an empty list: it could hide a failed run.
  for (const runsBody of [null, [], 'runs']) {
    await refuses(depotGate(t, depotFetch({ runsBody }).fetchImpl), 'api-error', 'is not an object');
  }
  // Pages without end refuse rather than decide on part of the runs.
  await refuses(depotGate(t, depotFetch({ runsBody: { runs: [], nextPageToken: 'more' } }).fetchImpl), 'api-error', 'more than 10 pages');
  // A run status from another organization or for another run refuses; so does a malformed workflows list.
  for (const statusBody of [runId => ({ ...statusOf([depotWorkflow()], runId), orgId: 'otherorg' }), () => ({ orgId: DEPOT_ORG, runId: 'run-other', workflows: [] }), () => null]) {
    await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow()], statusBody }).fetchImpl), 'api-error', 'is not that run');
  }
  await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow()], statusBody: runId => ({ orgId: DEPOT_ORG, runId, workflows: 'x' }) }).fetchImpl), 'api-error', 'no workflows list');
  await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow()], statusBody: runId => ({ orgId: DEPOT_ORG, runId, status: 'finished', workflows: null }) }).fetchImpl), 'api-error', 'no workflows list');
  await refuses(depotGate(t, depotFetch({ runsBody: { runs: null } }).fetchImpl), 'api-error', 'no runs list');
  // A run that did not finish cleanly with no workflow to read refuses, even next to a green GitHub run.
  for (const status of ['failed', 'cancelled', 'running', '']) {
    const empty = runId => ({ orgId: DEPOT_ORG, runId, status });
    await refuses(depotGate(t, depotFetch({ runs: workflowRuns(workflowRun()), workflows: [depotWorkflow()], statusBody: empty }).fetchImpl), 'api-error', 'lists no workflows to read');
  }
  // A finished run with no workflows (none of them ours) is simply not read.
  await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow()], statusBody: runId => ({ orgId: DEPOT_ORG, runId, status: 'finished' }) }).fetchImpl), 'missing');
  // A next-page token that is not a string refuses rather than end paging early.
  for (const nextPageToken of [2, null, { page: 2 }]) {
    await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow()], runsBody: { ...runsOf([depotWorkflow()]), nextPageToken } }).fetchImpl), 'api-error', 'nextPageToken that is not a string');
  }
  // The detail must be the listed workflow, in the configured organization and repository, on the release commit.
  for (const [override, fragment] of [
    [{ org: 'otherorg' }, 'orgId "otherorg"'],
    [{ path: 'agent-check.yml' }, 'workflowPath "agent-check.yml"'],
    [{ path: '.github/workflows/ci.yml' }, 'workflowPath ".github/workflows/ci.yml"'],
    // The detail must be the run's, agree with it on the trigger, and execute the release commit.
    [{ trigger: '' }, 'reports trigger "", not "push"'],
    [{ trigger: 'workflow_dispatch' }, 'reports trigger "workflow_dispatch"'],
    [{ sha: OTHER_SHA }, `reports sha "${OTHER_SHA}"`],
    [{ sha: '' }, 'reports sha ""'],
    // A push detail without a well-formed ref cannot be placed, so it refuses rather than being set aside.
    [{ ref: '' }, 'reports ref ""'],
    [{ ref: 'authfn-v0.13.0' }, 'reports ref "authfn-v0.13.0"'],
    [{ headSha: OTHER_SHA }, `headSha "${OTHER_SHA}"`],
    // The detail's ref must be its run's: a failed tag push cannot pass itself off as a branch push.
    [{ ref: 'refs/heads/dev' }, 'reports ref "refs/heads/dev", not "refs/tags/authfn-v0.13.0"'],
  ]) {
    const detail = depotWorkflow(override);
    const { fetchImpl } = depotFetch({ workflows: [detail], listedFrom: [depotWorkflow()] });
    await refuses(depotGate(t, fetchImpl), 'api-error', fragment);
  }
  // With no ref on the run row, a push detail still needs a well-formed ref.
  for (const ref of ['', 'authfn-v0.13.0']) {
    const row = runRow(depotWorkflow());
    delete row.ref;
    await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow({ ref })], runsBody: { runs: [row] } }).fetchImpl), 'api-error', 'not a branch or tag ref');
  }
  await refuses(depotGate(t, depotFetch({ workflows: [depotWorkflow()], compare: { status: 'unknown' } }).fetchImpl), 'api-error', 'has status "unknown"');
});

test('depot: without the token, after the end time or without ci.depot, only the GitHub run counts, as before', async t => {
  const queued = workflowRuns(workflowRun({ status: 'queued', conclusion: null }));
  const { fetchImpl, requests } = depotFetch({ runs: queued, workflows: [depotWorkflow()] });
  await refuses(depotGate(t, fetchImpl, { depotToken: undefined }), 'in-progress', 'DEPOT_RELEASE_CI_TOKEN is not set');
  await refuses(depotGate(t, fetchImpl, { now: new Date('2027-01-01T00:00:00Z') }), 'in-progress', 'ended at 2027-01-01T00:00:00Z');
  assert.equal(requests.filter(request => request.url.origin === DEPOT_API).length, 0);
  const root = checkout(t);
  await refuses(
    assertReleaseCi({ sha: RELEASE_SHA, repository: PUBLIC_REPO, token: TOKEN, root, fetchImpl, depotToken: DEPOT_TOKEN, depotApiBase: DEPOT_API, now: NOW }),
    'in-progress',
  );
  assert.equal(requests.filter(request => request.url.origin === DEPOT_API).length, 0);
  // next still refuses every tag, whatever its manifest says.
  const nextRoot = checkout(t, { nextCi: { workflow: 'ci.yml', depot: DEPOT } });
  await refuses(assertReleaseCi({ sha: RELEASE_SHA, repository: NEXT_REPO, token: TOKEN, root: nextRoot, fetchImpl, depotToken: DEPOT_TOKEN, depotApiBase: DEPOT_API, now: NOW }), 'unproven');
});

test('the command reads DEPOT_RELEASE_CI_TOKEN and DEPOT_API_URL for Depot CI evidence', async t => {
  const root = checkout(t, { publicCi: { workflow: 'ci.yml', depot: { ...DEPOT, until: '2099-01-01T00:00:00Z' } } });
  const seen = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      seen.push({ url: request.url, authorization: request.headers.authorization, org: request.headers['x-depot-org'] });
      response.setHeader('content-type', 'application/json');
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === RUNS_PATH) return response.end(JSON.stringify(workflowRuns(workflowRun({ status: 'queued', conclusion: null }))));
      if (url.pathname === COMPARE_PATH) return response.end(JSON.stringify({ status: 'identical', merge_base_commit: { sha: RELEASE_SHA } }));
      if (url.pathname === LIST_RUNS_PATH) return response.end(JSON.stringify(runsOf([depotWorkflow()])));
      if (url.pathname === RUN_STATUS_PATH) return response.end(JSON.stringify(statusOf([depotWorkflow()], 'run-wf1')));
      if (url.pathname === GET_PATH) return response.end(JSON.stringify(depotWorkflow()));
      response.statusCode = 404;
      response.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  // Asynchronous, so this process's server can answer the command.
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [script, RELEASE_SHA, '--root', root], {
      env: { ...process.env, GITHUB_REPOSITORY: PUBLIC_REPO, GITHUB_TOKEN: TOKEN, GH_TOKEN: '', GITHUB_API_URL: base, DEPOT_RELEASE_CI_TOKEN: DEPOT_TOKEN, DEPOT_API_URL: base },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Depot CI workflow .* succeeded on a{40}/);
  const depotSeen = seen.filter(request => request.url.startsWith('/depot.ci.v1.CIService/'));
  assert.equal(depotSeen.length, 3);
  for (const request of depotSeen) {
    assert.equal(request.authorization, `Bearer ${DEPOT_TOKEN}`);
    assert.equal(request.org, DEPOT_ORG);
  }
});
