import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = '21nCo/superfunctions';
const PROVIDER = 'CI_PROVIDER';
const LEGACY = 'CI_USE_GITHUB_HOSTED_RUNNERS';
const API = `/repos/${REPO}/actions/variables`;

function fakeGh([command, endpoint, ...args]) {
  const filename = process.env.CI_PROVIDER_TEST_STATE;
  const state = JSON.parse(readFileSync(filename, 'utf8'));
  if (command === 'api' && args.length === 0 && [PROVIDER, LEGACY].some(name => `${API}/${name}` === endpoint)) {
    const name = endpoint.split('/').at(-1);
    if (name in state.variables) console.log(JSON.stringify({ value: state.variables[name] }));
    else {
      console.error('HTTP 404');
      process.exitCode = 1;
    }
  } else if (command === 'variable' && endpoint === 'set' && args.slice(0, -1).join(' ') === `${PROVIDER} --repo ${REPO} --body`) {
    state.writes.push(args.at(-1));
    if (!state.dropWrite) state.variables[PROVIDER] = args.at(-1);
    writeFileSync(filename, JSON.stringify(state));
  } else {
    throw new Error(`Unexpected GitHub call ${[command, endpoint, ...args].join(' ')}`);
  }
}

function runSwitch(t, args, changes = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-provider-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nexec "$CI_PROVIDER_TEST_NODE" "$CI_PROVIDER_TEST_FIXTURE" --fake-gh "$@"\n', { mode: 0o700 });
  const filename = path.join(dir, 'state.json');
  writeFileSync(filename, JSON.stringify({ variables: { [LEGACY]: 'true' }, writes: [], ...changes }));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./ci-provider.mjs', import.meta.url)), ...args], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      CI_PROVIDER_TEST_NODE: process.execPath,
      CI_PROVIDER_TEST_FIXTURE: fileURLToPath(import.meta.url),
      CI_PROVIDER_TEST_STATE: filename,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (result.error) throw result.error;
  return { ...result, state: JSON.parse(readFileSync(filename, 'utf8')) };
}

if (process.argv[2] === '--fake-gh') {
  fakeGh(process.argv.slice(3));
} else {
  test('a dry run reports the effective legacy route without writing variables', t => {
    const { status, stdout, stderr, state } = runSwitch(t, ['blacksmith', '--dry-run']);
    assert.equal(status, 0, stderr);
    const { before, write } = JSON.parse(stdout);
    assert.deepEqual(before, { [PROVIDER]: null, [LEGACY]: 'true', effective: 'github' });
    assert.deepEqual(write, { name: PROVIDER, value: 'blacksmith' });
    assert.deepEqual(state.variables, { [LEGACY]: 'true' });
    assert.deepEqual(state.writes, []);
  });

  for (const provider of ['github', 'blacksmith', 'depot-runners']) {
    test(`selecting ${provider} changes only ${PROVIDER}`, t => {
      const { status, stdout, stderr, state } = runSwitch(t, [provider]);
      assert.equal(status, 0, stderr);
      assert.ok(stdout.includes(`${PROVIDER} verified as ${provider}.`));
      assert.deepEqual(state.variables, { [PROVIDER]: provider, [LEGACY]: 'true' });
      assert.deepEqual(state.writes, [provider]);
    });
  }

  test('selecting the current explicit provider does not rewrite it', t => {
    const settings = { [PROVIDER]: 'blacksmith', [LEGACY]: 'true' };
    const { status, stdout, stderr, state } = runSwitch(t, ['blacksmith'], { variables: settings });
    assert.equal(status, 0, stderr);
    assert.equal(JSON.parse(stdout).before.effective, 'blacksmith');
    assert.equal(JSON.parse(stdout).write, null);
    assert.deepEqual(state.writes, []);
  });

  test('a write that GitHub does not confirm returns an error', t => {
    const { status, stderr } = runSwitch(t, ['blacksmith'], { dropWrite: true });
    assert.equal(status, 1);
    assert.match(stderr, /CI_PROVIDER did not read back as blacksmith/);
  });

  test('the native Depot CI provider is rejected before a write', t => {
    const { status, stderr, state } = runSwitch(t, ['depot-ci']);
    assert.equal(status, 1);
    assert.match(stderr, /Usage:/);
    assert.deepEqual(state.writes, []);
  });
}
