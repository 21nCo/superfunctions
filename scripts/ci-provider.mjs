import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { parseArgs } from 'node:util';

const REPO = '21nCo/superfunctions';
const PROVIDER = 'CI_PROVIDER';
const LEGACY = 'CI_USE_GITHUB_HOSTED_RUNNERS';
const PROVIDERS = ['github', 'blacksmith', 'depot-runners'];

function gh(args, { optional = false } = {}) {
  const { status, stdout, stderr, error } = spawnSync('gh', args, {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  if (error) throw error;
  if (status === 0) return stdout;
  if (optional && /\bHTTP 404\b/.test(stderr)) return null;
  throw new Error(stderr.trim() || `GitHub CLI exited with status ${status}.`);
}

function readVariable(name) {
  const response = gh(['api', `/repos/${REPO}/actions/variables/${name}`], { optional: true });
  return response === null ? null : JSON.parse(response).value;
}

try {
  const { positionals: [provider, ...extra], values } = parseArgs({
    allowPositionals: true,
    options: { 'dry-run': { type: 'boolean' } },
  });
  if (!PROVIDERS.includes(provider) || extra.length) {
    throw new Error(`Usage: node scripts/ci-provider.mjs <${PROVIDERS.join('|')}> [--dry-run]`);
  }

  const current = readVariable(PROVIDER);
  const legacy = readVariable(LEGACY);
  const effective = current || (legacy === 'true' ? 'github' : 'depot-runners');
  const write = current === provider ? null : { name: PROVIDER, value: provider };
  console.log(JSON.stringify({ repository: REPO, before: { [PROVIDER]: current, [LEGACY]: legacy, effective }, write }, null, 2));

  if (!values['dry-run'] && write) {
    gh(['variable', 'set', PROVIDER, '--repo', REPO, '--body', write.value]);
    if (readVariable(PROVIDER) !== provider) throw new Error(`${PROVIDER} did not read back as ${provider}.`);
    console.log(`${PROVIDER} verified as ${provider}.`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
