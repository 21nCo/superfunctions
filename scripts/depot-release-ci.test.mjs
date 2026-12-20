import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DROPPED_JOBS, PASSED_JOB, RUNNERS, SOURCE, TAG_GLOBS, TARGET, check, decide, generate } from './depot-release-ci.mjs';
import { REPO_ROOT } from './owners.mjs';

const source = readFileSync(path.join(REPO_ROOT, SOURCE), 'utf8');
const NOW = new Date('2026-12-20T00:00:00Z');
const DEPOT = { until: '2027-01-01T00:00:00Z' };

test('the checked-in Depot workflow and ci.depot match ci.yml', () => {
  assert.deepEqual(check(), []);
});

test('the Depot workflow runs only on release tag pushes, with every push job of ci.yml on a Depot runner', () => {
  const { text, jobs } = generate(source);
  assert.match(text, /^on:\n {2}push:\n {4}tags:\n {6}- '\*-v\*\.\*\.\*'\n {6}- 'python-\*-v\*'\n\npermissions:\n {2}contents: read\n\n#.*\nconcurrency:\n {2}group: release-ci-\$\{\{ github\.sha \}\}\n {2}cancel-in-progress: false\n\njobs:\n/m);
  assert.doesNotMatch(text, /pull_request:|workflow_dispatch:|schedule:|ci-provider/);
  const sourceJobs = [...source.slice(source.indexOf('\njobs:\n')).matchAll(/^ {2}([A-Za-z0-9_-]+):$/gm)].map(match => match[1]).filter(id => id !== 'ci-provider' && !DROPPED_JOBS.includes(id));
  assert.deepEqual(jobs, sourceJobs);
  assert.deepEqual([...jobs].sort(), Object.keys(RUNNERS).sort());
  for (const id of jobs) {
    const block = text.slice(text.indexOf('\njobs:\n')).split(new RegExp(`^ {2}${id}:$`, 'm'))[1].split(/^ {2}[A-Za-z0-9_-]+:$/m)[0];
    assert.match(block, new RegExp(`^ {4}runs-on: ${RUNNERS[id]}$`, 'm'), id);
    if (id === 'plan') {
      assert.match(block, /^ {4}if: github\.repository == '21nCo\/superfunctions'$/m);
      assert.match(block, /^ {6}depot_run: \$\{\{ steps\.depot\.outputs\.run \}\}$/m);
      assert.match(block, /^ {10}CI_PLAN_MODE: full$/m);
      assert.match(block, /node scripts\/depot-release-ci\.mjs decide/);
    } else {
      assert.match(block, /^ {4}if: github\.repository == '21nCo\/superfunctions' && needs\.plan\.outputs\.depot_run == 'true'( && \(.+\))?$/m, id);
      assert.match(block, /^ {4}needs: (plan|\[plan(, [a-z-]+)*\])$/m, id);
    }
  }
  // No cross-run cache: a push run replays nothing, and setup-node's cache cannot reach Depot CI's cache service. The
  // only cache is the commit's passed marker: Plan looks it up, and the last job saves it once every job passed.
  assert.doesNotMatch(text, /^\s+cache(-dependency-path)?:|turbo-cache-merge\.mjs --(record|merge)|uifn-version-bump|\.turbo\/cache/m);
  assert.deepEqual([...text.matchAll(/uses: (actions\/cache\/\w+)@/g)].map(match => match[1]), ['actions/cache/restore', 'actions/cache/save']);
  assert.equal([...text.matchAll(/key: depot-release-ci-passed-\$\{\{ github\.sha \}\}$/gm)].length, 2);
  const marker = text.split(`\n  ${PASSED_JOB}:\n`)[1];
  assert.ok(marker, 'the marker job is last');
  assert.match(marker, new RegExp(`^ {4}needs: \\[${jobs.join(', ')}\\]$`, 'm'));
  assert.match(marker, /^ {4}if: github\.repository == '21nCo\/superfunctions' && needs\.plan\.outputs\.depot_run == 'true'$/m);
  assert.match(text, /PASSED_BEFORE: \$\{\{ steps\.passed\.outputs\.cache-hit \}\}/);
  // Plan only checks that the marker exists (lookup-only): restoring would extract an archive any org run could save.
  assert.equal([...text.matchAll(/^ {10}lookup-only: true$/gm)].length, 1);
  assert.match(text, /uses: actions\/cache\/restore@[0-9a-f]{40} # v6\.1\.0\n {8}with:\n {10}path: \/tmp\/depot-release-ci-passed\n {10}key: depot-release-ci-passed-\$\{\{ github\.sha \}\}\n {10}lookup-only: true\n/);
  assert.doesNotMatch(text, /ubuntu-latest|latchkey|\n{3}/);
  // A depth-1 fetch of a dev that moved past the tagged commit would break Plan's merge base (no `before` on a tag push).
  assert.doesNotMatch(text, /--depth=1 origin dev|Refresh common target branches/);
  // No job reads the remote Turbo cache Depot CI shares across the organization: each has TURBO_CACHE=local:rw.
  const blocks = text.slice(text.indexOf('\njobs:\n')).split(/^ {2}(?=[A-Za-z0-9_-]+:$)/m).slice(1);
  assert.equal(blocks.length, jobs.length + 1);
  for (const block of blocks) {
    assert.equal([...block.matchAll(/^ {4}env:\n(?: {6}.*\n)*? {6}TURBO_CACHE: local:rw$/gm)].length, 1, block.split('\n')[0]);
    assert.equal([...block.matchAll(/TURBO_CACHE:/g)].length, 1, block.split('\n')[0]);
  }
  // The steps that test, build and check are all still there.
  for (const step of ['Build', 'Typecheck', 'Test', 'Lint', 'Run McpFn release gate', 'Check package', 'Public tree stays inside the public manifest', 'Release owner and CI gates (SFNS-124)']) {
    assert.ok(text.includes(`      - name: ${step}\n`), step);
  }
});

test('generate refuses a ci.yml it cannot port faithfully', () => {
  const withJob = source.replace('\njobs:\n', '\njobs:\n  extra:\n    name: Extra\n    if: github.repository == \'21nCo/superfunctions\'\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n\n');
  assert.throws(() => generate(withJob), /job extra has no Depot runner/);
  const unguarded = source.replace(/(  public-boundary:\n    name: Public boundary\n    needs: ci-provider\n)    if: [^\n]+\n/, '$1');
  assert.notEqual(unguarded, source);
  assert.throws(() => generate(unguarded), /job public-boundary must have a one-line if:/);
  assert.throws(() => generate(source.replace('  uifn-version-bump:', '  uifn-bump:')), /job uifn-bump has no Depot runner|no uifn-version-bump job/);
  assert.throws(() => generate(source.replace(/^jobs:$/m, 'jobs :')), /no top-level jobs|top-level line the Depot workflow does not reproduce: jobs :/);
  // A job that sets another Turbo cache mode cannot be ported as local-only without a look.
  assert.throws(() => generate(source.replace('    env:\n      TURBO_CACHE: local:rw\n', '    env:\n      TURBO_CACHE: remote:r\n')), /sets TURBO_CACHE to something other than local:rw/);
  // Nothing on a kept line may turn the shared remote cache back on: a --cache flag outranks TURBO_CACHE.
  const build = './node_modules/.bin/turbo run build --concurrency=100% --summarize || status=$?';
  assert.ok(source.includes(build));
  for (const flag of ['--cache=local:rw,remote:r', '--cache remote:rw', '--cache="remote:r"', '--remote-only', '--remote-cache-read-only']) {
    assert.throws(() => generate(source.replace(build, build.replace('--summarize', `--summarize ${flag}`))), /cache setting the Depot port cannot keep local-only|configures Turbo remote caching/, flag);
  }
  // A local-only --cache flag is kept.
  assert.doesNotThrow(() => generate(source.replace(build, build.replace('--summarize', '--summarize --cache=local:rw'))));
  // A step's own TURBO_CACHE (or a remote-only variable) would override the job's.
  const stepEnv = '        env:\n          NODE_OPTIONS: --import=${{ github.workspace }}/scripts/ci-vitest-junit.mjs\n';
  assert.ok(source.includes(stepEnv));
  for (const extra of ['          TURBO_CACHE: remote:rw\n', '          TURBO_REMOTE_ONLY: "true"\n']) {
    assert.throws(() => generate(source.replace(stepEnv, stepEnv + extra)), /must set TURBO_CACHE only in its job env|configures Turbo remote caching/, extra);
  }
  // Top-level settings the port does not carry would make Depot steps run differently, so they refuse.
  for (const extra of ['env:\n  CI_EXTRA: "1"\n', 'defaults:\n  run:\n    shell: bash\n', "'env':\n  CI_EXTRA: '1'\n", 'env :\n  CI_EXTRA: "1"\n', '"defaults": {}\n']) {
    assert.throws(() => generate(source.replace('\njobs:\n', `\n${extra}\njobs:\n`)), /has a top-level line the Depot workflow does not reproduce/, extra);
  }
  // The dropped job must stay pull-request-only; a push check would otherwise vanish from the Depot workflow.
  const pushToo = source.replace(
    "if: github.repository == '21nCo/superfunctions' && (github.event_name == 'pull_request' && github.base_ref == 'dev')",
    "if: github.repository == '21nCo/superfunctions' && (github.event_name == 'pull_request' && github.base_ref == 'dev' || github.event_name == 'push')",
  );
  assert.notEqual(pushToo, source);
  assert.throws(() => generate(pushToo), /job uifn-version-bump no longer runs only on pull requests/);
  const negated = source.replace(
    "(github.event_name == 'pull_request' && github.base_ref == 'dev')",
    "(github.event_name == 'pull_request' && github.base_ref == 'dev') == false && (github.event_name == 'push')",
  );
  assert.throws(() => generate(negated), /job uifn-version-bump no longer runs only on pull requests/);
  // A dropped step that changes (a check added to it) or disappears needs a fresh look at the port.
  const refreshed = source.replace('          git fetch --no-tags --depth=1 origin main || true\n', '          git fetch --no-tags --depth=1 origin main || true\n          node scripts/some-new-check.mjs\n');
  assert.notEqual(refreshed, source);
  assert.throws(() => generate(refreshed), /step plan\/Refresh common target branches changed since the Depot port dropped it/);
  const renamed = source.replace('      - name: Refresh common target branches\n', '      - name: Refresh target branches\n');
  assert.notEqual(renamed, source);
  assert.throws(() => generate(renamed), /no longer has step plan\/Refresh common target branches/);
  // A second step with a dropped step's name cannot hide behind the pinned one.
  const twice = source.replace('      - name: Refresh common target branches\n', '      - name: Refresh common target branches\n        run: node scripts/some-new-check.mjs\n\n      - name: Refresh common target branches\n');
  assert.throws(() => generate(twice), /has two steps plan\/Refresh common target branches/);
  // Only the exact cache bookkeeping line goes; anything more on it, or another use of the merge, refuses.
  const line = '          node scripts/turbo-cache-merge.mjs --record build --steps-dir "$RUNNER_TEMP/turbo-steps" || true';
  assert.ok(source.includes(`${line}\n`));
  for (const changed of [`${line}; node scripts/check-x.mjs`, line.replace('|| true', '|| status=$?')]) {
    assert.throws(() => generate(source.replace(`${line}\n`, `${changed}\n`)), /not one the Depot port knows how to drop/, changed);
  }
  for (const permissions of ['permissions:\n  contents: read\n  actions: read\n', 'permissions:\n  contents: read\n\n  actions: write\n', 'permissions:\n  contents: read\n  # note\n  actions: write\n', 'permissions: read-all\n']) {
    assert.throws(() => generate(source.replace('permissions:\n  contents: read\n', permissions)), /permissions must be "contents: read"/, permissions);
  }
  assert.throws(() => generate(source.replace('\njobs:\n', `\njobs:\n  ${PASSED_JOB}:\n    name: X\n    if: github.repository == '21nCo/superfunctions'\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n\n`)), new RegExp(`job ${PASSED_JOB} has no Depot runner|has a job named ${PASSED_JOB}`));
});

test('check reports a stale Depot workflow and a ci.depot that does not match it', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'depot-release-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
  mkdirSync(path.join(root, '.depot/workflows'), { recursive: true });
  writeFileSync(path.join(root, SOURCE), source);
  const { text, jobs } = generate(source);
  const manifest = depot => ({ version: 1, paths: { datafn: 'public' }, rootFiles: { public: [] }, ci: { workflow: 'ci.yml', depot } });
  const depot = { org: 'g1lj9jmwqj', workflow: 'ci.yml', refs: TAG_GLOBS.map(glob => `refs/tags/${glob}`), jobs, until: '2027-01-01T00:00:00Z' };
  const write = (target, data) => {
    writeFileSync(path.join(root, TARGET), target);
    writeFileSync(path.join(root, 'superfunctions.owners.json'), JSON.stringify(data));
  };
  write(text, manifest(depot));
  assert.deepEqual(check(root), []);
  write(text.replace('runs-on: depot-ubuntu-24.04-4', 'runs-on: depot-ubuntu-24.04'), manifest(depot));
  assert.match(check(root).join('\n'), /is not generated from \.github\/workflows\/ci\.yml/);
  write(text, manifest({ ...depot, jobs: jobs.filter(id => id !== 'devfn') }));
  assert.match(check(root).join('\n'), /ci\.depot\.jobs .* must list the jobs/);
  write(text, manifest({ ...depot, refs: ['refs/tags/*-v*.*.*'] }));
  assert.match(check(root).join('\n'), /ci\.depot\.refs must be/);
  // Without ci.depot the Depot workflow must still match, and only that is checked.
  write(text, { version: 1, paths: { datafn: 'public' }, rootFiles: { public: [] } });
  assert.deepEqual(check(root), []);
  rmSync(path.join(root, TARGET));
  assert.match(check(root).join('\n'), /cannot be read/);
});

test('decide runs the release CI on a release tag push while ci.depot is on, unless a run of the commit passed it', () => {
  const run = (ref, passedBefore = false, options = {}) =>
    decide({ depot: 'depot' in options ? options.depot : DEPOT, ref, passedBefore, attempt: options.attempt ?? '1', now: options.now ?? NOW });
  assert.deepEqual(run('refs/tags/authfn-v0.13.0'), { run: true, why: 'release tag authfn-v0.13.0 runs the release CI' });
  assert.equal(run('refs/tags/python-authfn-v0.2.0').run, true);
  // A later release tag of a commit whose run passed runs only Plan; after a failed run (no marker) it runs again.
  assert.deepEqual(run('refs/tags/authfn-api-keys-v0.3.4', true), { run: false, why: 'a run of this commit already passed the release CI' });
  assert.equal(run('refs/tags/authfn-api-keys-v0.3.4', true, { attempt: '' }).run, false);
  // A re-run always runs every job: it may re-run a failure, or the run that saved the marker.
  assert.equal(run('refs/tags/authfn-v0.13.0', true, { attempt: '2' }).run, true);
  for (const ref of ['refs/heads/dev', 'refs/tags/nightly', 'refs/tags/v1.2.3', 'refs/pull/1/merge', '']) {
    assert.equal(run(ref).run, false, ref);
  }
  assert.deepEqual(run('refs/tags/authfn-v0.13.0', false, { depot: null }), { run: false, why: 'superfunctions.owners.json has no ci.depot section' });
  assert.deepEqual(run('refs/tags/authfn-v0.13.0', false, { now: new Date('2027-01-01T00:00:00Z') }), { run: false, why: 'ci.depot ended at 2027-01-01T00:00:00Z' });
});
