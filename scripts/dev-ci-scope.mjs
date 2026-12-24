// Decides how much CI a push to dev runs (ci.yml's Plan job): every job, or only the ones a merge can leave without a
// finished result on the pull request (DevFn, McpFn, Public boundary, Release scripts).
//
//   node scripts/dev-ci-scope.mjs     writes reduced=true|false to GITHUB_OUTPUT and says why
//
// A push is reduced only when all of these hold; anything else, any error included, runs every job:
//
// - the checks the dev ruleset requires (Plan, JavaScript, Python) passed on exactly these files: on the pushed commit
//   itself (a merge queue tests the commit it lands), or on the head of the pull request it merged, with the same tree;
// - it raises no package version: the release CI gate (assert-release-ci.mjs) needs the package jobs on that commit;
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
/** The GitHub App the dev ruleset takes those checks from (Depot Code Access). */
export const CHECKS_APP_ID = 219785;
const TIMEOUT_MS = 20_000;

const full = why => ({ reduced: false, why });

const version = (file, text) => {
  if (text === null) return null;
  if (file.endsWith('package.json')) return JSON.parse(text).version ?? null;
  return /^version\s*=\s*["']([^"']+)["']/m.exec(text)?.[1] ?? null;
};

/** The manifests whose version differs between two commits: raised, added or edited in any way. */
export function changedVersions({ before, sha, git }) {
  const show = (commit, file) => {
    try {
      return git('show', `${commit}:${file}`);
    } catch {
      return null;
    }
  };
  const files = git('diff', '--name-only', '--no-renames', '-z', before, sha, '--', ':(glob)**/package.json', ':(glob)**/pyproject.toml');
  return files.split('\0').filter(Boolean).filter(file => {
    const next = version(file, show(sha, file));
    return next !== null && next !== version(file, show(before, file));
  });
}

/** Why the required checks of a commit do not all count as passed; null when they do. */
function unproven(checkRuns) {
  for (const name of REQUIRED_CHECKS) {
    const runs = checkRuns.filter(run => run.name === name && run.app?.id === CHECKS_APP_ID);
    if (runs.length === 0) return `${name} did not report`;
    const other = runs.find(run => run.status !== 'completed' || run.conclusion !== 'success');
    if (other) return `${name} is ${other.conclusion ?? other.status}`;
  }
  return null;
}

/**
 * @param {{ event: string, ref: string, attempt: string, before: string, sha: string, git: (...args: string[]) => string, api: (path: string) => Promise<any> }} input
 *   api reads a path under the repository from GitHub's REST API.
 * @returns {Promise<{ reduced: boolean, why: string }>}
 */
export async function decideScope({ event, ref, attempt, before, sha, git, api }) {
  if (event !== 'push' || ref !== 'refs/heads/dev') return full('only a push to dev can be reduced');
  if (attempt !== '1') return full('a re-run always runs every job');
  if (!/^[0-9a-f]{40}$/.test(before ?? '') || /^0+$/.test(before)) return full('the push names no previous commit');
  const raised = changedVersions({ before, sha, git });
  if (raised.length > 0) return full(`it changes a package version (${raised.slice(0, 3).join(', ')}${raised.length > 3 ? ', …' : ''})`);

  const checksOf = async commit => {
    const { total_count: total, check_runs: runs } = await api(`commits/${commit}/check-runs?app_id=${CHECKS_APP_ID}&filter=latest&per_page=100`);
    if (!Array.isArray(runs) || total !== runs.length) throw new Error(`cannot read every check of ${commit}`);
    return unproven(runs);
  };
  const own = await checksOf(sha);
  if (own === null) return { reduced: true, why: 'the required checks passed on this commit' };

  const pulls = await api(`commits/${sha}/pulls?per_page=100`);
  const pull = pulls.find(candidate => candidate.merge_commit_sha === sha && candidate.merged_at && candidate.base?.ref === 'dev');
  if (!pull) return full('no pull request merged as this commit');
  // One push can bring more than its last commit: every commit but the merged one must come from this pull request.
  if (git('rev-parse', `${sha}^1`).trim() !== before) return full(`the push holds more than pull request #${pull.number}`);
  const head = pull.head.sha;
  const tree = (await api(`git/commits/${head}`)).tree?.sha;
  if (tree !== git('rev-parse', `${sha}^{tree}`).trim()) return full(`its files differ from the head of pull request #${pull.number}`);
  const why = await checksOf(head);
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
