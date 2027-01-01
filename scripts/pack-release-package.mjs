import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { SHIM_FILE, TEMPLATE, bareKind, checkPackedBare, gitFile } from './assert-bare-release.mjs';
import { REPOS } from './owners.mjs';
import { RELEASE_BASE_FILE, releaseOverlayFile, resolveReleaseTag } from './resolve-release-tag.mjs';

const root = path.resolve(import.meta.dirname, '..');

/** A release slug's entry as committed at HEAD, in release-packages.json or a repository overlay. */
function committedReleaseEntry(slug) {
  for (const file of [RELEASE_BASE_FILE, ...REPOS.filter(repo => repo !== 'public').map(releaseOverlayFile)]) {
    let entries;
    try {
      entries = JSON.parse(gitFile(root, file));
    } catch (error) {
      if (file !== RELEASE_BASE_FILE && /does not exist|exists on disk, but not in/.test(String(error.stderr ?? error.message))) continue;
      throw error;
    }
    const entry = Array.isArray(entries) ? entries.find(candidate => candidate?.slug === slug) : undefined;
    if (entry) return entry;
  }
  throw new Error(`Release slug ${slug} is not in the committed release files`);
}
// The target may come from release-packages.json or the repository overlay; both are read from this checkout.
const target = await resolveReleaseTag(process.argv[2] ?? process.env.RELEASE_TAG, { root });
const cwd = path.join(root, target.path);
const manifestFile = path.join(cwd, 'package.json');
const manifestSource = await readFile(manifestFile, 'utf8');
const manifest = JSON.parse(manifestSource);
const npm = (...args) => execFileSync('npm', args, { cwd, stdio: 'inherit', env: { ...process.env, CI: 'true' } });
for (const script of ['build', 'test']) {
  if (!manifest.scripts?.[script]) throw new Error(`${target.name} is missing required release script "${script}"`);
}
// Generated release inputs must already be committed at the immutable tag.
// In particular, generating registry catalogs here would invalidate their signature.
const typecheck = manifest.scripts?.typecheck ? 'typecheck' : 'type-check';
const parent = path.dirname(cwd);
const parentModules = path.join(parent, 'node_modules');
const packageModules = path.join(cwd, 'node_modules');
let linkedModules = false;
let interrupted;
let check;
const useProcessGroup = process.platform !== 'win32';
const stopCheck = signal => {
  interrupted ??= signal;
  if (!check?.pid) return;
  try {
    if (useProcessGroup) process.kill(-check.pid, signal);
    else check.kill(signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
};
try {
  // Sibling sources need the isolated install. Keep it below the root so checks
  // that detect a root workspace installation still take their isolated path.
  if (parent !== root && cwd !== root && !existsSync(path.join(root, 'node_modules')) && existsSync(packageModules)) {
    process.on('SIGINT', stopCheck);
    process.on('SIGTERM', stopCheck);
    linkedModules = await symlink(packageModules, parentModules, 'junction').then(() => true, error => {
      if (error.code !== 'EEXIST') throw error;
      return false;
    });
  }
  for (const script of ['generate:check', 'build', typecheck, 'test']) {
    if (interrupted) break;
    if (!manifest.scripts?.[script]) continue;
    if (!linkedModules) {
      npm('run', script);
      continue;
    }
    check = spawn('npm', ['run', script], {
      cwd, stdio: 'inherit', env: { ...process.env, CI: 'true' }, detached: useProcessGroup,
    });
    const [status, signal] = await once(check, 'exit');
    check = undefined;
    if (!interrupted && status !== 0) throw new Error(`npm run ${script} failed (${signal ?? status})`);
  }
} finally {
  try {
    if (linkedModules) await unlink(parentModules);
  } finally {
    process.off('SIGINT', stopCheck);
    process.off('SIGTERM', stopCheck);
  }
}
if (interrupted) process.exit(128 + constants.signals[interrupted]);
// A bare package's front-door test runs on what the tag committed, not on the working tree an install, build or test
// hook may have changed: a fresh folder holds only the package's committed manifest, re-export files, shim and test
// (which must be the committed template), npm installs the pinned core and CLI there from the registry, and the test
// runs directly with Node. Nothing in the working tree is written; the folder is removed afterwards.
const committedTarget = committedReleaseEntry(target.slug);
if (committedTarget.kind === 'bare') {
  const committedFile = file => {
    try {
      return gitFile(root, path.posix.join(committedTarget.path, file));
    } catch {
      return null;
    }
  };
  if (committedFile(TEMPLATE.testFile) !== gitFile(root, 'scripts/bare-front-door-test.mjs')) {
    throw new Error(`${target.name}: ${TEMPLATE.testFile} is not the front-door test template committed at the tag`);
  }
  const frontDoor = await mkdtemp(path.join(tmpdir(), 'bare-front-door-'));
  try {
    for (const file of ['package.json', ...Object.keys(TEMPLATE.reexportFiles), SHIM_FILE, TEMPLATE.testFile]) {
      const content = committedFile(file);
      if (content === null) continue;
      await mkdir(path.dirname(path.join(frontDoor, file)), { recursive: true });
      await writeFile(path.join(frontDoor, file), content);
    }
    // The pinned dependencies (the core, and the CLI as a dependency or devDependency), without lifecycle scripts.
    execFileSync('npm', ['install', '--workspaces=false', '--package-lock=false', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: frontDoor, stdio: 'inherit', env: { ...process.env, CI: 'true' } });
    // NODE_TEST_CONTEXT would make node --test report to an enclosing test runner instead of exiting non-zero.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    execFileSync(process.execPath, ['--test', TEMPLATE.testFile], { cwd: frontDoor, stdio: 'inherit', env: { ...env, CI: 'true', BARE_CLI_NO_NPM: '1' } });
  } finally {
    await rm(frontDoor, { recursive: true, force: true });
  }
}
// Run pack lifecycle hooks once; publishing this exact tarball cannot rebuild
// a different artifact in prepublishOnly/prepare/prepack.
const destination = await mkdtemp(path.join(tmpdir(), 'npm-release-'));
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
// Tarball publication reads its embedded manifest outside the Git checkout.
// Preserve commit lineage in that artifact without leaving source mutations.
const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
try {
  await writeFile(manifestFile, `${JSON.stringify({ ...manifest, gitHead }, null, 2)}\n`);
  execFileSync(pnpm, ['pack', '--pack-destination', destination], { cwd, stdio: 'inherit' });
} finally {
  await writeFile(manifestFile, manifestSource);
}
// Lifecycle hooks can write arbitrary output. Validate the artifact the pack command actually wrote.
const archives = (await readdir(destination, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith('.tgz'));
if (archives.length !== 1) throw new Error('Expected one packed artifact in the pack directory');
const tarball = path.join(destination, archives[0].name);
const packedManifest = JSON.parse(execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }));
if (packedManifest.name !== target.name || packedManifest.version !== target.version || packedManifest.gitHead !== gitHead) {
  throw new Error('Packed artifact identity does not match resolved release target');
}
const hash = createHash('sha512');
for await (const chunk of createReadStream(tarball)) hash.update(chunk);
const integrity = `sha512-${hash.digest('base64')}`;
// A bare package's tarball must still hold what assert-bare-release.mjs checked at the tag commit, whatever the
// install, build and pack scripts did to the checkout since: whether the slug is bare, its path, its manifest and the
// shim template all come from the commit, not the working tree.
const committed = committedTarget;
if (committed.path !== target.path) throw new Error(`Release target ${target.slug} is at ${committed.path} in the commit, not ${target.path}`);
if (committed.kind === 'bare') {
  await checkPackedBare({
    tarball,
    manifest: JSON.parse(gitFile(root, path.posix.join(committed.path, 'package.json'))),
    shim: gitFile(root, 'scripts/bare-cli-shim.mjs'),
    kind: bareKind(committed),
    core: bareKind(committed) === 'reexport' ? committedReleaseEntry(committed.core).name : undefined,
  });
}
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `tarball=${tarball}\n`);
console.log(JSON.stringify({ ...target, gitHead, tarball, integrity }, null, 2));
