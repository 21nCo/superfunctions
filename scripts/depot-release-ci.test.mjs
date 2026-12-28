import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DROPPED_JOBS, PASSED_JOB, PULL_REQUEST_RUNNERS, PULL_REQUEST_TARGET, RUNNERS, SOURCE, TAG_GLOBS, TARGET, check, decide, generate, generatePullRequest } from './depot-release-ci.mjs';
import { REPO_ROOT } from './owners.mjs';

const source = readFileSync(path.join(REPO_ROOT, SOURCE), 'utf8');
const NOW = new Date('2026-12-20T00:00:00Z');
const DEPOT = { until: '2027-01-01T00:00:00Z' };

test('the checked-in Depot workflows and ci.depot match ci.yml', () => {
  assert.deepEqual(check(), []);
});

test('the Depot workflow runs only on release tag pushes, with every push job of ci.yml on a Depot runner', () => {
  const { text, jobs } = generate(source);
  assert.match(text, /^on:\n {2}push:\n {4}tags:\n {6}- '\*-v\*\.\*\.\*'\n {6}- 'python-\*-v\*'\n\npermissions:\n {2}contents: read\n\n#.*\nconcurrency:\n {2}group: release-ci-\$\{\{ github\.sha \}\}\n {2}cancel-in-progress: false\n\njobs:\n/m);
  assert.doesNotMatch(text, /pull_request:|workflow_dispatch:|schedule:/);
  const sourceJobs = [...source.slice(source.indexOf('\njobs:\n')).matchAll(/^ {2}([A-Za-z0-9_-]+):$/gm)].map(match => match[1]).filter(id => !DROPPED_JOBS.includes(id));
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
  const unguarded = source.replace("  public-boundary:\n    name: Public boundary\n    if: github.repository == '21nCo/superfunctions' && (github.event_name != 'merge_group')\n", '  public-boundary:\n    name: Public boundary\n');
  assert.throws(() => generate(unguarded), /job public-boundary must have a one-line if:/);
  assert.throws(() => generate(source.replace('  uifn-version-bump:', '  uifn-bump:')), /job uifn-bump has no Depot runner|no uifn-version-bump job/);
  assert.throws(() => generate(source.replace(/^jobs:$/m, 'jobs :')), /no top-level jobs|top-level line the Depot workflow does not reproduce: jobs :/);
  // A job that sets another Turbo cache mode cannot be ported as local-only without a look.
  assert.throws(() => generate(source.replace('    env:\n      TURBO_CACHE: local:rw\n', '    env:\n      TURBO_CACHE: remote:r\n')), /sets TURBO_CACHE to something other than local:rw/);
  // Nothing on a kept line may turn the shared remote cache back on: a --cache flag outranks TURBO_CACHE.
  const build = './node_modules/.bin/turbo run build --concurrency=100% --summarize ${CI_TURBO_CONTINUE:+"$CI_TURBO_CONTINUE"} || status=$?';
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
    writeFileSync(path.join(root, PULL_REQUEST_TARGET), generatePullRequest(source));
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
  writeFileSync(path.join(root, PULL_REQUEST_TARGET), generatePullRequest(source).replace('exit 1', 'exit 0'));
  assert.match(check(root).join('\n'), /pull-request-ci\.yml is not generated from/);
  rmSync(path.join(root, TARGET));
  assert.match(check(root).join('\n'), /cannot be read/);
});

const jobBlock = (text, id) => text.slice(text.indexOf('\njobs:\n')).split(new RegExp(`^ {2}${id}:$`, 'm'))[1].split(/^ {2}[A-Za-z0-9_-]+:$/m)[0];
const stepNames = block => [...block.matchAll(/^ {6}- name: (.+)$/gm)].map(match => match[1]);

/** Evaluates the subset of GitHub expressions the scope conditions use; a missing property is null, as on GitHub. */
function evaluate(expression, { github, vars = {}, env = {}, needs = {}, steps = {}, matrix = {}, status = 'success' }) {
  const get = dotted => dotted.split('.').reduce((value, key) => value?.[key] ?? null, { github, vars, env, needs, steps, matrix });
  const js = expression.replace(/'[^']*'|\b(?:github|vars|env|needs|steps|matrix)(?:\.[A-Za-z0-9_-]+)+/g, token =>
    token.startsWith("'") ? token : `(get(${JSON.stringify(token)}) ?? '')`).replace(/\.\*\.([\w-]+)/g, '.map(item => item["$1"])');
  const functions = {
    always: () => true,
    success: () => status === 'success',
    cancelled: () => status === 'cancelled',
    startsWith: (value, prefix) => value.startsWith(prefix),
    contains: (value, part) => value.includes(part),
    format: (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => values[index]),
    hashFiles: () => 'test-lockfile-hash',
    join: (values, separator) => values.join(separator),
    fromJson: value => JSON.parse(value),
  };
  return new Function('get', ...Object.keys(functions), `return ${js}`)(get, ...Object.values(functions));
}
const field = (block, key) => new RegExp(`^ {2,6}${key}: (?:\\$\\{\\{ (.+) \\}\\}|(.+))$`, 'm').exec(block);
const evaluateField = (block, key, context) => {
  const [, expression, plain] = field(block, key);
  return expression || key === 'if' ? evaluate(expression ?? plain, context) : plain;
};

const REPO = '21nCo/superfunctions';
const pullRequest = ({ action = 'synchronize', base = 'dev', head = REPO, on = 'true' } = {}) => ({
  github: { repository: REPO, event_name: 'pull_request', base_ref: base, run_id: 7, event: { action, pull_request: { number: 12, head: { repo: { full_name: head } } } } },
  vars: on === null ? {} : { CI_PR_CHECKS_ON_DEPOT: on },
});
const mergeGroup = (on = 'true') => ({
  github: { repository: REPO, event_name: 'merge_group', run_id: 7, event: { action: 'checks_requested', merge_group: { base_ref: 'refs/heads/dev' } } },
  vars: on === null ? {} : { CI_PR_CHECKS_ON_DEPOT: on },
});
const planned = { plan: { outputs: { run_js: 'true', run_python: 'true', mcpfn_only: 'false' } } };
const REQUIRED = { plan: 'Plan', 'javascript-result': 'JavaScript', 'python-result': 'Python' };

test('the pull request workflow runs the required checks of ci.yml and only those', () => {
  const text = generatePullRequest(source);
  const ids = [...text.slice(text.indexOf('\njobs:\n')).matchAll(/^ {2}([A-Za-z0-9_-]+):$/gm)].map(match => match[1]);
  assert.deepEqual(ids, ['plan', 'javascript', 'javascript-result', 'python', 'python-result']);
  assert.match(text, /^on:\n {2}pull_request:\n {4}branches: \[dev\]\n {4}types: \[opened, synchronize, reopened\]\n {2}merge_group:\n {4}types: \[checks_requested\]\n {2}workflow_dispatch:\n\npermissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(text, /secrets\.|depot_run|SELECT_ONLY|\n{3}/);
  // Each job keeps every step of ci.yml's job but the cross-run cache ones, and the affected-package selection.
  const dropped = /Refresh common target branches|Turbo cache( key)?$|the restored (Turbo )?cache|this push was already tested/;
  for (const [id, runner] of Object.entries(PULL_REQUEST_RUNNERS)) {
    const block = jobBlock(text, id);
    assert.deepEqual(stepNames(block), stepNames(jobBlock(source, id)).filter(name => !dropped.test(name)), id);
    assert.match(block, new RegExp(`^ {4}runs-on: ${runner}$`, 'm'), id);
    assert.equal([...block.matchAll(/TURBO_CACHE: local:rw$/gm)].length, 1, id);
  }
  // The planner step carries no condition: a skipped plan names no packages, which the result jobs read as none planned.
  assert.match(text, /^ {6}- name: Build CI plan\n {8}id: plan\n {8}env:\n {10}CI_PLAN_MODE: \$\{\{ \(github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'\) && 'affected' \|\| 'full' \}\}\n {8}run: node scripts\/ci-plan\.mjs\n\n/m);
});

test('only a pull request event in scope, a merge queue group, or a dispatch of a pushed ref, runs a job or reports a required name', () => {
  const text = generatePullRequest(source);
  for (const [context, inScope, why] of [
    [pullRequest(), true, 'a push'],
    [pullRequest({ action: 'opened' }), true, 'a new pull request'],
    [pullRequest({ base: 'main' }), false, 'another base branch'],
    [pullRequest({ head: 'someone/superfunctions' }), false, 'a fork'],
    [pullRequest({ on: null }), false, 'the variable unset'],
    [mergeGroup(), true, 'a merge queue group'],
    [mergeGroup(null), false, 'a merge queue group with the variable unset'],
    [{ github: { repository: REPO, event_name: 'workflow_dispatch', run_id: 7, event: {} } }, true, 'a dispatch'],
    [{ github: { repository: REPO, event_name: 'api', run_id: 7, event: {} } }, false, 'a run with a local patch'],
  ]) {
    for (const id of ['plan', 'javascript', 'javascript-result', 'python', 'python-result']) {
      const block = jobBlock(text, id);
      assert.equal(Boolean(evaluateField(block, 'if', { ...context, needs: planned })), inScope, `${id}: ${why}`);
      if (REQUIRED[id]) assert.equal(evaluateField(block, 'name', context), inScope ? REQUIRED[id] : `${REQUIRED[id]} (not run)`, `${id}: ${why}`);
      // Depot reports a skipped job under a plain name, so a plain name is never a required one.
      else assert.ok(!Object.values(REQUIRED).includes(/^ {4}name: (.+)$/m.exec(block)[1]), id);
    }
    const head = text.slice(0, text.indexOf('\njobs:\n'));
    const supersedes = context.github.event_name === 'pull_request';
    assert.equal(evaluateField(head, 'cancel-in-progress', context), supersedes, why);
    assert.equal(evaluate(/group: pull-request-ci-\$\{\{ (.+) \}\}$/m.exec(head)[1], context), supersedes ? 12 : 7, why);
  }
});

test('ci.yml stops its copies exactly for the pull requests Depot CI checks, and gives up their names', () => {
  for (const [context, stopped, why] of [
    [pullRequest(), true, 'a pull request into dev'],
    [pullRequest({ on: null }), false, 'the variable unset'],
    [pullRequest({ on: 'false' }), false, 'the variable off'],
    [pullRequest({ head: 'someone/superfunctions' }), false, 'a fork'],
    [pullRequest({ base: 'main' }), false, 'another base branch'],
    [{ github: { repository: REPO, event_name: 'push', event: {} }, vars: { CI_PR_CHECKS_ON_DEPOT: 'true' } }, false, 'a push'],
  ]) {
    for (const id of ['javascript', 'javascript-result', 'python', 'python-result']) {
      assert.equal(Boolean(evaluateField(jobBlock(source, id), 'if', { ...context, needs: planned })), !stopped, `${id}: ${why}`);
    }
    for (const [id, name] of Object.entries(REQUIRED)) {
      assert.equal(evaluateField(jobBlock(source, id), 'name', context) === name, !stopped, `${id}: ${why}`);
      // GitHub does not evaluate a skipped job's name either: while a name is required here, its job runs whatever Plan selects.
      if (!stopped) assert.ok(evaluateField(jobBlock(source, id), 'if', { ...context, needs: {} }), `${id}: ${why}`);
    }
    assert.equal(evaluateField(jobBlock(source, 'plan'), 'SELECT_ONLY', context), stopped, why);
  }
  // A plain name is reported even when the job is skipped, so no job in ci.yml has a required one.
  assert.doesNotMatch(source, /^ {4}name: (Plan|JavaScript|Python)$/m);
  // While they are stopped, Plan runs no check: only its setup and the package selection.
  const steps = jobBlock(source, 'plan').split(/^ {6}- name: /m).slice(1);
  const always = steps.filter(step => !step.includes("\n        if: env.SELECT_ONLY != 'true'\n")).map(step => step.split('\n')[0]);
  assert.deepEqual(always, ['Checkout', 'Setup Node.js', 'Install the locked YAML reader', 'Refresh common target branches', 'Decide whether this push was already tested', 'Build CI plan']);
});

test('GitHub and Depot route required checks for pull requests and queue commits during the overlap', () => {
  assert.match(source, /^ {2}merge_group:\n {4}types: \[checks_requested\]$/m);
  const depot = generatePullRequest(source);
  const plan = jobBlock(source, 'plan');
  const mode = /CI_PLAN_MODE: \$\{\{ (.+) \}\}/.exec(plan)[1];
  const events = [
    [pullRequest().github, true, 'affected'],
    [mergeGroup().github, true, 'affected'],
    [pullRequest({ head: 'someone/superfunctions' }).github, false, 'affected'],
    [{ repository: REPO, event_name: 'push', event: {} }, false, 'full'],
    [{ repository: REPO, event_name: 'workflow_dispatch', event: {} }, false, 'full'],
  ];
  for (const depotValue of ['', 'false', 'true']) {
    for (const githubValue of ['', 'false', 'true']) {
      for (const [github, depotEligible, planMode] of events) {
        const context = { github, vars: { CI_PR_CHECKS_ON_DEPOT: depotValue, CI_PR_CHECKS_ON_GITHUB: githubValue } };
        const onDepot = depotEligible && depotValue === 'true';
        const onGitHub = !onDepot || githubValue === 'true';
        assert.equal(evaluate(mode, context), planMode);
        for (const [id, name] of Object.entries(REQUIRED)) {
          const own = jobBlock(source, id);
          const didRun = evaluateField(own, 'if', context);
          assert.equal(Boolean(didRun && evaluateField(own, 'name', context) === name), onGitHub, `${id}: ${github.event_name}`);
          assert.equal(Boolean(evaluateField(jobBlock(depot, id), 'if', context)),
            onDepot || github.event_name === 'workflow_dispatch');
        }
        if (github.event_name === 'merge_group') {
          for (const id of ['devfn', 'mcpfn-node20', 'public-boundary', 'release-scripts', 'mcpfn', 'mcpfn-node18-cjs']) {
            assert.equal(evaluateField(jobBlock(source, id), 'if', { ...context, needs: planned }), false, id);
          }
        }
      }
    }
  }
});

test('a result job passes only when Plan passed and every check it selected did', () => {
  const text = generatePullRequest(source);
  const [block, python] = ['javascript-result', 'python-result'].map(id => jobBlock(text, id));
  const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  assert.equal(python.split('        run: |\n')[1].replace(/^ {10}/gm, '').replace('Python', 'JavaScript').trim(), script.trim());
  assert.match(block, /SELECTED: \$\{\{ needs\.plan\.outputs\.run_js == 'true' && needs\.plan\.outputs\.mcpfn_only != 'true' \}\}/);
  assert.match(python, /SELECTED: \$\{\{ needs\.plan\.outputs\.run_python == 'true' && needs\.plan\.outputs\.mcpfn_only != 'true' \}\}/);
  for (const [plan, selected, javascript, passes] of [
    ['success', 'true', 'success', true],
    ['success', 'false', 'skipped', true],
    ['success', 'true', 'skipped', false],
    ['success', 'true', 'failure', false],
    ['success', 'true', 'cancelled', false],
    ['failure', 'false', 'skipped', false],
    ['cancelled', 'false', 'skipped', false],
    ['', '', '', false],
  ]) {
    const { status } = spawnSync('bash', ['-e', '-c', script], { env: { ...process.env, PLAN_RESULT: plan, SELECTED: selected, CHECKS_RESULT: javascript } });
    assert.equal(status === 0, passes, `${plan}/${selected}/${javascript}`);
  }
});

/** A matrix Plan writes for a full run of this repository. */
function plannedParts(t, event, output = 'js_parts') {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-parts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', env });
  assert.equal(revision.status, 0, revision.stderr);
  const head = revision.stdout.trim();
  writeFileSync(path.join(dir, 'event.json'), JSON.stringify({ before: head, merge_group: { base_sha: head } }));
  const { status, stderr } = spawnSync(process.execPath, ['scripts/ci-plan.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...env, CI_PLAN_MODE: 'full', GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: path.join(dir, 'event.json'), GITHUB_OUTPUT: path.join(dir, 'outputs'), GITHUB_STEP_SUMMARY: '' },
  });
  assert.equal(status, 0, stderr);
  return JSON.parse(new RegExp(`^${output}<<__CI_EOF__\\n(.*)\\n__CI_EOF__$`, 'm').exec(readFileSync(path.join(dir, 'outputs'), 'utf8'))[1]);
}
const stepOf = (block, name) => block.split(/^ {6}- name: /m).find(step => step.startsWith(`${name}\n`));

function stepRuns(step, context) {
  const [, folded, line] = /^ {8}if: (?:>-\n((?: {10}.*\n)+)|(.+)$)/m.exec(step) ?? [];
  const condition = (line ?? folded ?? 'true').trim().replace(/\s*\n\s*/g, ' ').replace(/^\$\{\{ (.+) \}\}$/, '$1');
  // Only if: conditions get GitHub's implicit success() check. Values in env: do not.
  const hasStatusCheck = /\b(?:success|always|cancelled|failure)\s*\(/.test(condition.replace(/'[^']*'/g, ''));
  return Boolean((hasStatusCheck || context.status === 'success') && evaluate(condition, context));
}

test('a true step condition without a status function skips after a failure', () => {
  assert.equal(stepRuns('        if: matrix.part.checks\n', { matrix: { part: { checks: true } }, status: 'failure' }), false);
});

test('only the nightly run continues package checks after a failure, at push test load', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-nightly-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'turbo'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$@"',
    'printf "workers=%s\\n" "${VITEST_MAX_THREADS:-}:${VITEST_MIN_THREADS:-}:${VITEST_MAX_FORKS:-}:${VITEST_MIN_FORKS:-}:${VITEST_MAX_WORKERS:-}"',
    'exit 23',
    '',
  ].join('\n'), { mode: 0o755 });

  const js = jobBlock(source, 'javascript');
  const devfn = jobBlock(source, 'devfn');
  assert.doesNotMatch(js, /^ {4}continue-on-error:/m);
  assert.doesNotMatch(devfn, /^ {4}continue-on-error:/m);
  const selected = { has_js_build: 'true', has_js_typecheck: 'true', has_js_test: 'true', has_js_lint: 'true', full_js: 'true' };
  const checks = [
    'Build',
    "Load every function's declaration without a database", 'Check the packed SvelteKit adapter on Kit 2 and 3',
    'Typecheck', 'Install Chromium for ProbeFn tests', 'Test', 'Lint',
  ];
  const load = {};
  for (const event_name of ['schedule', 'push', 'pull_request', 'merge_group', 'workflow_dispatch']) {
    const nightly = event_name === 'schedule';
    const affected = event_name === 'pull_request';
    const filter = '--filter=..../packages/http';
    const testFilter = '--filter=./probefn';
    const outputs = affected ? {
      ...selected, full_js: 'false', js_build_filters: filter, js_typecheck_filters: filter, js_lint_filters: filter,
    } : selected;
    const context = {
      github: { event_name }, env: { CI_TURBO_CONTINUE: evaluateField(js, 'CI_TURBO_CONTINUE', { github: { event_name } }) },
      needs: { plan: { outputs } }, steps: { 'nightly-setup': { outcome: 'success' } },
      matrix: { part: { checks: true, tests: true, test_filters: affected ? testFilter : '' } },
    };
    for (const name of checks) {
      const step = stepOf(js, name);
      assert.doesNotMatch(step, /^ {8}continue-on-error:/m, name);
      assert.equal(stepRuns(step, { ...context, status: 'success' }), true, name);
      assert.equal(stepRuns(step, { ...context, status: 'failure' }), nightly, `${event_name}: ${name}`);
      assert.equal(stepRuns(step, { ...context, status: 'cancelled' }), false, name);
      assert.equal(stepRuns(step, { ...context, status: 'failure', steps: {} }), false, `setup failed: ${name}`);
    }
    assert.equal(stepRuns(stepOf(js, 'Report that this part ran to its end'), { ...context, status: 'failure' }), false);
    const jsConcurrency = evaluate(/^ {10}TEST_CONCURRENCY: \$\{\{ (.+) \}\}$/m.exec(stepOf(js, 'Test'))[1], context);
    for (const [job, name] of [[js, 'Build'], [js, 'Typecheck'], [js, 'Test'], [js, 'Lint'], [devfn, 'Test']]) {
      const step = stepOf(job, name);
      assert.doesNotMatch(step, /^ {8}continue-on-error:/m, name);
      const [, script] = /^ {8}run: \|\n((?: {10}.*\n)+)/m.exec(step);
      const filled = script.replace(/\$\{\{ (.+?) \}\}/g, (_, expression) => evaluate(expression, context));
      const env = {
        PATH: process.env.PATH, RUNNER_TEMP: dir, TEST_CONCURRENCY: String(jsConcurrency),
        CI_TURBO_CONTINUE: evaluateField(job, 'CI_TURBO_CONTINUE', context),
      };
      const { status, stdout, stderr } = spawnSync('bash', ['-e', '-c', `node() { :; }\n${filled}`], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(status, 23, `${event_name}: ${name}: ${stderr}`);
      const args = stdout.trimEnd().split('\n');
      const concurrency = job === devfn ? 1 : name === 'Test' ? jsConcurrency : '100%';
      const expected = ['run', name.toLowerCase(), `--concurrency=${concurrency}`, '--summarize'];
      if (affected && job === js) expected.push(name === 'Test' ? testFilter : filter);
      if (nightly) expected.push('--continue=dependencies-successful');
      assert.deepEqual(args.slice(0, -1), expected, `${event_name}: ${name}`);
      if (job === js && name === 'Test') load[event_name] = args.filter(arg => /^--concurrency=|^workers=/.test(arg));
    }
  }
  assert.deepEqual(load.schedule, load.push);
  assert.deepEqual(load.schedule, ['--concurrency=2', 'workers=1:1:1:1:1']);
});

test('offline checks precede setup and only the nightly run can defer their failures', () => {
  const canvas = 'Verify UIFn canvas catalog on Node.js 22';
  const contracts = 'Verify offline ReviewFn contracts';
  const install = 'Install dependencies';
  const prepare = 'Record the Turbo task hashes and the restored cache';
  const setup = 'Confirm nightly setup completed';
  const verdict = 'Enforce nightly offline checks';
  const merge = 'Merge and prune the Turbo cache';
  const report = 'Report that this part ran to its end';
  const js = jobBlock(source, 'javascript');
  const tracked = [canvas, contracts, install, prepare, setup, 'Build', 'Test', 'Lint', verdict, merge, report];
  assert.deepEqual(stepNames(js).filter(name => tracked.includes(name)), tracked);
  assert.match(stepOf(js, verdict), /^ {8}run: exit 1$/m);
  assert.doesNotMatch(stepOf(js, verdict), /^ {8}continue-on-error:/m);

  for (const event_name of ['schedule', 'push', 'pull_request', 'merge_group', 'workflow_dispatch']) {
    for (const failed of [canvas, contracts, install, null]) {
      const nightly = event_name === 'schedule';
      const offlineFailure = failed === canvas || failed === contracts;
      const steps = {};
      const context = {
        github: { event_name }, env: { CI_TURBO_CONTINUE: evaluateField(js, 'CI_TURBO_CONTINUE', { github: { event_name } }) },
        needs: { plan: { outputs: { has_js_build: 'true', has_js_test: 'true', has_js_lint: 'true' } } },
        matrix: { part: { checks: true, tests: true } }, steps, status: 'success',
      };
      const ran = [];
      for (const name of tracked) {
        const step = stepOf(js, name);
        if (!stepRuns(step, context)) continue;
        ran.push(name);
        const outcome = name === failed || name === verdict ? 'failure' : 'success';
        const [, allow] = /^ {8}continue-on-error: \$\{\{ (.+) \}\}$/m.exec(step) ?? [];
        const conclusion = outcome === 'failure' && allow && evaluate(allow, context) ? 'success' : outcome;
        const [, id] = /^ {8}id: (.+)$/m.exec(step) ?? [];
        if (id) steps[id] = { outcome, conclusion };
        if (conclusion === 'failure') context.status = 'failure';
      }
      const label = `${event_name}: ${failed ?? 'all passed'}`;
      assert.equal(ran.includes(canvas), true, label);
      assert.equal(ran.includes(contracts), nightly || failed !== canvas, label);
      assert.equal(ran.includes(install), nightly || !offlineFailure, label);
      for (const name of [prepare, 'Build', 'Test', 'Lint']) {
        assert.equal(ran.includes(name), !failed || (nightly && offlineFailure), `${label}: ${name}`);
      }
      assert.equal(ran.includes(setup), nightly && failed !== install, label);
      assert.equal(ran.includes(verdict), nightly && offlineFailure, label);
      assert.equal(ran.includes(report), !failed, label);
      if (nightly) assert.equal(ran.includes(merge), !failed, label);
      assert.equal(context.status, failed ? 'failure' : 'success', label);
    }
  }
});

test('Python requires a completion output for every selected package', t => {
  const packages = plannedParts(t, 'push', 'python_matrix');
  assert.ok(packages.length > 1);
  const finished = Object.fromEntries(packages.map(({ id }) => [id, id]));
  const missing = 'authfn-python';
  const one = packages.filter(({ id }) => id === missing);
  assert.equal(one.length, 1);
  const cases = [
    [packages, finished, 'success', true, 'every selected package reported'],
    ...packages.map(({ id }) => [packages, { ...finished, [id]: undefined }, 'success', false, `${id} never reported`]),
    [packages, { ...finished, [missing]: '' }, 'success', false, 'one package reported an empty value'],
    [packages, { ...finished, [missing]: 'apifn-python' }, 'success', false, 'a package reported another id'],
    [one, { [missing]: missing }, 'success', true, 'the only selected package reported'],
    [one, {}, 'success', false, 'the only selected package never reported'],
    [[], {}, 'skipped', true, 'Plan selected nothing'],
    [[], {}, 'success', false, 'a successful matrix must have a selection'],
    [packages, finished, 'failure', false, 'a failed matrix stays red'],
    [packages, finished, 'cancelled', false, 'a cancelled matrix stays red'],
  ];
  for (const text of [source, generate(source).text, generatePullRequest(source)]) {
    const job = jobBlock(text, 'python');
    const declared = [...job.matchAll(/^ {6}([\w-]+): \$\{\{ steps\.part-finished\.outputs\.\1 \}\}$/gm)].map(match => match[1]);
    assert.deepEqual(declared, packages.map(pkg => pkg.path.replaceAll('/', '-')));
    assert.deepEqual(declared, Object.keys(finished));
    const report = job.trimEnd().split(/^ {6}- /m).at(-1);
    assert.match(report, /^name: .+\n {8}id: part-finished\n {8}run: echo "\$\{\{ matrix\.package\.id \}\}=\$\{\{ matrix\.package\.id \}\}" >> "\$GITHUB_OUTPUT"$/);
    const block = jobBlock(text, 'python-result');
    const [, check] = /CHECKS_RESULT: >-\n {12}\$\{\{ ([\s\S]+?) \}\}/.exec(block);
    const [, selected] = /SELECTED: \$\{\{ (.+) \}\}/.exec(block);
    const script = block.split('        run: |\n')[1];
    for (const [selection, outputs, result, passes, why] of cases) {
      const run_python = String(selection.length > 0);
      const context = { github: {}, needs: { plan: { outputs: { run_python, python_matrix: JSON.stringify(selection) } }, python: { result, outputs } } };
      const { status } = spawnSync('bash', ['-e', '-c', script], {
        env: { ...process.env, PLAN_RESULT: 'success', SELECTED: String(evaluate(selected, context)), CHECKS_RESULT: evaluate(check, context) },
      });
      assert.equal(status === 0, passes, why);
    }
  }
});

test('JavaScript is red unless every part succeeded, or Plan selected none and the job was skipped', t => {
  const [four, one] = [plannedParts(t, 'merge_group'), plannedParts(t, 'push')];
  assert.deepEqual([four.length, one.length], [4, 1]);
  const finished = parts => Object.fromEntries(parts.map(({ id }) => [id, id]));
  for (const text of [source, generate(source).text, generatePullRequest(source)]) {
    const job = jobBlock(text, 'javascript');
    assert.match(job, /^ {4}name: \$\{\{ matrix\.part\.name \}\}$/m);
    assert.match(job, /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}part: \$\{\{ fromJson\(needs\.plan\.outputs\.js_parts\) \}\}$/m);
    assert.doesNotMatch(job, /continue-on-error: true\n {4}\w/, 'the job itself never swallows a failure');
    assert.match(jobBlock(text, 'plan'), /^ {6}js_parts: \$\{\{ steps\.plan\.outputs\.js_parts \}\}$/m);
    const block = jobBlock(text, 'javascript-result');
    const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
    const parts = '[{"id":"checks"}]';
    const done = { checks: 'checks' };
    for (const [plan, run_js, js_parts, result, passes, why, outputs = done, mcpfn_only = 'false'] of [
      ['success', 'true', parts, 'success', true, 'every part passed'],
      // GitHub can report success although it cancelled a part that never got a runner: only the outputs tell.
      ...[
        [four, finished(four), true, 'all four parts ran to their end'],
        ...four.map(({ id }) => [four, { ...finished(four), [id]: undefined }, false, `${id} is missing`]),
        [four, { ...finished(four), 'tests-2': '' }, false, 'one part is empty'],
        [four, { ...finished(four), 'tests-2': 'tests-1' }, false, 'one part has the name of another'],
        [four, {}, false, 'no part ran to its end'],
        [four, { ...finished(four), all: 'all' }, false, 'a part Plan did not list'],
        [[...four, { id: 'tests-4' }], { ...finished(four), 'tests-4': 'tests-4' }, false, 'a part the job does not declare'],
        [four.filter(({ id }) => id !== 'tests-1'), finished(four.filter(({ id }) => id !== 'tests-1')), true, 'a part Plan left out'],
        [one, finished(one), true, 'the only part ran to its end'],
        [one, {}, false, 'the only part is missing'],
        [one, { all: '' }, false, 'the only part is empty'],
      ].map(([planned, outputs, passes, why]) => ['success', 'true', JSON.stringify(planned), 'success', passes, why, outputs]),
      ['success', 'true', JSON.stringify(four), 'failure', false, 'a failed part, although each part has its output', finished(four)],
      ['success', 'true', JSON.stringify(one), 'skipped', true, 'only McpFn changed: the job is skipped on purpose', {}, 'true'],
      ['success', 'false', JSON.stringify(one), 'skipped', true, 'the push was already tested: the job is skipped on purpose', {}],
      ['success', 'false', '[]', 'skipped', true, 'nothing selected'],
      // GitHub gives a matrix one result: failure when a part failed or timed out, cancelled when one was cancelled.
      ['success', 'true', parts, 'failure', false, 'a part failed or timed out'],
      ['success', 'true', parts, 'cancelled', false, 'a part was cancelled'],
      ['success', 'true', parts, 'skipped', false, 'skipped although selected'],
      ['success', 'true', '[]', 'success', false, 'an empty list of parts'],
      ['success', 'true', '[]', 'skipped', false, 'an empty list of parts, skipped'],
      ['success', 'true', '', 'success', false, 'no list of parts'],
      ['success', 'false', '[]', 'failure', false, 'a failure although nothing was selected'],
      ['failure', '', '', 'skipped', false, 'Plan failed'],
      ['cancelled', '', '', 'skipped', false, 'Plan was cancelled'],
    ]) {
      const context = { github: {}, needs: { plan: { result: plan, outputs: { run_js, js_parts, mcpfn_only } }, javascript: { result, outputs } } };
      const env = Object.fromEntries(['PLAN_RESULT', 'SELECTED', 'CHECKS_RESULT'].map(key => {
        const value = evaluate(new RegExp(`^ {10}${key}: \\$\\{\\{ (.+) \\}\\}$`, 'm').exec(block)[1], context);
        return [key, String(value)];
      }));
      const { status } = spawnSync('bash', ['-e', '-c', script], { env: { ...process.env, ...env } });
      assert.equal(status === 0, passes, why);
    }
  }
});

test('the last step of each part writes the output named after it, and the job declares one for every part of Plan', t => {
  const parts = [...plannedParts(t, 'merge_group'), ...plannedParts(t, 'push')];
  for (const text of [source, generate(source).text, generatePullRequest(source)]) {
    const job = jobBlock(text, 'javascript');
    const declared = [.../^ {4}outputs:\n((?: {6}.*\n)+)/m.exec(job)[1].matchAll(/^ {6}([\w-]+): \$\{\{ steps\.part-finished\.outputs\.([\w-]+) \}\}$/gm)];
    assert.deepEqual(declared.map(match => match[1]).sort(), parts.map(part => part.id).sort());
    assert.ok(declared.every(([, name, output]) => name === output));
    const last = job.trimEnd().split(/^ {6}- /m).at(-1);
    // No condition and no continue-on-error: it runs only when every step before it passed.
    const [, script] = /^name: .+\n {8}id: part-finished\n {8}run: (.+)$/.exec(last) ?? assert.fail(last);
    for (const part of parts) {
      const dir = mkdtempSync(path.join(tmpdir(), 'ci-part-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const filled = script.replace(/\$\{\{ (.+?) \}\}/g, (_, expression) => evaluate(expression, { matrix: { part } }));
      assert.equal(spawnSync('bash', ['-e', '-c', filled], { env: { ...process.env, GITHUB_OUTPUT: path.join(dir, 'outputs') } }).status, 0);
      assert.equal(readFileSync(path.join(dir, 'outputs'), 'utf8'), `${part.id}=${part.id}\n`);
    }
  }
});

test('each check of the JavaScript job runs in exactly one part of a long run, and all of them in a run with one part', t => {
  const [parts, one] = [plannedParts(t, 'merge_group'), plannedParts(t, 'push')];
  assert.deepEqual(one.map(part => part.name), ['JavaScript packages']);
  const job = jobBlock(source, 'javascript');
  const outputs = { full_js: 'true', has_js_build: 'true', has_js_test: 'true', has_js_lint: 'true', has_js_typecheck: 'true', js_build_filters: '' };
  const runs = (step, part) => {
    const [, line, folded] = /^ {8}if: (?:>-\n((?: {10}.*\n)+)|(.+)\n)/m.exec(step) ?? [];
    const condition = (line ?? folded ?? 'true').trim().replace(/\s*\n\s*/g, ' ').replace(/^\$\{\{ (.+) \}\}$/, '$1');
    return Boolean(evaluate(condition, { github: { event_name: 'pull_request' }, needs: { plan: { outputs } }, matrix: { part } }));
  };
  const everywhere = ['checks', 'tests-1', 'tests-2', 'tests-3'];
  for (const [name, ids] of Object.entries({
    'Install dependencies': everywhere,
    Build: everywhere,
    'Verify UIFn canvas catalog on Node.js 22': ['checks'],
    'Verify offline ReviewFn contracts': ['checks'],
    "Load every function's declaration without a database": ['checks'],
    'Check the packed SvelteKit adapter on Kit 2 and 3': ['checks'],
    Typecheck: ['checks'],
    Lint: ['checks'],
    'Install Chromium for ProbeFn tests': ['tests-2'],
    Test: ['tests-1', 'tests-2', 'tests-3'],
    'Upload test results': ['tests-1', 'tests-2', 'tests-3'],
  })) {
    const step = stepOf(job, name);
    assert.ok(step, name);
    assert.deepEqual(parts.filter(part => runs(step, part)).map(part => part.id), ids, name);
    assert.ok(runs(step, one[0]), name);
  }
  assert.match(stepOf(job, 'Test'), /turbo run test --concurrency="\$TEST_CONCURRENCY" --summarize \$\{\{ matrix\.part\.test_filters \}\}/);
});

test('the parts have report and cache names of their own, and a run with one part cannot restore the cache of a part', t => {
  const job = jobBlock(source, 'javascript');
  const fill = (text, context) => text.replace(/\$\{\{ (.+?) \}\}/g, (_, expression) => evaluate(expression, context));
  const names = part => {
    const github = { sha: 'test-sha', run_attempt: '1' };
    const script = fill(stepOf(job, 'Turbo cache key').split('        run: |\n')[1].replace(/^ {10}/gm, ''), { github, matrix: { part } });
    const dir = mkdtempSync(path.join(tmpdir(), 'ci-cache-key-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { status, stderr } = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { ...process.env, RUNNER_OS: 'Linux', GITHUB_JOB: 'javascript', GITHUB_OUTPUT: path.join(dir, 'outputs') } });
    assert.equal(status, 0, stderr);
    const outputs = Object.fromEntries([...readFileSync(path.join(dir, 'outputs'), 'utf8').matchAll(/^([\w-]+)=(.+)$/gm)].map(match => [match[1], match[2]]));
    const context = { github, matrix: { part }, steps: { 'turbo-cache-key': { outputs } } };
    const restore = stepOf(job, 'Restore Turbo cache');
    return {
      report: fill(/^ {10}name: (.+)$/m.exec(stepOf(job, 'Upload test results'))[1], context),
      key: fill(/^ {10}key: (.+)$/m.exec(restore)[1], context),
      // actions/cache ignores empty lines.
      restore: fill(restore.split('restore-keys: |\n')[1], context).split('\n').map(line => line.trim()).filter(Boolean),
    };
  };
  const [one] = plannedParts(t, 'push').map(names);
  const parts = plannedParts(t, 'merge_group').map(names);
  const start = `turbo-Linux-node${process.versions.node.split('.')[0]}-javascript-`;
  assert.deepEqual(one, {
    report: 'javascript-test-results-1',
    key: `${start}test-lockfile-hash-test-sha-1`,
    restore: [`${start}test-lockfile-hash-test-sha-`, `${start}test-lockfile-hash-`, start],
  });
  assert.equal(new Set([one, ...parts].map(part => part.report)).size, 5);
  assert.equal(new Set([one, ...parts].map(part => part.key)).size, 5);
  for (const part of parts) {
    assert.ok(!one.restore.some(key => part.key.startsWith(key)), part.key);
    // Its own entry first, and one that a run with one part saved when it has none; never another part's.
    assert.ok(part.key.startsWith(part.restore[0]));
    assert.ok(part.restore.some(key => one.key.startsWith(key)));
    for (const other of parts.filter(other => other !== part)) assert.ok(!part.restore.some(key => other.key.startsWith(key)), other.key);
  }
});

test('neither Depot workflow has the already tested dev push of ci.yml, and a change to it the port does not know refuses', () => {
  assert.match(source, /steps\.scope\.outputs\.reduced/);
  for (const text of [generate(source).text, generatePullRequest(source)]) {
    assert.doesNotMatch(text, /steps\.scope|CI_DEV_SKIP_TESTED|already tested/);
    assert.match(text, /^ {6}run_js: \$\{\{ steps\.plan\.outputs\.run_js \}\}$/m);
  }
  const changed = source.replace("run_js: ${{ steps.scope.outputs.reduced != 'true' &&", "run_js: ${{ steps.scope.outputs.reduced == 'false' &&");
  assert.notEqual(changed, source);
  for (const port of [generate, generatePullRequest]) assert.throws(() => port(changed), /line about already tested pushes the port does not know/);
});

test('generate refuses a change to how ci.yml hands its checks to Depot CI that the port does not know', () => {
  const changed = source.replace("(github.base_ref == 'dev' && github.event.pull_request.head.repo.full_name", "(github.base_ref != 'main' && github.event.pull_request.head.repo.full_name");
  assert.notEqual(changed, source);
  for (const port of [generate, generatePullRequest]) {
    assert.throws(() => port(changed), /line about Depot CI pull requests the port does not know/);
    assert.throws(() => port(source.replace("env.SELECT_ONLY != 'true'", "env.SELECT_ONLY == 'false'")), /line about Depot CI pull requests the port does not know/);
  }
  const otherMode = source.replace("(github.event_name == 'pull_request' || github.event_name == 'merge_group' || steps.scope.outputs.reduced == 'true') && 'affected'", "github.event_name != 'push' && 'affected'");
  assert.notEqual(otherMode, source);
  assert.throws(() => generatePullRequest(otherMode), /sets CI_PLAN_MODE to something the pull request checks do not know/);
  assert.throws(() => generatePullRequest(source.replace('  python:\n', '  python-packages:\n')), /has no python job for the pull request checks/);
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
