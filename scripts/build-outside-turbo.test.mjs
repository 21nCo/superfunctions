// A Turbo task that rebuilds another package rewrites files that tasks beside it are reading. No package's build,
// typecheck, lint or test does that: build-outside-turbo.mjs leaves the dependencies to the Turbo that runs the task.
import { readPnpmLock, workspaceLinks } from './workspace-lock.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { invokedScripts } from './verify-uifn-version-bump.mjs';

const REPO_ROOT = path.join(import.meta.dirname, '..');

/** Every command a script runs, following pre and post scripts and the scripts it names in the same package. */
function commands(scripts, name, seen = new Set()) {
  if (seen.has(name) || typeof scripts[name] !== 'string') return [];
  seen.add(name);
  const command = scripts[name];
  const followed = [`pre${name}`, `post${name}`, ...invokedScripts(command, scripts)];
  return [command, ...followed.flatMap(next => commands(scripts, next, seen))];
}

/** Whether a command starts Turbo's build, or npm's for another package, wherever the option that names it stands. */
const buildsAnother = command => command.split(/&&|\|\||;/).some(part =>
  /\bturbo\s(?:.*\s)?build\b/.test(part) || (/\bnpm\b.*\brun(?:-script)? (?:.*\s)?build\b/.test(part) && /\s(?:--prefix|-C|--workspaces?|-w|-ws)\b/.test(part)));

test('no package check starts Turbo or builds another package by itself', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', ':(glob)*/**/package.json'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const nested = [];
  for (const file of files) {
    let scripts;
    try {
      ({ scripts = {} } = JSON.parse(readFileSync(path.join(REPO_ROOT, file), 'utf8')));
    } catch {
      continue; // A template or a deliberately broken fixture.
    }
    for (const name of ['build', 'typecheck', 'lint', 'test']) {
      for (const command of commands(scripts, name)) {
        if (buildsAnother(command)) nested.push(`${file} ${name}: ${command}`);
      }
    }
  }
  assert.ok(files.length > 100);
  assert.deepEqual(nested, []);
});

test('every way to build another package is found', () => {
  for (const command of [
    'turbo run build --filter=@example/fn^...',
    'npx turbo build',
    'npm --prefix ../../../../ run build -- --filter=@example/fn...',
    'node a.mjs && npm --workspace @example/fn run build',
    'npm run build --workspace=@example/fn',
    'npm run build -w @example/fn && vite build',
  ]) assert.ok(buildsAnother(command), command);
  for (const run of ['run build:deps', 'run-script build:deps', '--silent run build:deps', 'run "build:deps"']) assert.equal(commands({ build: `npm ${run} && vite build`, 'build:deps': 'turbo run build' }, 'build').filter(buildsAnother).length, 1, run);
  for (const command of ['vite build', 'npm run build && vitest run', 'npm run clean && tsc -p tsconfig.build.json', 'node ../../scripts/build-outside-turbo.mjs --filter=@example/fn && next build']) assert.ok(!buildsAnother(command), command);
});

test('the dependencies are built outside Turbo and left alone inside it', t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'build-outside-turbo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'scripts'));
  mkdirSync(path.join(root, 'node_modules/turbo/bin'), { recursive: true });
  const script = path.join(root, 'scripts/build-outside-turbo.mjs');
  copyFileSync(path.join(import.meta.dirname, 'build-outside-turbo.mjs'), script);
  writeFileSync(path.join(root, 'node_modules/turbo/bin/turbo'), 'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(2)])); process.exit(process.argv.includes("--fail") ? 3 : 0);\n');
  // This subprocess invokes a fake Turbo and checks the arguments supplied by the helper.
  const { TURBO_HASH: _, NODE_OPTIONS: _nodeOptions, ...env } = process.env;
  const run = (args, extra = {}) => spawnSync(process.execPath, [script, ...args], { cwd: tmpdir(), env: { ...env, ...extra }, encoding: 'utf8' });
  const outside = run(['--filter=@example/fn...']);
  assert.deepEqual(JSON.parse(outside.stdout), [root, 'run', 'build', '--filter=@example/fn...']);
  assert.equal(outside.status, 0);
  const custom = run(['--task=sync:injected', '--filter=@example/fn']);
  assert.deepEqual(JSON.parse(custom.stdout), [root, 'run', 'sync:injected', '--filter=@example/fn']);
  assert.equal(custom.status, 0);
  assert.equal(run(['--fail']).status, 3);
  const inside = run(['--fail'], { TURBO_HASH: 'test-hash' });
  assert.deepEqual([inside.status, inside.stdout], [0, 'Turbo has already built the dependencies.\n']);
});

test('a package installed on its own, as for a release, needs no Turbo', t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'build-outside-turbo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'packages/example');
  mkdirSync(path.join(root, 'scripts'));
  mkdirSync(cwd, { recursive: true });
  const script = path.join(root, 'scripts/build-outside-turbo.mjs');
  copyFileSync(path.join(import.meta.dirname, 'build-outside-turbo.mjs'), script);
  const { TURBO_HASH: _, ...env } = process.env;
  const run = () => spawnSync(process.execPath, [script, '--filter=@example/fn...'], { cwd, env, encoding: 'utf8' });
  assert.notEqual(run().status, 0, 'nothing is installed');
  mkdirSync(path.join(cwd, 'node_modules'));
  const alone = run();
  assert.deepEqual([alone.status, alone.stdout], [0, 'This package is installed on its own, with its dependencies already built.\n']);
  mkdirSync(path.join(root, 'node_modules'));
  assert.notEqual(run().status, 0, 'the root is installed, but without Turbo');
});

// The McpFn release gate builds AuthFn from a clean checkout with plain npm, which builds no dependency for it.
test('the McpFn release gate builds every workspace dependency of authfn/core before it', () => {
  const gate = readFileSync(path.join(REPO_ROOT, 'scripts/gate-mcpfn-release.mjs'), 'utf8');
  const steps = gate.slice(gate.lastIndexOf('\ntry {'));
  const authfn = steps.indexOf('"authfn/core"');
  assert.notEqual(authfn, -1, 'the gate builds authfn/core');
  const linked = [...workspaceLinks(readPnpmLock(REPO_ROOT), 'authfn/core', ['dependencies']).keys()];
  assert.ok(linked.length > 0, 'authfn/core resolves workspace packages');
  assert.deepEqual(linked.filter(name => !steps.slice(0, authfn).includes(`"${name}"`)), []);
});
