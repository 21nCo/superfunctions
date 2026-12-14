// .depot/workflows/agent-check.yml runs remote-check's exact command as a user created for the run, which must reach
// none of the job's credentials, on a source that must be exactly the commit remote-check screened. The static tests
// below check which steps can run for an exact command and that none of them runs code from the checkout while it
// holds the job's credentials. With AGENT_CHECK_ISOLATION_TEST=1 on Linux with passwordless sudo (the
// depot-agent-check workflow), the step scripts themselves run against a fixture checkout with made-up credentials:
// the check reports what it can reach, and a planted leak, persisted checkout credentials, a replaced source and a
// missing DEPOT_TOKEN each stop the step before anything from the checkout runs. The CI job installs no npm packages,
// so the workflow is read by a small reader for its block-style steps that fails on anything it does not expect.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const FILE = '.depot/workflows/agent-check.yml';
const source = readFileSync(path.join(import.meta.dirname, '..', FILE), 'utf8');
const lines = source.split('\n');
const indentOf = (line) => line.length - line.trimStart().length;

/** The steps of the check job: name, if, env, with and run, each as written. */
function readSteps() {
  const start = lines.indexOf('    steps:');
  assert.ok(start > 0, `${FILE}: no steps: block`);
  const steps = [];
  let step;
  let block;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    // Blank lines and comments inside a run block belong to its script; the rest are skipped.
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      if (block?.key === 'run' && (line.trim() === '' || indentOf(line) > 8)) block.lines.push(line);
      continue;
    }
    const indent = indentOf(line);
    if (indent < 6) break;
    if (indent === 6) {
      assert.match(line, /^ {6}- name: /, `${FILE}:${index + 1}: each step starts with its name`);
      step = { name: line.slice('      - name: '.length).trim(), env: {}, with: {}, line: index + 1 };
      steps.push(step);
      block = undefined;
      continue;
    }
    if (block && indent > 8) {
      if (block.key === 'run') block.lines.push(line);
      else {
        const match = line.match(/^ {10}([A-Za-z_][A-Za-z0-9_-]*): (.*)$/);
        assert.ok(match, `${FILE}:${index + 1}: unexpected ${block.key}: entry`);
        step[block.key][match[1]] = match[2];
      }
      continue;
    }
    const match = line.match(/^ {8}([a-z-]+):(?: (.*))?$/);
    assert.ok(match, `${FILE}:${index + 1}: unexpected step line`);
    const [, key, value] = match;
    if (key === 'run' && value === '|') {
      block = { key: 'run', lines: [] };
      step.run = block;
    } else if ((key === 'env' || key === 'with') && value === undefined) {
      block = { key };
    } else {
      assert.ok(value !== undefined && !['|', '>', '>-'].includes(value), `${FILE}:${index + 1}: unsupported ${key}:`);
      step[key] = value;
      block = undefined;
    }
  }
  for (const each of steps) {
    if (each.run && typeof each.run === 'object') {
      while (each.run.lines.length && each.run.lines.at(-1).trim() === '') each.run.lines.pop();
      each.run = `${each.run.lines.map((line) => line.slice(10)).join('\n')}\n`;
    }
  }
  return steps;
}

const steps = readSteps();
const stepNamed = (name) => {
  const found = steps.find((step) => step.name === name);
  assert.ok(found, `${FILE}: no step named ${name}`);
  return found;
};
const READ = 'Read the exact command file';
const ISOLATED = 'Run the exact command as an isolated user';
// Each step that runs for an exact command, and why it may hold the job's credentials.
const EXACT_STEPS = new Map([
  ['Checkout', 'a pinned action'],
  ['Setup Node.js', 'a pinned action'],
  ['Restore npm downloads', 'a pinned action'],
  [READ, 'reads the command file as data'],
  ['Install Rust WASM target', 'runs from outside the checkout'],
  [ISOLATED, 'runs the checkout only as the isolated user'],
]);

// The conditions a step may have to be skipped for an exact command, each written out whole: an exact command leaves
// steps.exact.outputs.present 'true', and the filters, plan and select steps (all skipped for it) set no outputs. A
// missing present output counts as an exact command (== 'false' is then false).
const SKIPPED_FOR_EXACT = new Set([
  "steps.exact.outputs.present == 'false'",
  "steps.exact.outputs.present == 'false' && steps.filters.outputs.from_file != 'true'",
  "success() && steps.exact.outputs.present == 'false' && steps.npm-cache.outputs.cache-hit != 'true'",
  "steps.filters.outputs.from_file == 'true'",
  "steps.select.outputs.build == 'true'",
  "steps.select.outputs.typecheck == 'true'",
  "steps.select.outputs.test == 'true'",
  "${{ !cancelled() && steps.select.outputs.devfn == 'true' }}",
  "${{ !cancelled() && (steps.select.outputs.test == 'true' || steps.select.outputs.devfn == 'true') }}",
]);
const skippedForExact = (condition) => SKIPPED_FOR_EXACT.has(condition ?? '');

test('the workflow has one job, with uniquely named steps, the exact check first among the gated ones', () => {
  assert.equal(lines.filter((line) => /^\s+steps:\s*$/.test(line)).length, 1);
  // Every entry under jobs: (any line indented two spaces that is not a comment) is the check job.
  const jobs = lines.slice(lines.indexOf('jobs:') + 1).filter((line) => /^ {2}\S/.test(line) && !line.trimStart().startsWith('#'));
  assert.deepEqual(jobs, ['  check:']);
  assert.equal(new Set(steps.map((step) => step.name)).size, steps.length);
  const ids = steps.filter((step) => step.id).map((step) => step.id);
  assert.equal(new Set(ids).size, ids.length);
  const read = steps.findIndex((step) => step.name === READ);
  assert.equal(steps[read].id, 'exact');
  // Before it, only pinned actions run.
  for (const step of steps.slice(0, read)) assert.ok(EXACT_STEPS.has(step.name) && step.uses && !step.run, step.name);
});

test('a condition that only looks skipped is not accepted', () => {
  assert.equal(skippedForExact("steps.exact.outputs.present == 'false'"), true);
  for (const loose of [
    "steps.exact.outputs.present != 'true'",
    "steps.exact.outputs.present == 'false' || always()",
    "always() || steps.exact.outputs.present == 'false'",
    "${{ !cancelled() && (steps.select.outputs.test == 'true' || always()) }}",
    "${{ !cancelled() && steps.select.outputs.devfn != 'true' }}",
    undefined,
  ]) assert.equal(skippedForExact(loose), false, String(loose));
});

test('the opt-in line declares the isolated user', () => {
  assert.match(source, /^# remote-check: command-file job=check isolation=user$/m);
});

test('the npm cache is saved last, only from a passing run that selected the packages', () => {
  const save = steps.at(-1);
  assert.equal(save.name, 'Save npm downloads');
  assert.match(save.uses, /^actions\/cache\/save@[0-9a-f]{40} # /);
  assert.match(save.if, /^success\(\) && steps\.exact\.outputs\.present == 'false' && /);
  assert.equal(steps.filter((step) => /^actions\/cache(\/save)?@/.test(step.uses ?? '')).length, 1);
});

test('the checkout persists no credentials', () => {
  assert.equal(stepNamed('Checkout').with['persist-credentials'], 'false');
});

test('no other step runs for an exact command', () => {
  for (const step of steps) {
    if (EXACT_STEPS.has(step.name)) continue;
    assert.ok(skippedForExact(step.if), `${step.name} (line ${step.line}) runs for an exact command: if: ${step.if ?? '(none)'}`);
  }
  // The steps whose outputs the other conditions read are skipped themselves.
  for (const id of ['filters', 'plan', 'select']) {
    const step = steps.find((each) => each.id === id);
    assert.ok(step && !EXACT_STEPS.has(step.name), id);
    assert.match(step.if, /^steps\.exact\.outputs\.present == 'false'( && |$)/, id);
  }
});

test('the steps that run for an exact command hold no code from the checkout', () => {
  for (const [name, why] of EXACT_STEPS) {
    const step = stepNamed(name);
    if (why === 'a pinned action') {
      assert.match(step.uses, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?@[0-9a-f]{40} # /, name);
      assert.equal(step.run, undefined, name);
    }
  }
  // Runs as the runner with the job's credentials, so nothing may be added to it.
  const { line, ...rust } = stepNamed('Install Rust WASM target');
  assert.deepEqual(rust, { name: 'Install Rust WASM target', env: {}, with: {}, run: 'cd "$RUNNER_TEMP"\nrustup target add wasm32-unknown-unknown\n' }, `${FILE}:${line}`);
  assert.equal(stepNamed(ISOLATED).if, "steps.exact.outputs.present == 'true'");
});

test('the isolated setup is the dependency setup of the package selection', () => {
  const setup = JSON.parse(stepNamed(ISOLATED).env.AGENT_CHECK_SETUP.replace(/^'|'$/g, ''));
  const selection = [stepNamed('Install dependencies').run, stepNamed('Build trusted native bindings').run]
    .join('\n')
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/));
  assert.deepEqual(setup, selection);
});

// ----- The step scripts on a Linux runner -----

const sudoWorks = process.platform === 'linux' && spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0;
const live = process.env.AGENT_CHECK_ISOLATION_TEST === '1';
if (live) assert.ok(sudoWorks, 'AGENT_CHECK_ISOLATION_TEST=1 needs Linux with passwordless sudo');
const liveTest = live ? test : test.skip;

const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// The check the fixture runs: what can it reach? It knows the credentials only by their SHA-256 hashes.
const CHECK = `import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const hashes = JSON.parse(process.argv[2]);
const holds = (text) => text.split(/[\\0\\n]/).some((entry) => hashes.includes(createHash('sha256').update(entry.slice(entry.indexOf('=') + 1)).digest('hex')));
const environments = readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name)).map((pid) => {
  try { return readFileSync('/proc/' + pid + '/environ', 'latin1'); } catch { return ''; }
});
let config = 'unreadable';
try { config = readFileSync(process.argv[3], 'utf8'); } catch {}
// Every file of the copied .git but its object files and packs (objects/info included), searched for the marker the
// fixture can plant in the checkout's .git.
const gitFiles = (dir) => readdirSync(dir, { encoding: 'buffer' }).flatMap((name) => {
  const file = Buffer.concat([dir, Buffer.from('/'), name]);
  if (/^\\.git\\/objects\\/([0-9a-f]{2}|pack)$/.test(file.toString('latin1'))) return [];
  return statSync(file).isDirectory() ? gitFiles(file) : [file];
});
// As a Turbo task runs it, without the Rust homes in its environment.
const { RUSTUP_HOME, CARGO_HOME, ...stripped } = process.env;
const cargo = spawnSync('cargo', ['--version'], { encoding: 'utf8', env: stripped });
// A process left behind, which the step must end.
spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }).unref();
console.log('CHECK_RESULT ' + JSON.stringify({
  uid: process.getuid(),
  names: Object.keys(process.env).sort(),
  ownEnvironment: holds(Object.entries(process.env).map(([name, value]) => name + '=' + value).join('\\n')),
  otherEnvironments: environments.some(holds),
  gitConfigHoldsCredentials: /extraheader|credential/i.test(config),
  checkoutGitReadable: config !== 'unreadable',
  gitEntries: readdirSync('.git').sort(),
  gitMarker: gitFiles(Buffer.from('.git')).some((file) => readFileSync(file, 'latin1').includes('test-git-marker')),
  gitHead: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
  // check.mjs is new in the screened commit: the upload added it.
  gitListsAdded: spawnSync('git', ['ls-files', '--error-unmatch', 'check.mjs'], { stdio: 'ignore' }).status === 0,
  // Left by the hook the upload can add (fixture({ hook: true })) if it ran as the isolated user.
  hookRan: existsSync(process.env.HOME + '/hook-ran'),
  sudo: spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0,
  cargo: cargo.status === 0,
  content: readFileSync('tracked.txt', 'utf8'),
}));
`;

/** A checkout as Depot leaves it: the base commit checked out, the patch to the screened commit applied, the command file. */
function fixture({ persist = false, settings = {}, gitExtras = false, crlf = false, hook = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-check-workflow-'));
  const workspace = path.join(root, 'workspace');
  const runnerTemp = path.join(root, 'temp');
  mkdirSync(workspace);
  mkdirSync(runnerTemp);
  chmodSync(root, 0o755);
  git(workspace, 'init', '-q', '-b', 'dev');
  git(workspace, 'config', 'user.name', 'test');
  git(workspace, 'config', 'user.email', 'test@example.com');
  writeFileSync(path.join(workspace, 'package.json'), '{"name":"fixture","version":"1.0.0","private":true}\n');
  writeFileSync(path.join(workspace, 'package-lock.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'fixture', version: '1.0.0' } } }, null, 2)}\n`);
  writeFileSync(path.join(workspace, '.gitignore'), '.depot/agent-check.command\nnode_modules/\n');
  writeFileSync(path.join(workspace, 'tracked.txt'), 'base\n');
  // Committed with CRLF line endings, before any attribute applies to it.
  if (crlf) writeFileSync(path.join(workspace, 'crlf.txt'), 'one\r\ntwo\r\n');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-qm', 'base');
  const base = git(workspace, 'rev-parse', 'HEAD');
  writeFileSync(path.join(workspace, 'tracked.txt'), 'screened\n');
  // The upload adds a line-ending rule without renormalizing the CRLF file, which keeps its committed bytes.
  if (crlf) writeFileSync(path.join(workspace, '.gitattributes'), '* text eol=lf\n');
  writeFileSync(path.join(workspace, 'check.mjs'), CHECK);
  // The upload adds an executable hook that leaves a file in the home of the isolated user, if it runs as that user.
  if (hook) {
    mkdirSync(path.join(workspace, '.hooks'));
    writeFileSync(path.join(workspace, '.hooks', 'post-index-change'), '#!/bin/sh\ncase $(id -un) in agent-check-*) : > "$HOME/hook-ran";; esac\n', { mode: 0o755 });
  }
  // Named paths only, so git does not re-read the CRLF file under the new rule.
  git(workspace, 'add', '--', 'tracked.txt', 'check.mjs', ...(crlf ? ['.gitattributes'] : []), ...(hook ? ['.hooks'] : []));
  git(workspace, 'commit', '-qm', 'screened');
  const tree = git(workspace, 'rev-parse', 'HEAD^{tree}');
  const patch = git(workspace, 'diff', '--binary', base, 'HEAD');
  git(workspace, 'checkout', '-q', base);
  const applied = spawnSync('git', ['apply'], { cwd: workspace, input: `${patch}\n` });
  assert.equal(applied.status, 0, String(applied.stderr));
  for (const [key, value] of Object.entries(settings)) git(workspace, 'config', key, value);
  if (gitExtras) {
    // Settings the checks above do not look for, in the per-worktree config and in a form without a URL scheme, a hook,
    // a log and an alternate object store, all holding a marker that must not reach the isolated user.
    git(workspace, 'config', 'extensions.worktreeConfig', 'true');
    writeFileSync(path.join(workspace, '.git', 'config.worktree'), '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic test-git-marker\n');
    git(workspace, 'config', 'http.proxy', 'proxy-user:test-git-marker@proxy.example.com:3128');
    for (const dir of ['hooks', 'logs']) mkdirSync(path.join(workspace, '.git', dir), { recursive: true });
    writeFileSync(path.join(workspace, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\n# test-git-marker\n');
    writeFileSync(path.join(workspace, '.git', 'logs', 'marker'), 'test-git-marker\n');
    mkdirSync(path.join(workspace, '.git', 'objects', 'info'), { recursive: true });
    // Branch names git allows beyond ASCII letters and digits, one packed and one loose, with HEAD on the loose one.
    git(workspace, 'branch', 'review-café');
    git(workspace, 'pack-refs', '--all');
    git(workspace, 'branch', 'review+docs');
    git(workspace, 'symbolic-ref', 'HEAD', 'refs/heads/review+docs');
    // And a loose ref whose name is not UTF-8 (a Latin-1 é), which git accepts.
    writeFileSync(Buffer.concat([Buffer.from(path.join(workspace, '.git', 'refs', 'heads', 'review-caf')), Buffer.from([0xe9])]), `${base}\n`);
    writeFileSync(path.join(workspace, '.git', 'objects', 'info', 'http-alternates'), `${['https://test-git-marker', 'example.com/objects'].join('@')}\n`);
  }
  if (persist) git(workspace, 'config', 'http.https://github.com/.extraheader', `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${persist}`).toString('base64')}`);
  const credentials = {
    DEPOT_TOKEN: ['test', 'depot', 'token', randomUUID()].join('-'),
    CHECKOUT_TOKEN: ['test', 'checkout', 'token', randomUUID()].join('-'),
  };
  const argv = ['node', 'check.mjs', JSON.stringify(Object.values(credentials).map(sha256)), path.join(workspace, '.git', 'config')];
  mkdirSync(path.join(workspace, '.depot'));
  writeFileSync(path.join(workspace, '.depot', 'agent-check.command'), `${JSON.stringify({ nonce: randomUUID(), tree, argv })}\n`);
  const user = `agent-check-${randomUUID().slice(0, 8)}`;
  return { root, workspace, runnerTemp, tree, credentials, argv, user };
}

/** The environment a step script gets from the runner, plus `env`. */
function stepEnv(f, env) {
  const output = path.join(f.runnerTemp, 'output');
  writeFileSync(output, '');
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...Object.fromEntries(['RUSTUP_HOME', 'CARGO_HOME'].filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    RUNNER_TEMP: f.runnerTemp,
    GITHUB_WORKSPACE: f.workspace,
    GITHUB_OUTPUT: output,
    ...env,
  };
}

/** Runs a step script as the runner would, in a controlled environment. */
function runStep(name, f, env) {
  const output = path.join(f.runnerTemp, 'output');
  const result = spawnSync('bash', ['-e', '-c', stepNamed(name).run], { cwd: f.workspace, encoding: 'utf8', timeout: 15 * 60_000, env: stepEnv(f, env) });
  const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)));
  return { ...result, outputs, text: `${result.stdout}\n${result.stderr}` };
}

/** Runs the read step and returns the environment of the isolated step, with the credentials (or `override`). */
function readExact(f, override) {
  const read = runStep(READ, f, {});
  assert.equal(read.status, 0, read.text);
  assert.equal(read.outputs.present, 'true');
  return {
    DIGEST: read.outputs.digest,
    AGENT_CHECK_USER: f.user,
    AGENT_CHECK_SETUP: '[["npm","ci","--ignore-scripts"]]',
    ...(override ?? f.credentials),
  };
}

/** Removes the isolated user, its directories and mounts, and the fixture. */
function removeFixture(f) {
  const base = `/var/lib/${f.user}`;
  spawnSync('sudo', ['-n', 'pkill', '-KILL', '-u', f.user], { stdio: 'ignore' });
  for (const mount of ['tools/node', 'tools/rustup', 'tools/cargo-bin']) spawnSync('sudo', ['-n', 'umount', `${base}/${mount}`], { stdio: 'ignore' });
  spawnSync('sudo', ['-n', 'userdel', f.user], { stdio: 'ignore' });
  spawnSync('sudo', ['-n', 'rm', '-rf', '--one-file-system', base], { stdio: 'ignore' });
  spawnSync('sudo', ['-n', 'sh', '-c', 'rm -f -- "$0".stop-*', base], { stdio: 'ignore' });
  rmSync(f.root, { recursive: true, force: true });
}

/** The read step, then the isolated step with the credentials (or `override` for them). */
function runExact(f, override) {
  try {
    const env = readExact(f, override);
    const sent = JSON.parse(readFileSync(path.join(f.runnerTemp, 'agent-check-command.json'), 'utf8'));
    const result = runStep(ISOLATED, f, env);
    // Whether the step left a process of the isolated user running.
    const left = spawnSync('pgrep', ['-u', f.user], { stdio: 'ignore' }).status !== 1;
    return { ...result, sent, left };
  } finally {
    removeFixture(f);
  }
}

const neverPrinted = (f, result) => {
  for (const [name, value] of Object.entries(f.credentials)) assert.ok(!result.text.includes(value), `${name} was printed`);
};
const confirmation = /^REMOTE_CHECK_COMMAND /m;

liveTest('the exact command runs as the isolated user, on the screened tree, with no credential in reach', (t) => {
  const f = fixture();
  const result = runExact(f);
  t.diagnostic(result.text);
  assert.equal(result.status, 0, result.text);
  neverPrinted(f, result);
  assert.ok(result.stdout.includes(`REMOTE_CHECK_COMMAND nonce=${result.sent.nonce} tree=${f.tree} isolation=checked argv=${JSON.stringify(f.argv)}\n`), result.text);
  assert.match(result.stdout, /agent-check isolation: user agent-check-[0-9a-f]{8} \(uid \d+\), no sudo, no container socket; CHECKOUT_TOKEN, DEPOT_TOKEN not found in \d+ path names, the \d+ files it can read/);
  assert.equal(result.left, false, 'the background process the check started is gone');
  const reached = JSON.parse(result.stdout.match(/^CHECK_RESULT (.*)$/m)[1]);
  assert.notEqual(reached.uid, process.getuid());
  assert.notEqual(reached.uid, 0);
  assert.deepEqual(reached.names.filter((name) => /TOKEN|DEPOT|GITHUB|ACTIONS|RUNNER/.test(name)), []);
  assert.equal(reached.ownEnvironment, false);
  assert.equal(reached.otherEnvironments, false);
  assert.equal(reached.gitConfigHoldsCredentials, false);
  assert.equal(reached.sudo, false);
  assert.equal(reached.content, 'screened\n');
  assert.equal(reached.gitListsAdded, true, 'git ls-files misses a file the upload added');
  const cargo = path.join(process.env.CARGO_HOME || path.join(process.env.HOME, '.cargo'), 'bin', 'cargo');
  if (spawnSync(cargo, ['--version'], { stdio: 'ignore' }).status === 0) assert.equal(reached.cargo, true, 'the read-only Rust toolchain runs without RUSTUP_HOME');
});

liveTest('the isolated command sees only the repository data git needs, and no git setting of the checkout', () => {
  const f = fixture({ gitExtras: true });
  const head = git(f.workspace, 'rev-parse', 'HEAD');
  const result = runExact(f);
  assert.equal(result.status, 0, result.text);
  const reached = JSON.parse(result.stdout.match(/^CHECK_RESULT (.*)$/m)[1]);
  assert.equal(reached.checkoutGitReadable, false, 'the checkout .git is open to the isolated user');
  assert.deepEqual(reached.gitEntries.filter((name) => !['HEAD', 'config', 'index', 'objects', 'packed-refs', 'refs', 'shallow'].includes(name)), []);
  assert.ok(['HEAD', 'config', 'objects', 'refs'].every((name) => reached.gitEntries.includes(name)), reached.gitEntries.join(', '));
  assert.equal(reached.gitMarker, false, 'a file of the checkout .git reached the isolated user');
  assert.equal(reached.gitHead, head, 'git works in the copy');
});

liveTest('an upload that adds a line-ending rule over committed CRLF bytes still runs', () => {
  const f = fixture({ crlf: true });
  // The screened commit keeps the CRLF bytes.
  assert.ok(spawnSync('git', ['cat-file', 'blob', `${f.tree}:crlf.txt`], { cwd: f.workspace, encoding: 'utf8' }).stdout.includes('\r\n'));
  const result = runExact(f);
  assert.equal(result.status, 0, result.text);
  const reached = JSON.parse(result.stdout.match(/^CHECK_RESULT (.*)$/m)[1]);
  assert.equal(reached.gitListsAdded, true);
});

liveTest('a hook the system git config points into the upload does not run as the isolated user', () => {
  const f = fixture({ hook: true });
  // A relative core.hooksPath resolves in the working tree, here the copy, where the upload put the hook.
  const saved = spawnSync('git', ['config', '--system', '--get', 'core.hooksPath'], { encoding: 'utf8' });
  const set = spawnSync('sudo', ['-n', 'git', 'config', '--system', 'core.hooksPath', '.hooks'], { encoding: 'utf8' });
  assert.equal(set.status, 0, set.stderr);
  try {
    const result = runExact(f);
    assert.equal(result.status, 0, result.text);
    const reached = JSON.parse(result.stdout.match(/^CHECK_RESULT (.*)$/m)[1]);
    assert.equal(reached.hookRan, false, 'the uploaded hook ran as the isolated user');
  } finally {
    spawnSync('sudo', ['-n', 'git', 'config', '--system', ...(saved.status === 0 ? ['core.hooksPath', saved.stdout.trim()] : ['--unset', 'core.hooksPath'])], { stdio: 'ignore' });
  }
});

liveTest('a credential the isolated user can read stops the step before the command', () => {
  const f = fixture();
  // DEPOT_TOKEN across the boundary of the probe's first 4 MiB chunk of a 9 MiB file, and the checkout token in a
  // file name, which must not be printed either.
  const big = path.join(tmpdir(), `agent-check-leak-${randomUUID()}`);
  const named = path.join(tmpdir(), `agent-check-leak-${f.credentials.CHECKOUT_TOKEN}`);
  const content = Buffer.alloc(9 * 1024 * 1024, 'x');
  content.write(f.credentials.DEPOT_TOKEN, 4 * 1024 * 1024 - 5);
  writeFileSync(big, content);
  writeFileSync(named, 'nothing here\n');
  for (const file of [big, named]) chmodSync(file, 0o644);
  try {
    const result = runExact(f);
    assert.equal(result.status, 1, result.text);
    neverPrinted(f, result);
    assert.ok(result.stdout.includes('::error::the isolated user can read '), result.text);
    assert.ok(result.stdout.includes(`DEPOT_TOKEN (in ${big})`), result.text);
    assert.ok(result.stdout.includes('CHECKOUT_TOKEN (in '), result.text);
    assert.doesNotMatch(result.stdout, confirmation);
    assert.doesNotMatch(result.stdout, /CHECK_RESULT/);
  } finally {
    rmSync(big, { force: true });
    rmSync(named, { force: true });
  }
});

// Runs the step with the given files in place and expects it to stop on each credential, at the place given.
const expectLeak = (plant, where) => {
  const f = fixture();
  const cleanup = plant(f);
  try {
    const result = runExact(f);
    assert.equal(result.status, 1, result.text);
    neverPrinted(f, result);
    assert.ok(result.stdout.includes('::error::the isolated user can read '), result.text);
    for (const [name, place] of Object.entries(where(f))) assert.ok(result.stdout.includes(`${name} (in ${place}`), result.text);
    assert.doesNotMatch(result.stdout, confirmation);
    assert.doesNotMatch(result.stdout, /CHECK_RESULT/);
  } finally {
    cleanup();
  }
};

liveTest('a credential longer than the default chunk overlap is still found across a chunk boundary', () => {
  const big = path.join(tmpdir(), `agent-check-long-${randomUUID()}`);
  expectLeak((f) => {
    // Its base64 forms are well over 4096 bytes, so the overlap has to grow to fit them.
    f.credentials.LONG_TOKEN = ['test', 'long', 'token', 'x'.repeat(6000), randomUUID()].join('-');
    const content = Buffer.alloc(9 * 1024 * 1024, 'x');
    content.write(Buffer.from(f.credentials.LONG_TOKEN).toString('base64'), 4 * 1024 * 1024 - 5000);
    writeFileSync(big, content);
    chmodSync(big, 0o644);
    return () => rmSync(big, { force: true });
  }, () => ({ LONG_TOKEN: big }));
});

liveTest('a credential in shared memory or behind a directory the user cannot list stops the step', () => {
  const shm = path.join('/dev/shm', `agent-check-leak-${randomUUID()}`);
  const hidden = path.join(tmpdir(), `agent-check-hidden-${randomUUID()}`);
  expectLeak((f) => {
    writeFileSync(shm, `before ${f.credentials.DEPOT_TOKEN} after\n`);
    chmodSync(shm, 0o644);
    mkdirSync(hidden);
    writeFileSync(path.join(hidden, 'kept'), `${f.credentials.CHECKOUT_TOKEN}\n`);
    chmodSync(path.join(hidden, 'kept'), 0o644);
    // Others can enter this directory but not list it, so only a known path reaches the file.
    chmodSync(hidden, 0o711);
    return () => {
      rmSync(shm, { force: true });
      rmSync(hidden, { recursive: true, force: true });
    };
  }, () => ({ DEPOT_TOKEN: shm, CHECKOUT_TOKEN: path.join(hidden, 'kept') }));
});

liveTest('a credential in a registry login or a link target stops the step', () => {
  const login = path.join(tmpdir(), `agent-check-login-${randomUUID()}`);
  const link = path.join(tmpdir(), `agent-check-link-${randomUUID()}`);
  expectLeak((f) => {
    // A Docker login for Depot's registry stores base64 of x-token:<token>; the link points nowhere, but its target
    // can still be read.
    const auth = Buffer.from(`x-token:${f.credentials.DEPOT_TOKEN}`).toString('base64');
    writeFileSync(login, JSON.stringify({ auths: { 'registry.depot.dev': { auth } } }));
    chmodSync(login, 0o644);
    symlinkSync(`/nowhere/${f.credentials.CHECKOUT_TOKEN}`, link);
    return () => {
      rmSync(login, { force: true });
      rmSync(link, { force: true });
    };
  }, () => ({ DEPOT_TOKEN: login, CHECKOUT_TOKEN: `the target of the link ${link}` }));
});

liveTest('a credential the isolated user cannot reach does not stop the step', () => {
  const f = fixture();
  // A directory only the runner can enter, with a credential in a file and in a link target.
  const closed = path.join(tmpdir(), `agent-check-closed-${randomUUID()}`);
  mkdirSync(closed);
  writeFileSync(path.join(closed, 'kept'), `${f.credentials.DEPOT_TOKEN}\n`);
  symlinkSync(`/nowhere/${f.credentials.CHECKOUT_TOKEN}`, path.join(closed, 'link'));
  chmodSync(closed, 0o700);
  try {
    const result = runExact(f);
    assert.equal(result.status, 0, result.text);
    neverPrinted(f, result);
    assert.match(result.stdout, confirmation);
  } finally {
    rmSync(closed, { recursive: true, force: true });
  }
});

liveTest('a probe that runs out of time stops the step and leaves nothing running', () => {
  const f = fixture();
  const result = runExact(f, { ...f.credentials, AGENT_CHECK_PROBE_SECONDS: '1' });
  assert.equal(result.status, 1, result.text);
  neverPrinted(f, result);
  assert.match(result.stdout, /::error::the credential probe did not finish in 1 s/);
  assert.doesNotMatch(result.stdout, confirmation);
  assert.equal(result.left, false, 'no process of the isolated user is left');
  // The root lister is gone too (it stops at its own time limit; give it a moment).
  let lister = true;
  for (let attempt = 0; attempt < 20 && lister; attempt += 1) {
    lister = spawnSync('pgrep', ['-u', 'root', '-f', 'function list\\(roots'], { stdio: 'ignore' }).status === 0;
    if (lister) spawnSync('sleep', ['0.2']);
  }
  assert.equal(lister, false, 'the root lister is still running');
});

liveTest('an empty file named with a credential stops the step', () => {
  let named;
  expectLeak((f) => {
    named = path.join(tmpdir(), `agent-check-empty-${f.credentials.DEPOT_TOKEN}`);
    writeFileSync(named, '');
    return () => rmSync(named, { force: true });
  }, () => ({ DEPOT_TOKEN: `the name ${path.join(tmpdir(), 'agent-check-empty-')}[DEPOT_TOKEN]` }));
});

liveTest('persisted checkout credentials stop the step', () => {
  const f = fixture({ persist: 'placeholder' });
  const result = runExact(f);
  assert.equal(result.status, 1, result.text);
  assert.match(result.stdout, /::error::the checkout persisted credentials in \.git\/config \(http\.<url>\.extraheader\)/);
  assert.doesNotMatch(result.stdout, confirmation);
});

liveTest('a URL with credentials in it in any git setting stops the step', () => {
  const secret = ['test', 'remote', 'token'].join('-');
  // A remote in the remote helper syntax, a proxy, and a URL in the name of a setting.
  const f = fixture({ settings: { 'remote.origin.url': `https::https://x-access-token:${secret}@github.com/example/fixture.git`, 'http.proxy': `http://proxy-user:${secret}@proxy.example.com:3128`, [`http.https://x-access-token:${secret}@github.com/.sslVerify`]: 'true' } });
  const result = runExact(f);
  assert.equal(result.status, 1, result.text);
  assert.match(result.stdout, /::error::the checkout persisted credentials in \.git\/config \(remote\.<name>\.url, http\.proxy, http\.<name>\.sslverify\)/);
  assert.ok(!result.text.includes('test-remote-token'), 'the remote URL was printed');
  assert.doesNotMatch(result.stdout, confirmation);
});

liveTest('a push URL rewrite with credentials in its name stops the step', () => {
  const secret = ['test', 'push', 'token'].join('-');
  const f = fixture({ settings: { [`url.https://x-access-token:${secret}@github.com/.pushInsteadOf`]: 'https://github.com/' } });
  const result = runExact(f);
  assert.equal(result.status, 1, result.text);
  assert.match(result.stdout, /::error::the checkout persisted credentials in \.git\/config \(url\.<base>\.pushinsteadof\)/);
  assert.ok(!result.text.includes(secret), 'the rewrite was printed');
  assert.doesNotMatch(result.stdout, confirmation);
});

liveTest('a cancelled step leaves no process of the isolated user', async () => {
  const f = fixture();
  // A check that starts a process of its own and keeps running until the step is cancelled.
  const argv = ['node', '-e', 'require("node:child_process").spawn("sleep", ["600"], { detached: true, stdio: "ignore" }).unref(); setInterval(() => {}, 1000);'];
  writeFileSync(path.join(f.workspace, '.depot', 'agent-check.command'), `${JSON.stringify({ nonce: randomUUID(), tree: f.tree, argv })}\n`);
  try {
    const step = spawn('bash', ['-e', '-c', stepNamed(ISOLATED).run], { cwd: f.workspace, env: stepEnv(f, readExact(f)), stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(step, 'exit');
    let stdout = '';
    step.stdout.on('data', (data) => {
      stdout += data;
    });
    let running = false;
    for (let attempt = 0; attempt < 600 && !running && step.exitCode === null; attempt += 1) {
      running = confirmation.test(stdout) && spawnSync('pgrep', ['-u', f.user, '-x', 'sleep'], { stdio: 'ignore' }).status === 0;
      if (!running) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(running, stdout);
    neverPrinted(f, { text: stdout });
    // Cancelled as a runner cancels a step: the step's shell is sent SIGTERM.
    step.kill('SIGTERM');
    const [code] = await exited;
    assert.equal(code, 143, stdout);
    assert.equal(spawnSync('pgrep', ['-u', f.user], { stdio: 'ignore' }).status, 1, 'a process of the isolated user is still running');
  } finally {
    removeFixture(f);
  }
});

liveTest('a step cancelled before the command starts never starts it, however many signals it gets', async () => {
  const f = fixture();
  try {
    const step = spawn('bash', ['-e', '-c', stepNamed(ISOLATED).run], { cwd: f.workspace, env: stepEnv(f, readExact(f)), stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(step, 'exit');
    const closed = once(step, 'close');
    let stdout = '';
    step.stdout.on('data', (data) => {
      stdout += data;
    });
    // Cancelled once the source is checked, while the probe runs and before the command is launched.
    for (let attempt = 0; attempt < 600 && !stdout.includes('agent-check source: tree') && step.exitCode === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(stdout.includes('agent-check source: tree'), stdout);
    // Cancelled in stages, as a runner may cancel: SIGINT, then SIGTERM while the cleanup is still running.
    step.kill('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 50));
    step.kill('SIGTERM');
    const [code, signal] = await exited;
    assert.equal(signal, null, `the cleanup was killed by ${signal}`);
    assert.ok([130, 143].includes(code), `${code}\n${stdout}`);
    await closed;
    assert.doesNotMatch(stdout, confirmation);
    assert.equal(spawnSync('pgrep', ['-u', f.user], { stdio: 'ignore' }).status, 1, 'a process of the isolated user is still running');
  } finally {
    removeFixture(f);
  }
});

liveTest('a user that already exists is refused, and its processes are left alone', () => {
  const f = fixture();
  try {
    assert.equal(spawnSync('sudo', ['-n', 'useradd', '--system', '--no-create-home', '--shell', '/usr/sbin/nologin', f.user]).status, 0);
    spawn('sudo', ['-n', '-u', f.user, '--', 'sleep', '600'], { detached: true, stdio: 'ignore' }).unref();
    const sleeping = () => spawnSync('pgrep', ['-u', f.user, '-x', 'sleep'], { stdio: 'ignore' }).status === 0;
    for (let attempt = 0; attempt < 50 && !sleeping(); attempt += 1) spawnSync('sleep', ['0.1']);
    assert.ok(sleeping(), 'the existing user has a process');
    const result = runStep(ISOLATED, f, readExact(f));
    assert.equal(result.status, 1, result.text);
    assert.match(result.stdout, new RegExp(`::error::the user ${f.user} already exists`));
    assert.ok(sleeping(), 'the step stopped a process it did not start');
  } finally {
    removeFixture(f);
  }
});

liveTest('a source that is not the screened commit stops the step', () => {
  const f = fixture();
  // Another checkout, or a patch that was never applied, leaves other files than the screened commit.
  writeFileSync(path.join(f.workspace, 'tracked.txt'), 'replaced\n');
  const result = runExact(f);
  assert.equal(result.status, 1, result.text);
  assert.match(result.stdout, new RegExp(`::error::the source the check would run on \\(tree [0-9a-f]{40}\\) is not the screened commit \\(tree ${f.tree}\\)`));
  assert.doesNotMatch(result.stdout, confirmation);
});

liveTest('a source the tree hash cannot read stops the step with the cause', () => {
  const f = fixture();
  // A named pipe is not something a commit can hold.
  assert.equal(spawnSync('mkfifo', [path.join(f.workspace, 'pipe')]).status, 0);
  const result = runExact(f);
  assert.equal(result.status, 1, result.text);
  assert.match(result.stdout, new RegExp(`::error::hashing the source failed: /var/lib/${f.user}/src/pipe is not a file, a directory or a symbolic link`));
  assert.doesNotMatch(result.stdout, confirmation);
});

liveTest('without DEPOT_TOKEN to look for, the step does not run the command', () => {
  const f = fixture();
  const result = runExact(f, { CHECKOUT_TOKEN: f.credentials.CHECKOUT_TOKEN });
  assert.equal(result.status, 1, result.text);
  assert.match(result.stdout, /::error::DEPOT_TOKEN is not in the environment of this step/);
  assert.doesNotMatch(result.stdout, confirmation);
});

liveTest('a step that fails before it creates the user does not stop a later run', () => {
  const early = fixture();
  try {
    const failed = runStep(ISOLATED, early, readExact(early, { CHECKOUT_TOKEN: early.credentials.CHECKOUT_TOKEN }));
    assert.equal(failed.status, 1, failed.text);
    // The next run on the same machine, with the same user name.
    const f = fixture();
    f.user = early.user;
    const result = runExact(f);
    assert.equal(result.status, 0, result.text);
  } finally {
    removeFixture(early);
  }
});

liveTest('a skipped upload leaves no command file, so no exact command runs', () => {
  const f = fixture();
  rmSync(path.join(f.workspace, '.depot', 'agent-check.command'));
  try {
    const read = runStep(READ, f, {});
    assert.equal(read.status, 0, read.text);
    assert.equal(read.outputs.present, 'false');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
