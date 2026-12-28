// Release CI gate (SFNS-121 D8, SFNS-124): a tag publishes only when its commit has a completed, successful CI run on
// that exact SHA. The publish workflows run it right after the release owner gate, before anything is installed,
// built or packed; a channel-only dispatch republishes nothing and skips it.
//
//   node scripts/assert-release-ci.mjs <40-hex release commit> [--root <checkout whose manifests apply>]
//
// The manifests come from --root (in the publish workflows, the tag checkout), defaulting to this script's checkout.
// The running repository comes from GITHUB_REPOSITORY and selects the CI to require. On public it is the `ci` section
// of superfunctions.owners.json, defaulting to the GitHub Actions workflow .github/workflows/ci.yml; only push runs
// count, because a pull_request run tests a merge commit and a workflow_dispatch run may plan no package jobs. Every
// counted run on the commit must have succeeded, and there must be at least one. A successful ci.yml run counts only if
// it ran the package jobs: a push to dev whose files a pull request already tested skips them (scripts/dev-ci-scope.mjs)
// unless it changes a package version or a pyproject.toml; re-running all its jobs runs them. The GitHub API is read with GITHUB_TOKEN (or
// GH_TOKEN) at GITHUB_API_URL.
//
// Until January 1, 2027 (owner decision, Orca item 1099), public also accepts a Depot CI run in place of the GitHub
// Actions run, when the tag checkout's manifest has a `ci.depot` section (see releaseDepotCi in owners.mjs) and the
// publish workflow passes a Depot organization token as DEPOT_RELEASE_CI_TOKEN. The gate reads that run from Depot's
// API as that organization, never from GitHub check runs: the run must be a push of a listed ref (the release tag
// push, refs/tags/*-v*.*.*), of .depot/workflows/<file>, on exactly the release commit, finished, with every job
// finished and every listed job present; a re-run of that workflow counts as the same push run. A tag can name any
// commit, so the gate also asks GitHub that the release commit is on dev, as a GitHub push run of dev implies. A Depot
// run that failed or was cancelled refuses the release like a failed GitHub run (one cancelled before any job started
// tested nothing and does not count), and any Depot or GitHub API error refuses it. Without the token, after `until`,
// or without the section, only the GitHub Actions run counts, as before. The section comes from the tag commit, so
// removing it on dev affects only later commits; deleting the DEPOT_RELEASE_CI_TOKEN secret switches this off for every
// release at once.
//
// On next, CI runs on Depot and the synced GitHub Actions CI skips every job. A Depot check run carries no trigger
// event, and GitHub puts every run of one app on a commit into one check suite, so nothing GitHub reports shows that a
// green Depot check came from a full push run of the tagged commit rather than a dispatched or pull request run that
// may test nothing. Until SFNS-160 shows an invocation-level Depot signal, next refuses every CI-gated tag as unproven,
// whatever its manifest's `ci` section says (owner decision, 2026-11-21).

import { realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RELEASE_CI, REPO_ROOT, loadOwners } from './owners.mjs';
import { PUBLISHING_REPOSITORIES, parseGateArgs, releaseRepoKind } from './assert-release-owner.mjs';

const PER_PAGE = 100;
/**
 * Workflow run events that test the commit itself with the planned package jobs: a pull_request run tests a merge of
 * it into the base, and a workflow_dispatch run of a commit already on dev plans an empty diff.
 */
export const TESTED_COMMIT_EVENTS = Object.freeze(['push']);
/** The ci.yml job every full run runs and a reduced dev push skips. Runs from before Dec 23, 2026 do not have it. */
export const FULL_RUN_JOB = 'JavaScript packages';
const FULL_RUN_JOB_SINCE = Date.parse('2026-12-23T00:00:00Z');
const MAX_PAGES = 10;
export const DEPOT_API = 'https://api.depot.dev';
const DEPOT_CI_SERVICE = 'depot.ci.v1.CIService';
const DEPOT_TIMEOUT_MS = 30_000;
/** Depot workflow and job states that are still going; every other state but `finished` is a failure. */
const DEPOT_PENDING_STATES = Object.freeze(['queued', 'waiting', 'pending', 'running', 'starting']);
/** The branch a release commit must be on for its Depot CI run to count, as a GitHub push run of dev shows. */
export const RELEASE_BRANCH = 'dev';

export class ReleaseCiError extends Error {
  /**
   * @param {'invalid-commit' | 'missing-config' | 'unproven' | 'missing-token' | 'api-error' | 'missing' | 'in-progress' | 'failed'} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ReleaseCiError';
    this.code = code;
    this.details = details;
  }
}

/** Human description of a release CI requirement. */
export function describeCi(ci) {
  return `GitHub Actions workflow .github/workflows/${ci.name} (push run)`;
}

/**
 * A workflow run's file, without the `@<ref>` suffix GitHub may report (".github/workflows/ci.yml@main" or
 * "...@refs/heads/main"); workflow file names never contain "@".
 * @param {unknown} runPath
 */
export function workflowFile(runPath) {
  if (typeof runPath !== 'string') return runPath;
  const at = runPath.indexOf('@');
  return at === -1 ? runPath : runPath.slice(0, at);
}

/**
 * The CI a repository requires: on public its manifest's `ci` workflow or .github/workflows/ci.yml. next refuses:
 * no Depot result can yet be tied to a full push run of the tagged commit (see the header).
 * @param {'public' | 'next'} repo
 * @param {ReturnType<typeof loadOwners>} owners
 */
export function releaseCiFor(repo, owners) {
  if (repo === 'public') {
    const ci = owners.publicManifest.ci ?? DEFAULT_RELEASE_CI;
    if (ci.kind === 'workflow') return ci;
    throw new ReleaseCiError(
      'missing-config',
      `Refusing to publish from ${PUBLISHING_REPOSITORIES.public}: superfunctions.owners.json names a check run from app ${JSON.stringify(ci.app)} in its "ci" section; public releases require a GitHub Actions workflow ({"ci": {"workflow": "<file>"}}).`,
    );
  }
  throw new ReleaseCiError(
    'unproven',
    `Refusing to publish from ${PUBLISHING_REPOSITORIES.next}: its CI is unproven. CI there runs on Depot, the synced GitHub Actions CI skips every job, and nothing GitHub reports shows that a green Depot check run came from a full push run of the tagged commit rather than a dispatched or pull request run that may test nothing. Every CI-gated next tag is refused, whatever the "ci" section of superfunctions.owners.next.json says, until SFNS-160 shows an invocation-level Depot signal; a channel_only dispatch skips this check.`,
  );
}

/**
 * Decides the gate from runs already fetched. A workflow run counts only when its file (without an `@<ref>` suffix) is
 * the configured workflow and its event tested the commit itself (push). It must also have the release commit as its
 * head SHA. At least one run must count, and every counted run must be completed with
 * conclusion "success": a failure on the commit is not outvoted by another run.
 * @param {{ sha: string, ci: { kind: string, name: string, app: string | null }, runs: { name?: string, path?: string, event?: string, headSha?: string, status?: string, conclusion?: string | null, url?: string }[] }} input
 */
export function evaluateCiRuns({ sha, ci, runs }) {
  const { named, onCommit, ofWorkflow, pending, unsuccessful, what } = classifyCiRuns({ sha, ci, runs });
  if (pending.length > 0) {
    throw new ReleaseCiError(
      'in-progress',
      `Refusing to publish: ${what} on ${sha} has not completed (${pending.map(run => run.status ?? 'unknown').join(', ')}). Dispatch the publish workflow again after it succeeds.`,
      { sha },
    );
  }
  if (unsuccessful.length > 0) throw githubFailure({ sha, what, unsuccessful });
  if (onCommit.length > 0) {
    const urls = onCommit.map(run => run.url).filter(Boolean);
    return { run: onCommit[0], message: `${what} succeeded on ${sha}${urls.length > 0 ? ` (${urls.join(', ')})` : ''}.` };
  }
  const notes = [];
  const partial = named.filter(run => run.headSha === sha && run.partial);
  const elsewhere = named.filter(run => run.headSha !== sha);
  if (elsewhere.length > 0) notes.push(`${elsewhere.length} matching run(s) belong to other commits`);
  if (partial.length > 0) notes.push(`${partial.map(run => run.url).join(', ')} ran without the package jobs: re-run all its jobs`);
  const otherEvents = ofWorkflow.filter(run => run.headSha === sha && !TESTED_COMMIT_EVENTS.includes(run.event));
  if (otherEvents.length > 0) notes.push(`${otherEvents.length} ${[...new Set(otherEvents.map(run => run.event))].join('/')} run(s) on it are not push runs`);
  const why = notes.length > 0 ? ` (${notes.join('; ')}, so they do not count)` : '';
  throw new ReleaseCiError('missing', `Refusing to publish: no ${what} ran on ${sha}${why}. A tag publishes only a commit that passed CI.`, { sha });
}

/** The configured workflow's push runs on the release commit, split by state. */
function classifyCiRuns({ sha, ci, runs }) {
  const file = `.github/workflows/${ci.name}`;
  const ofWorkflow = runs.filter(run => workflowFile(run.path) === file);
  const named = ofWorkflow.filter(run => TESTED_COMMIT_EVENTS.includes(run.event));
  const onCommit = named.filter(run => run.headSha === sha && !run.partial);
  const pending = onCommit.filter(run => run.status !== 'completed');
  const completed = onCommit.filter(run => run.status === 'completed');
  const unsuccessful = completed.filter(run => run.conclusion !== 'success');
  return { named, onCommit, ofWorkflow, pending, unsuccessful, succeeded: completed.filter(run => run.conclusion === 'success'), what: describeCi(ci) };
}

function githubFailure({ sha, what, unsuccessful }) {
  return new ReleaseCiError(
    'failed',
    `Refusing to publish: ${what} on ${sha} concluded ${unsuccessful.map(run => `${run.conclusion ?? 'without a conclusion'}${run.url ? ` (${run.url})` : ''}`).join(', ')}, not success.`,
    { sha },
  );
}

/**
 * Whether a manifest's Depot CI section applies now, and why not when it doesn't.
 * @param {{ depot?: { until: string } }} ci
 * @param {{ token?: string, now?: Date }} options
 * @returns {{ depot: object | null, note: string }}
 */
export function activeDepotCi(ci, { token, now = new Date() }) {
  const depot = ci.depot;
  if (!depot) return { depot: null, note: '' };
  if (!(now.getTime() < Date.parse(depot.until))) return { depot: null, note: ` Depot CI runs were not read: the manifest's ci.depot ended at ${depot.until}.` };
  if (!token) return { depot: null, note: ' Depot CI runs were not read: DEPOT_RELEASE_CI_TOKEN is not set.' };
  return { depot, note: '' };
}

const depotUrl = (org, workflowId) => `https://depot.dev/orgs/${encodeURIComponent(org)}/workflows/${encodeURIComponent(workflowId)}`;
const describeDepot = depot => `Depot CI workflow .depot/workflows/${depot.workflow} (push of ${depot.refs.join(' or ')})`;
/** Depot names a workflow by its file under .depot/workflows; accept the repository-relative path as the same file. */
const isDepotWorkflow = (value, depot) => value === depot.workflow || value === `.depot/workflows/${depot.workflow}`;

/** Whether a ref matches a manifest ref pattern, in which `*` matches any characters but "/". */
export function refMatches(pattern, ref) {
  const source = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  return new RegExp(`^${source}$`).test(ref);
}

/**
 * Whether the release commit is on `branch` in GitHub: comparing it with the branch must show the branch at it or
 * ahead of it, with the commit as the merge base.
 */
export async function fetchOnBranch({ sha, branch, repository, token, apiBase = 'https://api.github.com', fetchImpl = fetch }) {
  const url = `${apiBase.replace(/\/+$/, '')}/repos/${repository}/compare/${sha}...${encodeURIComponent(branch)}?per_page=1`;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
    });
  } catch (error) {
    throw new ReleaseCiError('api-error', `Refusing to publish: could not compare ${sha} with ${branch}: ${error.message}`, { url });
  }
  if (!response.ok) throw new ReleaseCiError('api-error', `Refusing to publish: GitHub returned ${response.status} for ${url}`, { url, status: response.status });
  const body = await response.json();
  const status = body?.status;
  if (!['ahead', 'identical', 'behind', 'diverged'].includes(status)) {
    throw new ReleaseCiError('api-error', `Refusing to publish: GitHub's comparison of ${sha} with ${branch} has status ${JSON.stringify(status)}`, { url });
  }
  return (status === 'ahead' || status === 'identical') && body?.merge_base_commit?.sha === sha;
}

/** One Depot CI API call (Connect JSON), as organization `org`. */
async function depotCall({ method, body, depot, token, apiBase = DEPOT_API, fetchImpl = fetch }) {
  const url = `${apiBase.replace(/\/+$/, '')}/${DEPOT_CI_SERVICE}/${method}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        authorization: `Bearer ${token}`,
        'x-depot-org': depot.org,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DEPOT_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ReleaseCiError('api-error', `Refusing to publish: could not read Depot CI (${method}): ${error.message}`, { url });
  }
  if (!response.ok) throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI returned ${response.status} for ${method}`, { url, status: response.status });
  try {
    return await response.json();
  } catch (error) {
    throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI's ${method} answer is not JSON: ${error.message}`, { url });
  }
}

const text = value => (typeof value === 'string' ? value : '');

/** Depot CI run states, all asked for: ListRuns returns only running and queued runs unless told otherwise. */
const DEPOT_RUN_STATES = Object.freeze(['queued', 'running', 'finished', 'failed', 'cancelled']);
/** The most pages of ListRuns read; a release commit with more push runs than that refuses. */
const DEPOT_MAX_RUN_PAGES = 10;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A list field: Connect JSON leaves out an empty list, so absent is empty; anything else that is not a list, null included, refuses. */
function listField(answer, field, method) {
  if (!Object.hasOwn(answer, field)) return [];
  const value = answer[field];
  if (!Array.isArray(value)) throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI's ${method} answer has no ${field} list`);
  return value;
}

/**
 * Reads every Depot CI workflow of the configured file in a push run of the release commit, each in full
 * (GetWorkflow). Runs are found with ListRuns, which matches the commit against a run's sha or headSha (Depot leaves
 * headSha empty for triggers without one) and pages; each run's workflows come from GetRunStatus. A run or workflow is
 * set aside only when a field it reports shows another repository, commit or workflow file; anything else is read in
 * full, and its detail must match exactly, so a failed run is never missed for a missing field.
 */
export async function fetchDepotWorkflows({ sha, depot, repository, token, apiBase, fetchImpl }) {
  const call = (method, body) => depotCall({ method, body, depot, token, apiBase, fetchImpl });
  const shows = (value, matches) => value !== '' && !matches(value);
  const runs = [];
  let pageToken = '';
  for (let page = 1; ; page += 1) {
    if (page > DEPOT_MAX_RUN_PAGES) {
      throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI lists more than ${DEPOT_MAX_RUN_PAGES} pages of push runs for ${sha}, so the gate cannot read them all.`);
    }
    const answer = await call('ListRuns', { pageSize: 100, repo: repository, sha, trigger: 'push', status: [...DEPOT_RUN_STATES], pageToken });
    if (!isObject(answer)) throw new ReleaseCiError('api-error', "Refusing to publish: Depot CI's ListRuns answer is not an object");
    runs.push(...listField(answer, 'runs', 'ListRuns'));
    // Paging ends only on an absent or empty token; a token of another type could hide later pages.
    if (answer.nextPageToken !== undefined && typeof answer.nextPageToken !== 'string') {
      throw new ReleaseCiError('api-error', "Refusing to publish: Depot CI's ListRuns answer has a nextPageToken that is not a string");
    }
    pageToken = answer.nextPageToken ?? '';
    if (!pageToken) break;
  }
  const workflows = [];
  const seenRuns = new Set();
  for (const run of runs) {
    if (isObject(run) && (shows(text(run.repo), value => value === repository) || shows(text(run.sha), value => value === sha))) continue;
    const runId = text(run?.runId);
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI listed a run with id ${JSON.stringify(runId)}`);
    if (seenRuns.has(runId)) continue;
    seenRuns.add(runId);
    const status = await call('GetRunStatus', { runId });
    if (!isObject(status) || text(status.orgId) !== depot.org || text(status.runId) !== runId) {
      throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI's status of run ${runId} is not that run in organization ${depot.org}.`);
    }
    const runWorkflows = listField(status, 'workflows', 'GetRunStatus');
    // A run that did not finish cleanly but lists no workflow to read could hide the failure: refuse it.
    if (runWorkflows.length === 0 && text(status.status) !== 'finished') {
      throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI run ${runId} is ${JSON.stringify(text(status.status))} but lists no workflows to read.`);
    }
    for (const listed of runWorkflows) {
      if (isObject(listed) && shows(text(listed.workflowPath), value => isDepotWorkflow(value, depot))) continue;
      const id = text(listed?.workflowId);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI listed a workflow with id ${JSON.stringify(id)} in run ${runId}`);
      const detail = await call('GetWorkflow', { workflowId: id });
      if (!isObject(detail) || !isDepotWorkflow(text(detail.workflowPath), depot)) {
        throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI workflow ${id} reports workflowPath ${JSON.stringify(text(detail?.workflowPath))}, not ${JSON.stringify(depot.workflow)}.`);
      }
      // The detail must be this run's workflow, in the configured organization and repository, executing the release
      // commit (sha); headSha, when Depot reports one, must be that commit too.
      const want = [['orgId', depot.org], ['workflowId', id], ['runId', runId], ['repo', repository], ['sha', sha]];
      if (text(run?.trigger) !== '') want.push(['trigger', text(run.trigger)]);
      if (text(run?.ref) !== '') want.push(['ref', text(run.ref)]);
      for (const [field, value] of want) {
        if (text(detail[field]) !== value) {
          throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI workflow ${id} reports ${field} ${JSON.stringify(text(detail[field]))}, not ${JSON.stringify(value)}.`);
        }
      }
      if (text(detail.trigger) === '') throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI workflow ${id} reports no trigger.`);
      if (text(detail.headSha) !== '' && text(detail.headSha) !== sha) {
        throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI workflow ${id} reports headSha ${JSON.stringify(text(detail.headSha))}, not ${JSON.stringify(sha)}.`);
      }
      // Depot reports the pushed ref of a push run; without a well-formed one the run cannot be placed, so it refuses.
      if (text(detail.trigger) === 'push' && !/^refs\/(heads|tags)\/[^\s]+$/.test(text(detail.ref))) {
        throw new ReleaseCiError('api-error', `Refusing to publish: Depot CI workflow ${id} reports ref ${JSON.stringify(text(detail.ref))}, not a branch or tag ref.`);
      }
      workflows.push(detail);
    }
  }
  return workflows;
}

/**
 * Decides one Depot CI workflow (a GetWorkflow answer) already known to be of the configured file, repository and
 * release commit. Only a push of a configured ref whose commit is also the release commit counts. It then `failed`
 * when it, its latest execution or any job failed, was cancelled or is in a state the gate does not know; `pending`
 * while any of those is still going; `success` when all finished and every configured job id is there; and otherwise
 * (a skipped job, such as a later release tag's run that runs only Plan, or a missing job) it does not count.
 * @returns {{ state: 'success' | 'failed' | 'pending' | 'not-counted', url: string, why: string }}
 */
export function evaluateDepotWorkflow({ sha, depot, workflow }) {
  const url = depotUrl(depot.org, text(workflow.workflowId));
  const trigger = text(workflow.trigger);
  const ref = text(workflow.ref);
  if (trigger !== 'push') return { state: 'not-counted', url, why: `started by ${trigger || 'an unknown trigger'}, not a push` };
  if (!depot.refs.some(pattern => refMatches(pattern, ref))) return { state: 'not-counted', url, why: `a push of ${ref || 'an unknown ref'}` };
  if (text(workflow.sha) !== sha) return { state: 'not-counted', url, why: `its run's commit is ${text(workflow.sha) || 'unknown'}` };
  // Connect JSON leaves out an empty list; a field that is there but not a list is malformed and refuses.
  if (workflow.executions !== undefined && !Array.isArray(workflow.executions)) return { state: 'failed', url, why: 'its executions are malformed' };
  if (workflow.jobs !== undefined && !Array.isArray(workflow.jobs)) return { state: 'failed', url, why: 'its jobs are malformed' };
  const executions = workflow.executions ?? [];
  const numbers = executions.map(execution => execution?.execution);
  // The whole history, 1 to n: a gap could hide an earlier failure whose veto still holds.
  const sorted = [...numbers].sort((a, b) => a - b);
  if (!sorted.every((number, index) => number === index + 1)) {
    return { state: 'failed', url, why: 'its executions are not numbered 1, 2, ... without gaps or repeats' };
  }
  const latest = executions.reduce((last, execution) => (execution.execution > (last?.execution ?? 0) ? execution : last), null);
  const jobs = workflow.jobs ?? [];
  const states = [['workflow', text(workflow.workflowStatus)], ['latest execution', text(latest?.status)]];
  for (const job of jobs) states.push([`job ${text(job?.jobKey) || '(unnamed)'}`, text(job?.status)]);
  const known = ['finished', 'skipped', ...DEPOT_PENDING_STATES];
  const listStates = list => list.map(([what, state]) => `${what} ${state || 'has no state'}`).join(', ');
  // A newer push of the same commit replaces a run still waiting for the one in progress: no job of it ever started.
  // Only a run that is cancelled throughout, with no execution or job showing a start (a start time, an attempt or an
  // attempts field that is not a list), is that; anything else keeps the cancellation's veto.
  const started =
    executions.some(execution => text(execution?.startedAt) !== '') ||
    jobs.some(job => text(job?.startedAt) !== '' || (job?.attempts !== undefined && (!Array.isArray(job.attempts) || job.attempts.length > 0)));
  const cancelledThroughout =
    text(workflow.workflowStatus) === 'cancelled' &&
    executions.every(execution => text(execution?.status) === 'cancelled') &&
    jobs.every(job => ['cancelled', 'skipped'].includes(text(job?.status)));
  if (cancelledThroughout && !started) return { state: 'not-counted', url, why: 'it was cancelled before any job started' };
  // Only a job may be skipped; a skipped workflow or execution is a state the gate does not expect.
  const bad = states.filter(([what, state], index) => !known.includes(state) || (state === 'skipped' && index < 2));
  if (bad.length > 0) return { state: 'failed', url, why: listStates(bad) };
  // An earlier execution that did not finish keeps its veto until the latest execution runs every job successfully: a
  // re-run still going, or one that skipped or lacks a job, cannot clear it.
  const earlierFailure = executions.filter(execution => execution !== latest && text(execution?.status) !== 'finished');
  const pending = states.filter(([, state]) => DEPOT_PENDING_STATES.includes(state));
  if (pending.length > 0) {
    if (earlierFailure.length > 0) {
      return { state: 'failed', url, why: `an earlier execution ended ${earlierFailure.map(execution => text(execution?.status) || 'without a state').join(', ')} and the re-run has not finished (${listStates(pending)})` };
    }
    return { state: 'pending', url, why: listStates(pending) };
  }
  const skipped = states.filter(([, state]) => state === 'skipped');
  if (skipped.length > 0) {
    if (earlierFailure.length > 0) {
      return { state: 'failed', url, why: `an earlier execution ended ${earlierFailure.map(execution => text(execution?.status) || 'without a state').join(', ')} and the latest did not run every job (${listStates(skipped)})` };
    }
    return { state: 'not-counted', url, why: `it did not run every job (${listStates(skipped)})` };
  }
  const prefix = `${depot.workflow}:`;
  const missing = depot.jobs.filter(id => !jobs.some(job => text(job?.jobKey) === `${prefix}${id}` || text(job?.jobKey).startsWith(`${prefix}${id}:`)));
  if (missing.length > 0) return { state: earlierFailure.length > 0 ? 'failed' : 'not-counted', url, why: `it has no ${missing.join(', ')} job` };
  return { state: 'success', url, why: '' };
}

/**
 * Decides the gate from GitHub runs and, when the manifest's Depot CI section applies, Depot CI workflows. A failure
 * from either is not outvoted. A successful Depot CI push run passes even while the GitHub run still waits; otherwise
 * the GitHub runs decide as in evaluateCiRuns.
 */
export function evaluateReleaseCi({ sha, ci, runs, depot = null, depotWorkflows = [], onBranch = false, note = '' }) {
  if (!depot) {
    try {
      return evaluateCiRuns({ sha, ci, runs });
    } catch (error) {
      if (error instanceof ReleaseCiError && note) error.message += note;
      throw error;
    }
  }
  const github = classifyCiRuns({ sha, ci, runs });
  const decided = depotWorkflows.map(workflow => evaluateDepotWorkflow({ sha, depot, workflow }));
  const what = describeDepot(depot);
  const failed = decided.filter(result => result.state === 'failed');
  if (github.unsuccessful.length > 0) throw githubFailure({ sha, what: github.what, unsuccessful: github.unsuccessful });
  if (failed.length > 0) {
    throw new ReleaseCiError(
      'failed',
      `Refusing to publish: ${what} on ${sha} did not succeed: ${failed.map(result => `${result.why} (${result.url})`).join('; ')}.`,
      { sha },
    );
  }
  const passed = onBranch ? decided.filter(result => result.state === 'success') : [];
  if (!onBranch) {
    for (const result of decided.filter(result => result.state === 'success')) {
      result.state = 'not-counted';
      result.why = `it passed, but ${sha} is not on ${RELEASE_BRANCH}`;
    }
  }
  if (passed.length > 0) {
    const waiting = github.pending.length > 0 ? `; ${github.what} is still ${github.pending.map(run => run.status ?? 'unknown').join(', ')}` : '';
    return { run: passed[0], message: `${what} succeeded on ${sha} (${passed.map(result => result.url).join(', ')})${waiting}.` };
  }
  const pendingDepot = decided.filter(result => result.state === 'pending');
  const others = decided.filter(result => result.state === 'not-counted');
  const depotNote =
    (pendingDepot.length > 0 ? ` ${what} has not finished (${pendingDepot.map(result => `${result.why}, ${result.url}`).join('; ')}).` : '') +
    (others.length > 0 ? ` Depot CI runs that do not count: ${others.map(result => `${result.why} (${result.url})`).join('; ')}.` : '') +
    (decided.length === 0 ? ` No ${what} ran on ${sha}.` : '');
  try {
    return evaluateCiRuns({ sha, ci, runs });
  } catch (error) {
    if (!(error instanceof ReleaseCiError)) throw error;
    if (pendingDepot.length > 0 && error.code === 'missing') {
      throw new ReleaseCiError('in-progress', `Refusing to publish: ${what} on ${sha} has not completed and no GitHub run counts.${depotNote} Dispatch the publish workflow again after it succeeds.`, { sha });
    }
    error.message += depotNote;
    throw error;
  }
}

function apiUrl(base, repository, ci, sha, page) {
  const root = `${base.replace(/\/+$/, '')}/repos/${repository}`;
  const query = new URLSearchParams({ per_page: String(PER_PAGE), page: String(page), head_sha: sha });
  return `${root}/actions/workflows/${encodeURIComponent(ci.name)}/runs?${query}`;
}

const normalize = run => ({ id: run?.id, attempt: run?.run_attempt, name: run?.name, path: run?.path, event: run?.event, headSha: run?.head_sha, status: run?.status, conclusion: run?.conclusion, url: run?.html_url, createdAt: run?.created_at });

/** Reads every page of the configured workflow's runs for the release commit. */
export async function fetchCiRuns({ sha, ci, repository, token, apiBase = 'https://api.github.com', fetchImpl = fetch }) {
  const runs = [];
  const ids = new Set();
  const field = 'workflow_runs';
  // The largest total_count any page advertised: a later page that drops it does not shrink the results owed.
  let advertised = null;
  // Whether the previous page promised another (a Link rel="next" or an unmet total): an empty answer then is truncation.
  let owed = false;
  const incomplete = (url, why) =>
    new ReleaseCiError('api-error', `Refusing to publish: GitHub's results for ${url} ${why}, so the gate cannot read them all. Dispatch the workflow again.`, { url });
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = apiUrl(apiBase, repository, ci, sha, page);
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      });
    } catch (error) {
      throw new ReleaseCiError('api-error', `Refusing to publish: could not read ${describeCi(ci)} results for ${sha}: ${error.message}`, { url });
    }
    if (!response.ok) {
      throw new ReleaseCiError('api-error', `Refusing to publish: GitHub returned ${response.status} for ${url}`, { url, status: response.status });
    }
    const body = await response.json();
    const items = body?.[field];
    if (!Array.isArray(items)) throw new ReleaseCiError('api-error', `Refusing to publish: GitHub's response for ${url} has no ${field} list`, { url });
    if (items.length === 0 && owed) throw incomplete(url, `end early (${runs.length} of ${advertised ?? 'more'})`);
    for (const item of items) {
      // Offset paging shifts when a run is added mid-read: a repeated id means a result may have been skipped.
      if (item?.id !== undefined && ids.has(item.id)) throw incomplete(url, `repeat result ${item.id} (they changed while paging)`);
      if (item?.id !== undefined) ids.add(item.id);
      runs.push(normalize(item));
    }
    if (Number.isInteger(body.total_count)) advertised = Math.max(advertised ?? 0, body.total_count);
    // More results remain while the Link header offers a next page or an advertised total exceeds what was read;
    // without either signal, a full page may still have a successor.
    const linked = /\brel="next"/.test(response.headers?.get?.('link') ?? '');
    owed = linked || (advertised !== null ? runs.length < advertised : items.length === PER_PAGE);
    if (!owed) return runs;
    if (items.length === 0) throw incomplete(url, `end early (${runs.length} of ${advertised ?? 'more'})`);
  }
  // A failure on a page that was never read must not be missed: refuse rather than decide on part of the results.
  throw new ReleaseCiError(
    'api-error',
    `Refusing to publish: ${describeCi(ci)} has more than ${PER_PAGE * MAX_PAGES} results for ${sha}, so the gate cannot read them all.`,
    { sha },
  );
}

/**
 * Marks the successful ci.yml push runs on the release commit whose package jobs did not succeed as `partial`. Any other
 * configured workflow has no reduced form. An unreadable or incomplete job list refuses, and a list without that job
 * counts only for a run from before the job existed.
 */
export async function markPartialRuns({ sha, ci, runs, repository, token, apiBase = 'https://api.github.com', fetchImpl = fetch }) {
  if (ci.name !== DEFAULT_RELEASE_CI.name) return runs;
  const { onCommit, pending, unsuccessful } = classifyCiRuns({ sha, ci, runs });
  // One run that has not succeeded already refuses or waits, whatever the others ran.
  if (pending.length > 0 || unsuccessful.length > 0) return runs;
  return Promise.all(runs.map(async run => {
    if (!onCommit.includes(run)) return run;
    // The jobs of the attempt whose conclusion was read: a re-run may have started since.
    const url = `${apiBase.replace(/\/+$/, '')}/repos/${repository}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=${PER_PAGE}`;
    let body;
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      });
      if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
      body = await response.json();
    } catch (error) {
      throw new ReleaseCiError('api-error', `Refusing to publish: could not read the jobs of ${run.url}: ${error.message}`, { url });
    }
    if (!Array.isArray(body?.jobs) || body.jobs.length === 0 || body.jobs.length !== body.total_count) {
      throw new ReleaseCiError('api-error', `Refusing to publish: GitHub's response for ${url} has no complete jobs list`, { url });
    }
    const packages = body.jobs.filter(job => job?.name === FULL_RUN_JOB);
    const full = packages.length > 0 ? packages.every(job => job.conclusion === 'success') : Date.parse(run.createdAt) < FULL_RUN_JOB_SINCE;
    return { ...run, partial: !full };
  }));
}

/**
 * Refuses a release commit without a completed, successful CI run on that SHA.
 * @param {{ sha: string, repository: string | undefined, token: string | undefined, apiBase?: string, root?: string, fetchImpl?: typeof fetch }} input
 */
export async function assertReleaseCi({ sha, repository, token, apiBase, root = REPO_ROOT, fetchImpl, depotToken, depotApiBase, now }) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new ReleaseCiError('invalid-commit', `Expected the release commit as a full 40-character SHA, not ${JSON.stringify(sha ?? '')}`, { sha });
  }
  const repo = releaseRepoKind(repository);
  const ci = releaseCiFor(repo, loadOwners({ root }));
  if (!token) throw new ReleaseCiError('missing-token', 'Refusing to publish: GITHUB_TOKEN is required to read CI results for the release commit.');
  const from = { sha, ci, repository: PUBLISHING_REPOSITORIES[repo], token, apiBase, fetchImpl };
  const runs = await markPartialRuns({ ...from, runs: await fetchCiRuns(from) });
  const { depot, note } = activeDepotCi(ci, { token: depotToken, now });
  const depotWorkflows = depot
    ? await fetchDepotWorkflows({ sha, depot, repository: PUBLISHING_REPOSITORIES[repo], token: depotToken, apiBase: depotApiBase, fetchImpl })
    : [];
  const onBranch = depotWorkflows.length > 0
    ? await fetchOnBranch({ sha, branch: RELEASE_BRANCH, repository: PUBLISHING_REPOSITORIES[repo], token, apiBase, fetchImpl })
    : false;
  return { ci, ...evaluateReleaseCi({ sha, ci, runs, depot, depotWorkflows, onBranch, note }) };
}

// realpath: a symlinked path to this file (such as macOS's /var -> /private/var) must still run the gate, never skip it.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { positionals, root } = parseGateArgs(process.argv.slice(2));
    if (positionals.length !== 1) throw new Error('Usage: assert-release-ci.mjs <release commit> [--root <dir>]');
    const result = await assertReleaseCi({
      sha: positionals[0],
      root,
      repository: process.env.GITHUB_REPOSITORY,
      token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
      apiBase: process.env.GITHUB_API_URL || undefined,
      depotToken: process.env.DEPOT_RELEASE_CI_TOKEN || undefined,
      depotApiBase: process.env.DEPOT_API_URL || undefined,
    });
    console.log(result.message);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
