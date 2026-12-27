// Decides how much CI a push to dev runs (ci.yml's Plan job): every job, or only the ones a merge can leave without a
// finished result on the pull request (DevFn, McpFn, Public boundary, Release scripts).
//
//   node scripts/dev-ci-scope.mjs     writes reduced=true|false to GITHUB_OUTPUT and says why
//
// A push is reduced only when all of these hold; anything else, any error included, runs every job:
//
// - the checks the dev ruleset requires (Plan, JavaScript, Python) passed on exactly these files: on the pushed commit
//   itself (a merge queue tests the commit it lands), all three from Depot CI or all three from GitHub Actions, or, from
//   Depot CI only, on the head of the pull request it merged, with the same tree. ci.yml reports the same names for a
//   pull request into next or main, so its results on a head do not say what was tested;
// - it changes no version in a package.json and no pyproject.toml: the release CI gate (assert-release-ci.mjs) needs the
//   package jobs on a commit that releases;
// - it is the run's first attempt: re-running a run is how a commit gets the full CI by hand.
//
// Those checks test the packages a pull request changes and their dependents, so a problem the package selection misses
// now shows in the nightly full run instead of right after the merge. ci.yml calls this only while the repository
// variable CI_DEV_SKIP_TESTED is true.

import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const REQUIRED_CHECKS = Object.freeze(['Pull request CI / Plan', 'Pull request CI / JavaScript', 'Pull request CI / Python']);
/** The GitHub App that reports them from Depot CI (Depot Code Access). */
export const CHECKS_APP_ID = 219785;
/** GitHub Actions, where ci.yml reports the same checks without the workflow's name. */
export const ACTIONS_APP_ID = 15368;
const DEPOT = { app: CHECKS_APP_ID, names: REQUIRED_CHECKS };
const ACTIONS = { app: ACTIONS_APP_ID, names: REQUIRED_CHECKS.map(name => name.replace('Pull request CI / ', '')) };
const TIMEOUT_MS = 20_000;

const full = why => ({ reduced: false, why });

/** The manifests a release could come from that differ between two commits: a package.json's version, any pyproject.toml. */
export function changedVersions({ before, sha, git }) {
  const version = (commit, file) => JSON.parse(git('show', `${commit}:${file}`)).version;
  const fields = git('diff', '--name-status', '--no-renames', '-z', before, sha, '--', ':(glob)**/package.json', ':(glob)**/pyproject.toml').split('\0');
  const changed = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, file] = [fields[i], fields[i + 1]];
    if (status === 'D') continue;
    if (file.endsWith('pyproject.toml') || version(sha, file) !== (status === 'A' ? undefined : version(before, file))) changed.push(file);
  }
  return changed;
}

/** A commit's first parent, read from the commit itself: Plan's depth-1 fetch of dev hides the parents of dev's tip. */
const firstParent = (git, sha) => /^parent ([0-9a-f]{40})$/m.exec(git('cat-file', 'commit', sha).split('\n\n')[0])?.[1];

/** Why the required checks of a commit do not all count as passed from one provider; null when they do. */
function unproven(checkRuns, { app, names }) {
  for (const name of names) {
    const runs = checkRuns.filter(run => run.name === name && run.app?.id === app);
    if (runs.length === 0) return `${name} did not report`;
    const other = runs.find(run => run.status !== 'completed' || run.conclusion !== 'success');
    if (other) return `${name} is ${other.conclusion ?? other.status}`;
  }
  return null;
}

/**
 * @param {{ event: string, ref: string, attempt: string, before: string, sha: string, runId?: string, git: (...args: string[]) => string, api: (path: string) => Promise<any> }} input
 *   api reads a path under the repository from GitHub's REST API. runId is this push's own workflow run, whose Plan is still
 *   running under the name of a required check.
 * @returns {Promise<{ reduced: boolean, why: string }>}
 */
export async function decideScope({ event, ref, attempt, before, sha, runId, git, api }) {
  if (event !== 'push' || ref !== 'refs/heads/dev') return full('only a push to dev can be reduced');
  if (attempt !== '1') return full('a re-run always runs every job');
  if (!/^[0-9a-f]{40}$/.test(before ?? '') || /^0+$/.test(before)) return full('the push names no previous commit');
  const raised = changedVersions({ before, sha, git });
  if (raised.length > 0) return full(`it changes a version or a Python manifest (${raised.slice(0, 3).join(', ')}${raised.length > 3 ? ', …' : ''})`);

  const checksOf = async (commit, providers) => {
    let first;
    for (const provider of providers) {
      const { total_count: total, check_runs: runs } = await api(`commits/${commit}/check-runs?app_id=${provider.app}&filter=latest&per_page=100`);
      if (!Array.isArray(runs) || total !== runs.length) throw new Error(`cannot read every check of ${commit}`);
      const why = unproven(runs.filter(run => !runId || !run.details_url?.includes(`/actions/runs/${runId}/`)), provider);
      if (why === null) return null;
      first ??= why;
    }
    return first;
  };
  const own = await checksOf(sha, [DEPOT, ACTIONS]);
  if (own === null) return { reduced: true, why: 'the required checks passed on this commit' };

  const pulls = await api(`commits/${sha}/pulls?per_page=100`);
  const pull = pulls.find(candidate => candidate.merge_commit_sha === sha && candidate.merged_at && candidate.base?.ref === 'dev');
  if (!pull) return full('no pull request merged as this commit');
  // One push can bring more than its last commit: every commit but the merged one must come from this pull request.
  if (firstParent(git, sha) !== before) return full(`the push holds more than pull request #${pull.number}`);
  const head = pull.head.sha;
  const tree = (await api(`git/commits/${head}`)).tree?.sha;
  if (tree !== git('rev-parse', `${sha}^{tree}`).trim()) return full(`its files differ from the head of pull request #${pull.number}`);
  const why = await checksOf(head, [DEPOT]);
  if (why !== null) return full(`${why} on pull request #${pull.number}`);
  return { reduced: true, why: `the required checks passed on the same files in pull request #${pull.number}` };
}

async function main() {
  const { GITHUB_API_URL = 'https://api.github.com', GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const api = async path => {
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(GITHUB_TOKEN ? { authorization: `Bearer ${GITHUB_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
    return response.json();
  };
  let result;
  try {
    result = await decideScope({
      event: process.env.GITHUB_EVENT_NAME,
      ref: process.env.GITHUB_REF,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      before: process.env.BEFORE,
      sha: process.env.GITHUB_SHA,
      runId: process.env.GITHUB_RUN_ID,
      git,
      api,
    });
  } catch (error) {
    result = full(`the decision failed: ${error.message}`);
  }
  console.log(`${result.reduced ? 'Only the jobs without a finished pull request result' : 'Every job'}: ${result.why}.`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `reduced=${result.reduced}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
