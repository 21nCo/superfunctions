// Generates the two Depot CI workflows that run ci.yml's jobs: the release CI (TARGET, below) and the checks the dev
// ruleset requires on pull requests (PULL_REQUEST_TARGET, described at pullRequestHeader).
//
// Release CI on Depot CI (temporary, until January 1, 2027; owner decision on Orca item 1099).
//
// .depot/workflows/ci.yml is generated from .github/workflows/ci.yml, so a release commit gets the same jobs on Depot CI
// that a push to dev gets on GitHub Actions, without waiting for GitHub-hosted runners. Depot CI runs it on each
// release tag push; the release CI gate (scripts/assert-release-ci.mjs) accepts its result, read through Depot's API,
// while superfunctions.owners.json has a `ci.depot` section.
//
//   node scripts/depot-release-ci.mjs generate   rewrites both Depot workflows from .github/workflows/ci.yml
//   node scripts/depot-release-ci.mjs check      fails when either differs, or when ci.depot.jobs is not the release
//                                                workflow's job list (ci.yml's Plan job runs it)
//   node scripts/depot-release-ci.mjs decide     the Depot workflow's Plan step: writes run=true|false to GITHUB_OUTPUT
//
// The generated release workflow differs from ci.yml only in these ways: it runs on release tag pushes alone, one run per
// commit at a time; it drops the pull-request-only job; every job runs on a Depot runner of the size listed in RUNNERS;
// it drops the cross-run Turbo and npm/pip caches (a push run replays no cached task anyway, and setup-node's cache
// cannot reach Depot CI's cache service) and Plan's shallow branch refresh (see DROPPED_STEPS); every job after Plan
// runs only when Plan decides this tag push runs the release CI (`decide`); and a last job, Release CI passed, saves a
// marker for the commit once every job passed, so a later release tag of the same commit runs only Plan. ci.yml's
// top level must stay what this port reproduces (TOP_LEVEL): generate refuses anything else.

import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, loadOwners } from './owners.mjs';

export const SOURCE = '.github/workflows/ci.yml';
export const TARGET = '.depot/workflows/ci.yml';
export const PULL_REQUEST_TARGET = '.depot/workflows/pull-request-ci.yml';

/** Depot runner per job: the vCPUs of the GitHub-hosted runner the job uses on a dev push, 2 for the small jobs. */
export const RUNNERS = Object.freeze({
  plan: 'depot-ubuntu-24.04',
  javascript: 'depot-ubuntu-24.04-4',
  'javascript-result': 'depot-ubuntu-24.04',
  devfn: 'depot-ubuntu-24.04-4',
  'mcpfn-node20': 'depot-ubuntu-24.04',
  'public-boundary': 'depot-ubuntu-24.04',
  'release-scripts': 'depot-ubuntu-24.04',
  python: 'depot-ubuntu-24.04',
  'python-result': 'depot-ubuntu-24.04',
  mcpfn: 'depot-ubuntu-24.04-4',
  'mcpfn-node18-cjs': 'depot-ubuntu-24.04',
});

/**
 * The ci.yml jobs behind the required pull request checks, and their Depot runners. JavaScript uses 4 vCPUs: Depot CI
 * bills 8 vCPUs at twice the rate, which the monthly minutes, shared with agents' checks, do not cover.
 */
export const PULL_REQUEST_RUNNERS = Object.freeze({
  plan: 'depot-ubuntu-24.04',
  javascript: 'depot-ubuntu-24.04-4',
  'javascript-result': 'depot-ubuntu-24.04',
  python: 'depot-ubuntu-24.04',
  'python-result': 'depot-ubuntu-24.04',
});
/** The jobs that report the required names. */
const REQUIRED_JOBS = Object.freeze(['plan', 'javascript-result', 'python-result']);

/** Jobs a push never runs; generate checks that each still runs only on pull requests. */
export const DROPPED_JOBS = Object.freeze(['uifn-version-bump']);
const PULL_REQUEST_ONLY = Object.freeze({
  'uifn-version-bump': "    if: github.repository == '21nCo/superfunctions' && (github.event_name == 'pull_request' && github.base_ref == 'dev')",
});

/**
 * Steps of the cross-run Turbo cache, which a push run never replays from, and Plan's shallow refresh of dev, next and
 * main: the checkout already has their full history, and a depth-1 fetch of a dev that has moved past the tagged commit
 * would cut the history `git merge-base HEAD origin/dev` needs (a tag push has no `before` commit to diff from).
 */
const DROPPED_STEPS = Object.freeze([
  'Refresh common target branches',
  'Turbo cache key',
  'Restore Turbo cache',
  'Set the restored Turbo cache aside',
  'Record the Turbo task hashes and the restored cache',
  'Merge and prune the Turbo cache',
  'Save Turbo cache',
]);

/** Release tag pushes that run the workflow, as Depot CI trigger globs and as the gate's ref patterns. */
export const TAG_GLOBS = Object.freeze(['*-v*.*.*', 'python-*-v*']);

/** ci.yml's top-level keys, each replaced here by the Depot workflow's own; any other key would be lost, so it refuses. */
const TOP_LEVEL = Object.freeze(['name', 'on', 'permissions', 'concurrency', 'jobs']);
const PERMISSIONS = 'permissions:\n  contents: read';

/** The marker job and its cache key; Plan looks the key up, so a commit whose release CI passed runs it once. */
export const PASSED_JOB = 'release-ci-passed';
const PASSED_KEY = 'depot-release-ci-passed-${{ github.sha }}';
// Plan only looks the key up (lookup-only): restoring would extract an archive any run in the organization could have
// saved under it into Plan's runner. The cache keys on this exact path string.
const PASSED_PATH = '/tmp/depot-release-ci-passed';
const CACHE_RESTORE = 'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0';
const CACHE_SAVE = 'actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0';

const REPO_GUARD = "github.repository == '21nCo/superfunctions'";
/**
 * Depot CI turns on a remote Turbo cache that every Depot CI run in the organization shares (a job's log shows
 * "Remote caching enabled"). A release job must build and test on the release commit, never replay another run's
 * outputs, so every generated job reads and writes only its local cache, as ci.yml's JavaScript job already does.
 */
const LOCAL_TURBO = 'TURBO_CACHE: local:rw';
const RUN_GUARD = "needs.plan.outputs.depot_run == 'true'";

/** A pull request whose required checks run on Depot CI. */
const ON_DEPOT = "vars.CI_PR_CHECKS_ON_DEPOT == 'true' && github.base_ref == 'dev' && github.event.pull_request.head.repo.full_name == github.repository";
/** ci.yml's condition for leaving the required checks to Depot CI alone: its Depot copies carry none of it. */
const GITHUB_STANDBY = "vars.CI_PR_CHECKS_ON_GITHUB != 'true' && vars.CI_PR_CHECKS_ON_DEPOT == 'true' && (github.event_name == 'merge_group' || (github.base_ref == 'dev' && github.event.pull_request.head.repo.full_name == github.repository))";
const GITHUB_QUEUE_EVENT = "github.event_name == 'merge_group'";
const GITHUB_PLAN_MODE = `(github.event_name == 'pull_request' || ${GITHUB_QUEUE_EVENT})`;
/** A merge queue's group: a branch GitHub builds in this repository from pull requests whose required checks passed. */
const QUEUED = "vars.CI_PR_CHECKS_ON_DEPOT == 'true' && github.event_name == 'merge_group'";
const PR_IN_SCOPE = `(github.event_name == 'workflow_dispatch' || ${QUEUED} || ${ON_DEPOT})`;

const HEADER = `# Generated by scripts/depot-release-ci.mjs from .github/workflows/ci.yml: do not edit. After changing ci.yml, run
# \`node scripts/depot-release-ci.mjs generate\` (the Plan job fails while the two differ).
#
# Temporary, until January 1, 2027 (Orca item 1099): CI on Depot CI for release commits, so a release does not wait
# for GitHub-hosted runners. It runs on release tag pushes, one run per commit at a time. Once a run of a commit passes
# every job, its last job saves a marker, and later release tags of that commit run only Plan. While
# superfunctions.owners.json has a ci.depot section (and until its end time), the release CI gate
# (scripts/assert-release-ci.mjs) accepts a successful run, read from Depot's API. Removing that section stops the jobs
# here for commits made after it; deleting the DEPOT_RELEASE_CI_TOKEN secret stops the gate reading Depot at once.

name: CI

on:
  push:
    tags:
${TAG_GLOBS.map(glob => `      - '${glob}'`).join('\n')}

permissions:
  contents: read

# A newer tag push of the same commit waits for the running one, then finds its marker.
concurrency:
  group: release-ci-\${{ github.sha }}
  cancel-in-progress: false

`;

/** A required check's job name. Only an event in scope gets the name the ruleset requires. */
const requiredName = name => `    name: \${{ ${PR_IN_SCOPE} && '${name}' || '${name} (not run)' }}`;

const pullRequestHeader = `# Generated by scripts/depot-release-ci.mjs from .github/workflows/ci.yml: do not edit. After changing ci.yml, run
# \`node scripts/depot-release-ci.mjs generate\` (the Plan job fails while the two differ).
#
# The checks the dev ruleset requires: "Pull request CI / Plan", "Pull request CI / JavaScript" and "Pull request CI /
# Python", reported by the GitHub App Depot Code Access. They run ci.yml's jobs, with its package selection, on Depot CI
# while the variable CI_PR_CHECKS_ON_DEPOT is true, both here (depot ci vars) and in the GitHub repository, where it stops
# ci.yml's copies unless CI_PR_CHECKS_ON_GITHUB is true there. It must run nothing, and report nothing under a required
# name, for any other event:
#
# - A fork's pull request runs no job here; ci.yml still runs its checks on GitHub. To merge it, a maintainer opens a
#   pull request from a branch of this repository.
# - An edit starts no run: even a run that skips every job would replace this commit's results. So a pull request
#   retargeted into dev has no results, and cannot merge, until its next push.
# - A merge queue on dev tests each queued pull request on top of the ones ahead of it (merge_group), with the packages
#   that pull request changes. It needs the same three names on the group's commit, or nothing in the queue ever merges.
#   Without a queue the event never happens.
# - \`depot ci run\` (event "api") can carry a local patch, so it runs no job. \`depot ci dispatch\` tests exactly the pushed
#   ref, with the full plan.
#
# Depot reports a skipped job under its plain name, or under its job key when the name is an expression, and GitHub
# counts a skipped check as passed. So each required name is an expression, on a job that runs whenever the event is in
# scope: Plan and the two result jobs, which fail unless Plan succeeded and every selected check passed.

name: Pull request CI

on:
  pull_request:
    branches: [dev]
    types: [opened, synchronize, reopened]
  merge_group:
    types: [checks_requested]
  workflow_dispatch:

permissions:
  contents: read

# A newer push cancels the older run.
concurrency:
  group: pull-request-ci-\${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

`;

const PLAN_STEP = `      # A run of this commit that passed every job saved this marker (the Release CI passed job). Only its presence is
      # read, never its contents. Without the cache service the lookup fails open: this run tests the commit again.
      - name: Look for an earlier passing release CI run of this commit
        id: passed
        continue-on-error: true
        uses: ${CACHE_RESTORE}
        with:
          path: ${PASSED_PATH}
          key: ${PASSED_KEY}
          lookup-only: true

      # scripts/depot-release-ci.mjs decide: run=true only while superfunctions.owners.json has ci.depot, before its end
      # time, on a release tag push, unless a run of this commit passed; a re-run always runs every job.
      - name: Decide whether this tag push runs the release CI
        id: depot
        env:
          PASSED_BEFORE: \${{ steps.passed.outputs.cache-hit }}
        run: node scripts/depot-release-ci.mjs decide

`;

/** The last job: every job of the run passed, so later release tags of this commit need not run them again. */
const passedJob = jobs => `  ${PASSED_JOB}:
    name: Release CI passed
    needs: [${jobs.join(', ')}]
    if: ${REPO_GUARD} && ${RUN_GUARD}
    runs-on: ${RUNNERS.plan}
    env:
      ${LOCAL_TURBO}
    steps:
      - name: Mark this commit's release CI as passed
        run: echo "\${GITHUB_RUN_ID}" > ${PASSED_PATH}

      - name: Save the marker
        continue-on-error: true
        uses: ${CACHE_SAVE}
        with:
          path: ${PASSED_PATH}
          key: ${PASSED_KEY}
`;

class GenerateError extends Error {}

const indentOf = line => line.length - line.trimStart().length;

/** Refuses a ci.yml top level this port does not reproduce: a key other than TOP_LEVEL, or other permissions. */
function checkTopLevel(lines) {
  // Every unindented line is a comment or one of TOP_LEVEL written plainly: a quoted or spaced key could hide another.
  for (const line of lines) {
    if (line === '' || /^\s/.test(line) || line.startsWith('#')) continue;
    const key = /^([a-z]+):(?: |$)/.exec(line);
    if (!key || !TOP_LEVEL.includes(key[1])) {
      throw new GenerateError(`${SOURCE} has a top-level line the Depot workflow does not reproduce: ${line} (see TOP_LEVEL in scripts/depot-release-ci.mjs)`);
    }
  }
  // The whole permissions mapping, across blank and comment lines, up to the next top-level line.
  const at = lines.indexOf('permissions:');
  const block = [];
  for (const line of at === -1 ? [] : lines.slice(at + 1)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) break;
    block.push(line);
  }
  if (at === -1 || ['permissions:', ...block].join('\n') !== PERMISSIONS) {
    throw new GenerateError(`${SOURCE} permissions must be "contents: read" for the Depot workflow to match`);
  }
}

/**
 * Splits the `jobs:` block into its jobs, each with the comment lines directly above it.
 * @returns {{ head: string[], jobs: { id: string, lines: string[] }[] }}
 */
function splitJobs(lines) {
  const start = lines.indexOf('jobs:');
  if (start === -1) throw new GenerateError(`${SOURCE} has no top-level jobs: line`);
  const jobs = [];
  let pending = [];
  for (const line of lines.slice(start + 1)) {
    const key = /^ {2}([A-Za-z0-9_-]+):$/.exec(line);
    if (key) {
      jobs.push({ id: key[1], lines: [...pending, line] });
      pending = [];
    } else if (/^ {2}#/.test(line) || line.trim() === '') {
      pending.push(line);
    } else {
      if (jobs.length === 0 || (line.trim() !== '' && indentOf(line) < 4)) throw new GenerateError(`unexpected line in ${SOURCE} jobs: ${line}`);
      jobs.at(-1).lines.push(...pending, line);
      pending = [];
    }
  }
  if (jobs.length > 0) jobs.at(-1).lines.push(...pending);
  return { head: lines.slice(0, start), jobs };
}

/**
 * The SHA-256 of each dropped step's text (`<job>/<step name>`), so a change to a dropped step (a check added to it,
 * say) fails generation until the port is reviewed and this list updated: the drift check alone could not see it.
 */
export const DROPPED_STEP_HASHES = Object.freeze({
  'plan/Refresh common target branches': 'd14078a70d1bbd736abeab88b900c5e060df797a68ea4b167592a954ebd8da3e',
  'javascript/Turbo cache key': '07383bc4f66fbf3599ee7c2b354d7083db4a77a8be863001c84239511f87d4e5',
  'javascript/Restore Turbo cache': '05e5d4748a90bc0542388da4b59579431c49f7636f20cd89f5f952699668ae63',
  'javascript/Set the restored Turbo cache aside': '7aace89b8adaa8880dbdc95a28e121a08de73d973823c7d4134dd104ba01f1c9',
  'javascript/Record the Turbo task hashes and the restored cache': 'e4401d070446aee0b60f8d1fff06e29f3731a721f29e9a1d3509bd985f25092d',
  'javascript/Merge and prune the Turbo cache': '51a4dccdd2da4781f149058233f517e0a2375ff62030c047f35f80e359e75f52',
  'javascript/Save Turbo cache': '516148809ae64b0b37050b42553fb3e689230c50039adf7c399910fce7ebb0bf',
  'devfn/Turbo cache key': '7c3d6a3fb9337a258aca9709a99c6760a9ad1aae04a7ac44fdc6485b250bccbf',
  'devfn/Restore Turbo cache': '63d1abaac5d137b64d3b219ed2a01ab914b3856fd0524c3c1e2ed40af6d06801',
  'devfn/Set the restored Turbo cache aside': '7aace89b8adaa8880dbdc95a28e121a08de73d973823c7d4134dd104ba01f1c9',
  'devfn/Record the Turbo task hashes and the restored cache': '3a0741ee8598aaf719d9c1ba9a67d373323a912654943d60712dcbb9ae7e4ebd',
  'devfn/Merge and prune the Turbo cache': '51a4dccdd2da4781f149058233f517e0a2375ff62030c047f35f80e359e75f52',
  'devfn/Save Turbo cache': '516148809ae64b0b37050b42553fb3e689230c50039adf7c399910fce7ebb0bf',
});

const stepHash = text => createHash('sha256').update(text).digest('hex');

/** The Turbo cache bookkeeping line in a kept check step, which never changes the step's result. */
const RECORD_LINE = /^ {10}node scripts\/turbo-cache-merge\.mjs --record (build|typecheck|test|lint) --steps-dir "\$RUNNER_TEMP\/turbo-steps" \|\| true$/;

/** Drops the named steps of a job, with the comment lines directly above each, and records what it dropped. */
function dropSteps(lines, jobId, dropped) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const step = /^ {6}- name: (.+)$/.exec(lines[i]);
    if (step && DROPPED_STEPS.includes(step[1])) {
      while (out.length > 0 && /^ {6}#/.test(out.at(-1))) out.pop();
      const start = i;
      i += 1;
      while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > 6)) i += 1;
      dropped.push({ key: `${jobId}/${step[1]}`, text: lines.slice(start, i).join('\n').replace(/\n+$/, '') });
      // Keep one blank line between the steps around the dropped one.
      if (out.at(-1)?.trim() !== '') out.push('');
      i -= 1;
      continue;
    }
    out.push(lines[i]);
  }
  return out;
}

/** Drops setup-node and setup-python cache settings (with a block scalar's lines). */
function dropCaches(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^ {10}cache(-dependency-path)?:/.test(lines[i])) {
      const indent = indentOf(lines[i]);
      // A comment directly above explains the cache setting.
      while (out.length > 0 && /^\s*#/.test(out.at(-1)) && indentOf(out.at(-1)) === indent) out.pop();
      while (i + 1 < lines.length && lines[i + 1].trim() !== '' && indentOf(lines[i + 1]) > indent) i += 1;
      continue;
    }
    // Only the exact bookkeeping line of a kept check step goes; any other mention of the cache merge (a command added
    // to that line, say) would be lost silently, so it refuses.
    if (RECORD_LINE.test(lines[i])) continue;
    if (lines[i].includes('turbo-cache-merge.mjs') && !/^\s*#/.test(lines[i])) {
      throw new GenerateError(`${SOURCE} line is not one the Depot port knows how to drop: ${lines[i].trim()}`);
    }
    out.push(lines[i]);
  }
  return out;
}

/**
 * Undoes what ci.yml's Plan does for a dev push that was already tested (its scope step, scripts/dev-ci-scope.mjs):
 * neither Depot workflow runs on a push to dev, so their Plan is the one without it.
 */
function withoutDevScope(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === '      - name: Decide whether this push was already tested') {
      while (/^ {6}#/.test(out.at(-1))) out.pop();
      while (i + 1 < lines.length && (lines[i + 1].trim() === '' || indentOf(lines[i + 1]) > 6)) i += 1;
      continue;
    }
    out.push(lines[i].replace("steps.scope.outputs.reduced != 'true' && ", '')
      .replace(`(github.event_name == 'pull_request' || ${GITHUB_QUEUE_EVENT} || steps.scope.outputs.reduced == 'true')`, GITHUB_PLAN_MODE));
  }
  const left = out.find(line => /steps\.scope|CI_DEV_SKIP_TESTED/.test(line) && !/^\s*#/.test(line));
  if (left) throw new GenerateError(`${SOURCE} has a line about already tested pushes the port does not know: ${left.trim()}`);
  return out;
}

/** Removes GitHub-only routing from jobs the Depot workflows run on their own events. */
function withoutOnDepot(lines, id) {
  const out = [];
  for (const line of lines) {
    if (line === `      SELECT_ONLY: \${{ ${GITHUB_STANDBY} }}`) {
      if (out.at(-1) === '    env:') out.pop();
      continue;
    }
    if (line === "        if: env.SELECT_ONLY != 'true'") continue;
    const name = /^ {4}name: \$\{\{ (.+) && '[^']+' \|\| '([^']+)' \}\}$/.exec(line);
    out.push(name?.[1] === GITHUB_STANDBY ? `    name: ${name[2]}` : line
      .replace(` && (github.event_name != 'merge_group' || !(${GITHUB_STANDBY}))`, '')
      .replace(` && !(${GITHUB_STANDBY})`, '')
      .replace(/^( {4}if: .*?) && \(github\.event_name != 'merge_group'(?: && (\(.+\)))?\)$/, (_, guard, rest) => guard + (rest ? ` && ${rest}` : '')));
  }
  const left = out.find(line => /CI_PR_CHECKS_ON_DEPOT|CI_PR_CHECKS_ON_GITHUB|SELECT_ONLY/.test(line) && !/^\s*#/.test(line));
  if (left) throw new GenerateError(`${SOURCE} job ${id} has a line about Depot CI pull requests the port does not know: ${left.trim()}`);
  return out;
}

/** Drops the job-level shell that ci.yml sets for Latchkey runners; any other job defaults refuse. */
function withoutLatchkeyShell(lines, id) {
  const at = lines.indexOf('    defaults:');
  if (at === -1) return lines;
  if (lines[at + 1] !== '      run:' || lines[at + 2] !== '        shell: /usr/bin/bash -e {0}' || indentOf(lines[at + 3] ?? '') > 4) {
    throw new GenerateError(`${SOURCE} job ${id} has defaults the Depot port does not know`);
  }
  let start = at;
  while (/^ {4}#/.test(lines[start - 1])) start -= 1;
  return [...lines.slice(0, start), ...lines.slice(at + 3)];
}

function portJob({ id, lines }, dropped, pullRequest) {
  const runner = (pullRequest ? PULL_REQUEST_RUNNERS : RUNNERS)[id];
  if (!runner) throw new GenerateError(`${SOURCE} job ${id} has no Depot runner in RUNNERS (scripts/depot-release-ci.mjs)`);
  let out = dropCaches(dropSteps(withoutOnDepot(withoutDevScope(withoutLatchkeyShell(lines, id)), id), id, dropped));
  const runsOn = out.filter(line => /^ {4}runs-on:/.test(line));
  if (runsOn.length !== 1) throw new GenerateError(`${SOURCE} job ${id} needs exactly one runs-on line`);
  // The comments on ci.yml's runner choice (directly above runs-on, or after it) describe GitHub-hosted runners.
  const ported = [];
  for (const line of out) {
    if (/^ {4}runs-on:/.test(line)) {
      while (ported.length > 0 && /^ {4}#/.test(ported.at(-1))) ported.pop();
      ported.push(`    runs-on: ${runner}`);
    } else {
      ported.push(line);
    }
  }
  out = ported;
  // Every job gets TURBO_CACHE=local:rw (see LOCAL_TURBO): added to its env, or as its env before steps.
  const envAt = out.findIndex(line => line === '    env:');
  if (envAt !== -1) {
    const entries = [];
    for (let at = envAt + 1; at < out.length && (out[at].trim() === '' || indentOf(out[at]) > 4); at += 1) {
      if (/^ {6}TURBO_CACHE:/.test(out[at])) entries.push(at);
    }
    if (entries.length > 1 || (entries.length === 1 && out[entries[0]] !== `      ${LOCAL_TURBO}`)) {
      throw new GenerateError(`${SOURCE} job ${id} sets TURBO_CACHE to something other than local:rw`);
    }
    if (entries.length === 0) out.splice(envAt + 1, 0, `      ${LOCAL_TURBO}`);
  } else {
    const stepsAt = out.findIndex(line => line === '    steps:');
    if (stepsAt === -1) throw new GenerateError(`${SOURCE} job ${id} has no steps`);
    out.splice(stepsAt, 0, '    env:', `      ${LOCAL_TURBO}`);
  }
  checkLocalTurbo(id, out);
  const ifIndex = out.findIndex(line => /^ {4}if:/.test(line));
  const guard = ifIndex === -1 ? null : /^ {4}if: (.+)$/.exec(out[ifIndex])[1];
  if (!guard || !(guard === REPO_GUARD || guard.startsWith(`${REPO_GUARD} && (`))) {
    throw new GenerateError(`${SOURCE} job ${id} must have a one-line if: starting with the repository guard`);
  }
  if (pullRequest) {
    out[ifIndex] = `    if: ${REPO_GUARD} && ${PR_IN_SCOPE}${guard.slice(REPO_GUARD.length)}`;
    if (REQUIRED_JOBS.includes(id)) {
      const nameAt = out.findIndex(line => /^ {4}name: /.test(line));
      out[nameAt] = requiredName(out[nameAt].slice('    name: '.length));
    }
    if (id === 'plan') {
      if (!out.includes(`          CI_PLAN_MODE: \${{ ${GITHUB_PLAN_MODE} && 'affected' || 'full' }}`)) {
        throw new GenerateError(`${SOURCE} job plan sets CI_PLAN_MODE to something the pull request checks do not know`);
      }
    }
    if (id === 'javascript') {
      const concurrency = out.findIndex(line => /^ {10}TEST_CONCURRENCY: /.test(line));
      if (concurrency === -1) throw new GenerateError(`${SOURCE} job javascript sets no TEST_CONCURRENCY`);
      out[concurrency] = '          TEST_CONCURRENCY: 2';
    }
    return out;
  }
  if (id === 'plan') {
    const mode = out.findIndex(line => /^\s+CI_PLAN_MODE: /.test(line));
    if (mode === -1) throw new GenerateError(`${SOURCE} job plan sets no CI_PLAN_MODE`);
    out[mode] = out[mode].replace(/^(\s+CI_PLAN_MODE:) .+$/, '$1 full');
    const outputs = out.findIndex(line => line === '    outputs:');
    if (outputs === -1) throw new GenerateError(`${SOURCE} job plan has no outputs`);
    out.splice(outputs + 1, 0, '      depot_run: ${{ steps.depot.outputs.run }}');
    const build = out.findIndex(line => line === '      - name: Build CI plan');
    if (build === -1) throw new GenerateError(`${SOURCE} job plan has no "Build CI plan" step`);
    let at = build;
    while (/^ {6}#/.test(out[at - 1])) at -= 1;
    out.splice(at, 0, ...PLAN_STEP.split('\n').slice(0, -1));
    return out;
  }
  const rest = guard === REPO_GUARD ? '' : guard.slice(REPO_GUARD.length);
  out[ifIndex] = `    if: ${REPO_GUARD} && ${RUN_GUARD}${rest}`;
  const needs = out.findIndex(line => /^ {4}needs:/.test(line));
  if (needs === -1) {
    out.splice(ifIndex, 0, '    needs: plan');
  } else if (!/^ {4}needs: (plan|\[plan(, [A-Za-z0-9_-]+)*\])$/.test(out[needs])) {
    throw new GenerateError(`${SOURCE} job ${id} has needs: that does not start with plan: ${out[needs]}`);
  }
  return out;
}

/**
 * Refuses a kept line that could turn the shared remote cache back on despite the job's TURBO_CACHE=local:rw: a Turbo
 * --cache flag with anything but a local-only value (the flag takes precedence over the variable), Turbo's remote-only
 * flags and variables, or a second TURBO_CACHE (a step's env overrides the job's).
 */
function checkLocalTurbo(id, lines) {
  let turboCache = 0;
  for (const line of lines) {
    if (/^\s*#/.test(line)) continue;
    if (/\bTURBO_CACHE\b/.test(line)) turboCache += 1;
    for (const match of line.matchAll(/--cache(?![-\w])(?:=|\s+)?(\S*)/g)) {
      if (!/^["']?local:(r|w|rw)["']?$/.test(match[1])) {
        throw new GenerateError(`${SOURCE} job ${id} passes Turbo a cache setting the Depot port cannot keep local-only: ${line.trim()}`);
      }
    }
    if (/--remote-only|--remote-cache-read-only|TURBO_REMOTE_ONLY|TURBO_REMOTE_CACHE_READ_ONLY|TURBO_PREFLIGHT/.test(line)) {
      throw new GenerateError(`${SOURCE} job ${id} configures Turbo remote caching: ${line.trim()}`);
    }
  }
  if (turboCache !== 1) throw new GenerateError(`${SOURCE} job ${id} must set TURBO_CACHE only in its job env (found ${turboCache})`);
}

/** Refuses dropped steps that differ from the reviewed ones in DROPPED_STEP_HASHES, or a reviewed step that is gone. */
function checkDroppedSteps(dropped, expected = DROPPED_STEP_HASHES) {
  const seen = new Map();
  for (const step of dropped) {
    if (seen.has(step.key)) throw new GenerateError(`${SOURCE} has two steps ${step.key}: the Depot port drops steps by name, so names must be unique`);
    seen.set(step.key, stepHash(step.text));
  }
  for (const [key, hash] of seen) {
    if (expected[key] !== hash) {
      throw new GenerateError(`${SOURCE} step ${key} changed since the Depot port dropped it: review it, then update DROPPED_STEP_HASHES (${hash})`);
    }
  }
  for (const key of Object.keys(expected)) {
    if (!seen.has(key)) throw new GenerateError(`${SOURCE} no longer has step ${key}: review the Depot port, then update DROPPED_STEP_HASHES`);
  }
}

const joinJobs = lines => lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '');

function readJobs(source) {
  const lines = source.replace(/\n$/, '').split('\n');
  checkTopLevel(lines.slice(0, lines.indexOf('jobs:') === -1 ? lines.length : lines.indexOf('jobs:')));
  return splitJobs(lines).jobs;
}

/** The text of the Depot workflow for the required pull request checks. */
export function generatePullRequest(source) {
  const ids = Object.keys(PULL_REQUEST_RUNNERS);
  const jobs = readJobs(source).filter(job => ids.includes(job.id));
  const missing = ids.filter(id => !jobs.some(job => job.id === id));
  if (missing.length > 0) throw new GenerateError(`${SOURCE} has no ${missing.join(', ')} job for the pull request checks`);
  const dropped = [];
  const body = joinJobs(jobs.flatMap(job => portJob(job, dropped, true)));
  checkDroppedSteps(dropped, Object.fromEntries(Object.entries(DROPPED_STEP_HASHES).filter(([key]) => ids.includes(key.split('/')[0]))));
  return `${pullRequestHeader}jobs:\n${body}\n`;
}

/** The release workflow text for a ci.yml text, and its job ids. */
export function generate(source) {
  const jobs = readJobs(source);
  for (const job of jobs.filter(job => DROPPED_JOBS.includes(job.id))) {
    // The exact known condition: any edit to it needs a look at whether the job now runs on pushes.
    if (!job.lines.includes(PULL_REQUEST_ONLY[job.id])) {
      throw new GenerateError(`${SOURCE} job ${job.id} no longer runs only on pull requests, so the Depot workflow cannot drop it`);
    }
  }
  const kept = jobs.filter(job => !DROPPED_JOBS.includes(job.id));
  const missing = DROPPED_JOBS.filter(id => !jobs.some(job => job.id === id));
  if (missing.length > 0) throw new GenerateError(`${SOURCE} has no ${missing.join(', ')} job to drop`);
  if (kept.some(job => job.id === PASSED_JOB)) throw new GenerateError(`${SOURCE} has a job named ${PASSED_JOB}, the Depot workflow's own`);
  const dropped = [];
  const body = joinJobs(kept.flatMap(job => portJob(job, dropped, false)));
  checkDroppedSteps(dropped);
  const ids = kept.map(job => job.id);
  return { text: `${HEADER}jobs:\n${body}\n\n${passedJob(ids)}`, jobs: ids };
}

/** Problems that keep the checkout's Depot workflow and manifest from matching ci.yml; empty when they match. */
export function check(root = REPO_ROOT) {
  const problems = [];
  const source = readFileSync(path.join(root, SOURCE), 'utf8');
  const { text, jobs } = generate(source);
  for (const [target, expected] of [[TARGET, text], [PULL_REQUEST_TARGET, generatePullRequest(source)]]) {
    let current = null;
    try {
      current = readFileSync(path.join(root, target), 'utf8');
    } catch (error) {
      problems.push(`${target} cannot be read (${error.code ?? error.message})`);
    }
    if (current !== null && current !== expected) problems.push(`${target} is not generated from ${SOURCE}: run node scripts/depot-release-ci.mjs generate`);
  }
  const depot = loadOwners({ root }).publicManifest.ci?.depot;
  if (depot) {
    const listed = [...depot.jobs].sort();
    if (JSON.stringify(listed) !== JSON.stringify([...jobs].sort())) {
      problems.push(`superfunctions.owners.json ci.depot.jobs (${listed.join(', ')}) must list the jobs of ${TARGET} (${[...jobs].sort().join(', ')})`);
    }
    const wanted = TAG_GLOBS.map(glob => `refs/tags/${glob}`);
    if (JSON.stringify([...depot.refs].sort()) !== JSON.stringify([...wanted].sort())) {
      problems.push(`superfunctions.owners.json ci.depot.refs must be ${JSON.stringify(wanted)}, the tags ${TARGET} runs on`);
    }
    if (depot.workflow !== path.basename(TARGET)) problems.push(`superfunctions.owners.json ci.depot.workflow must be ${path.basename(TARGET)}`);
  }
  return problems;
}

const globRegExp = glob => new RegExp(`^${glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);

/**
 * Whether this push runs the release CI, and why: ci.depot is present and has not ended, the ref is a release tag, and
 * no run of this commit passed yet (the Release CI passed job's marker). A re-run (attempt 2 or later) always runs every
 * job: it may be re-running a failure, or the very run that saved the marker, and its latest execution is what counts.
 * @param {{ depot: { until: string } | null | undefined, ref: string, passedBefore: boolean, attempt: string, now?: Date }} input
 */
export function decide({ depot, ref, passedBefore, attempt, now = new Date() }) {
  if (!depot) return { run: false, why: 'superfunctions.owners.json has no ci.depot section' };
  if (!(now.getTime() < Date.parse(depot.until))) return { run: false, why: `ci.depot ended at ${depot.until}` };
  const tag = ref.startsWith('refs/tags/') ? ref.slice('refs/tags/'.length) : null;
  if (!tag || !TAG_GLOBS.some(glob => globRegExp(glob).test(tag))) return { run: false, why: `${ref || 'this ref'} is not a release tag push` };
  const rerun = /^\d+$/.test(attempt ?? '') && Number(attempt) > 1;
  if (passedBefore && !rerun) return { run: false, why: 'a run of this commit already passed the release CI' };
  return { run: true, why: `release tag ${tag} runs the release CI` };
}

function runDecide() {
  const depot = loadOwners({ root: REPO_ROOT }).publicManifest.ci?.depot ?? null;
  const result = decide({
    depot,
    ref: process.env.GITHUB_REF ?? '',
    passedBefore: process.env.PASSED_BEFORE === 'true',
    attempt: process.env.GITHUB_RUN_ATTEMPT ?? '',
  });
  console.log(`${result.run ? 'Running' : 'Not running'} the release CI: ${result.why}.`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${result.run}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2];
    if (command === 'generate') {
      const source = readFileSync(path.join(REPO_ROOT, SOURCE), 'utf8');
      writeFileSync(path.join(REPO_ROOT, TARGET), generate(source).text);
      writeFileSync(path.join(REPO_ROOT, PULL_REQUEST_TARGET), generatePullRequest(source));
    } else if (command === 'check') {
      const problems = check();
      for (const problem of problems) console.error(problem);
      if (problems.length > 0) process.exitCode = 1;
    } else if (command === 'decide') {
      runDecide();
    } else {
      throw new Error('Usage: depot-release-ci.mjs generate | check | decide');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
