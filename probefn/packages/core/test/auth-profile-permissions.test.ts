import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ArtifactStore } from '@probefn/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { createFixtureRepository } from '../../../test/repository.js';
import { AuthProfileStore, type PlaywrightStorageState } from '../src/auth-profiles.js';

const repoRoot = await createFixtureRepository();
const profileId = 'test-profile';
const originalState = { cookies: [], origins: [] };
const replacementState = { cookies: [], origins: [{ origin: 'https://replacement.example', localStorage: [] }] };
const importContents = Buffer.from(`  ${JSON.stringify({
  cookies: [],
  origins: [{
    origin: 'https://import.example',
    localStorage: [{ name: 'test-setting', value: 'test-local-state-é'.repeat(62_000) }],
  }],
})}\n`);
const writerFixture = fileURLToPath(new URL('./fixtures/auth-profile-writer.mjs', import.meta.url));
const children = new Set<ChildProcess>();

type PublicationOptions = { id?: string; onlyFile?: boolean };

function fixture(artifactRoot: string) {
  const profiles = new AuthProfileStore({ repoRoot, artifactStore: new ArtifactStore({ repoRoot, artifactRoot }) });
  return { profiles, storagePath: path.join(repoRoot, profiles.getProfileStorageStatePath(profileId)) };
}

async function writeImportSource(relativePath: string): Promise<string> {
  await writeFile(path.join(repoRoot, relativePath), importContents);
  return relativePath;
}

function writeInChild(
  artifactRoot: string,
  storageState: PlaywrightStorageState = originalState,
  action: 'save' | 'pause' | 'widen' | 'remove' | 'remove-once' | 'remove-twice' = 'save',
  options: {
    mask?: number;
    targetProfileId?: string;
    pauseBeforeRenames?: number;
    sourceStorageStatePath?: string;
    stagingAcl?: 'strip' | 'retain' | 'sweep';
  } = {},
) {
  const { targetProfileId = profileId, ...childOptions } = options;
  const child = fork(writerFixture, [
    repoRoot, artifactRoot, targetProfileId, JSON.stringify(storageState), action, JSON.stringify(childOptions),
  ], {
    execArgv: [],
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(15_000) });
  return { child, exited };
}

async function waitForRename(writer: ReturnType<typeof writeInChild>): Promise<string> {
  return Promise.race([
    once(writer.child, 'message', { signal: AbortSignal.timeout(15_000) }).then(([file]) => String(file)),
    writer.exited.then(([code, signal]) => { throw new Error(`Writer exited before rename (${code ?? signal}).`); }),
  ]);
}

async function expectMode(file: string, mode: number): Promise<void> {
  expect((await stat(file)).mode & 0o777).toBe(mode);
}

async function expectMissing(file: string): Promise<void> {
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
}

async function expectPrivateProfile(file: string): Promise<void> {
  await expectMode(file, 0o600);
  await expectMode(path.dirname(file), 0o700);
  await expectMode(path.dirname(path.dirname(file)), 0o700);
}

async function expectPublishedProfile(
  profiles: AuthProfileStore,
  storagePath: string,
  expected: PlaywrightStorageState | Buffer,
  options: PublicationOptions = {},
): Promise<void> {
  const { id = profileId, onlyFile = true } = options;
  await expectPrivateProfile(storagePath);
  if (Buffer.isBuffer(expected)) {
    expect((await readFile(storagePath)).equals(expected)).toBe(true);
  } else {
    expect((await profiles.loadProfile(id)).storageState).toEqual(expected);
  }
  if (onlyFile) {
    expect(await readdir(path.dirname(storagePath))).toEqual([path.basename(storagePath)]);
  }
}

async function expectWriterSucceeded(writer: ReturnType<typeof writeInChild>): Promise<void> {
  expect(await writer.exited).toEqual([0, null]);
}

async function expectWriterPublished(
  writer: ReturnType<typeof writeInChild>,
  profiles: AuthProfileStore,
  storagePath: string,
  expected: PlaywrightStorageState | Buffer,
  options?: PublicationOptions,
): Promise<void> {
  await expectWriterSucceeded(writer);
  await expectPublishedProfile(profiles, storagePath, expected, options);
}

afterEach(async () => {
  for (const child of children) {
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
    child.kill('SIGTERM');
    await exited;
  }
});

describe.skipIf(process.platform === 'win32')('saved auth profile permissions', () => {
  it.each([['000', 0o000], ['022', 0o022]] as const)('creates private profiles with umask %s', async (label, mask) => {
    const artifactRoot = `umask-${label}`;
    const { profiles, storagePath } = fixture(artifactRoot);
    const writer = writeInChild(artifactRoot, originalState, 'save', { mask });
    await expectWriterPublished(writer, profiles, storagePath, originalState, { onlyFile: false });
  });

  it('replaces a legacy profile and tightens existing directories', async () => {
    const { profiles, storagePath } = fixture('legacy');
    const directory = path.dirname(storagePath);
    const profilesDirectory = path.dirname(directory);
    await mkdir(directory, { recursive: true });
    await chmod(profilesDirectory, 0o755);
    await chmod(directory, 0o777);
    await writeFile(storagePath, JSON.stringify(originalState));
    await chmod(storagePath, 0o644);

    await profiles.saveProfile({ profileId, storageState: replacementState });

    await expectPublishedProfile(profiles, storagePath, replacementState, { onlyFile: false });
  });

  it.skipIf(process.platform !== 'darwin').each([
    ['save', false, 'strip'],
    ['import', true, 'strip'],
    ['refuse publication', false, 'retain'],
    ['retry after a sweep during ACL verification', false, 'sweep'],
  ] as const)('handles inherited macOS ACLs on %s', async (label, importing, stagingAcl) => {
    const artifactRoot = `acl-${label}`;
    const root = path.join(repoRoot, artifactRoot);
    const { profiles, storagePath } = fixture(artifactRoot);
    const directory = path.dirname(storagePath);
    const directories = [path.dirname(directory), directory];
    await mkdir(root);
    execFileSync('/bin/chmod', ['+a', 'everyone allow read,file_inherit,directory_inherit', root]);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const privateDirectory of directories) {
      expect(execFileSync('/bin/ls', ['-lde', privateDirectory], { encoding: 'utf8' })).toContain('inherited allow');
    }
    const sourceStorageStatePath = importing ? await writeImportSource('test-acl-source.json') : undefined;

    const writer = writeInChild(artifactRoot, originalState, 'save', {
      ...(sourceStorageStatePath ? { sourceStorageStatePath } : {}),
      stagingAcl,
    });
    await expectWriterSucceeded(writer);

    const privatePaths = [...directories];
    if (stagingAcl === 'retain') {
      await expectMissing(storagePath);
      expect(await readdir(directory)).toEqual([]);
    } else {
      await expectPublishedProfile(profiles, storagePath, importing ? importContents : originalState);
      privatePaths.push(storagePath);
    }
    for (const privatePath of privatePaths) {
      expect(execFileSync('/bin/ls', ['-lde', privatePath], { encoding: 'utf8' })).not.toMatch(/^\s+\d+:/m);
    }
  });

  it.each([
    ['000', 0o000, 'save'],
    ['022 with one swept attempt', 0o022, 'remove-once'],
  ] as const)('imports a readable source in bounded chunks with umask %s', async (_label, mask, action) => {
    const artifactRoot = `import-${mask}`;
    const { profiles, storagePath } = fixture(artifactRoot);
    const sourceStorageStatePath = await writeImportSource(`test-source-storage-state-${mask}.json`);
    const sourcePath = path.join(repoRoot, sourceStorageStatePath);
    await chmod(sourcePath, 0o644);

    const writer = writeInChild(artifactRoot, originalState, action, { mask, sourceStorageStatePath });

    await expectWriterPublished(writer, profiles, storagePath, importContents);
    await expectMode(sourcePath, 0o644);
  });

  it.each([
    '.tmp-testProfile1',
    '.pfa-testProfile1',
    'storage-state.json.tmp-1-00000000-0000-4000-8000-000000000001',
  ])('preserves an import source named %s', async (sourceName) => {
    const artifactRoot = `source-${sourceName}`;
    const { profiles, storagePath } = fixture(artifactRoot);
    const sourceStorageStatePath = path.posix.join(artifactRoot, 'auth-profiles', 'existing-profile', sourceName);
    const sourcePath = path.join(repoRoot, sourceStorageStatePath);
    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeImportSource(sourceStorageStatePath);

    const alias = sourceStorageStatePath.replace('/existing-profile/', '/EXISTING-PROFILE/');
    const caseInsensitive = await stat(path.join(repoRoot, alias)).then(() => true, () => false);
    await profiles.saveProfileFromPath({
      profileId,
      sourceStorageStatePath: caseInsensitive ? alias : sourceStorageStatePath,
    });

    await expectPublishedProfile(profiles, storagePath, importContents);
    expect((await readFile(sourcePath)).equals(importContents)).toBe(true);
  });

  it.each(['save', 'import'] as const)('can %s to a destination near PATH_MAX', async (action) => {
    const label = `long-path-${action}`;
    const pathLimit = Number(execFileSync('getconf', ['PATH_MAX', repoRoot], { encoding: 'utf8' }));
    // Leave room for the /var alias to resolve on macOS, but less than the old staging suffix.
    const targetLength = pathLimit - 16;
    const segments = [label];
    let remaining = targetLength - Buffer.byteLength(fixture(label).storagePath);
    while (remaining > 1) {
      const segment = 'x'.repeat(Math.min(remaining - 1, 200));
      segments.push(segment);
      remaining -= segment.length + 1;
    }
    const { profiles, storagePath } = fixture(segments.join('/'));
    expect(Buffer.byteLength(storagePath)).toBeGreaterThanOrEqual(targetLength - 1);

    if (action === 'import') {
      const sourceStorageStatePath = await writeImportSource('test-long-path-source.json');
      await profiles.saveProfileFromPath({ profileId, sourceStorageStatePath });
    } else {
      await profiles.saveProfile({ profileId, storageState: originalState });
    }

    await expectPublishedProfile(profiles, storagePath, action === 'import' ? importContents : originalState);
  });

  it.each([
    ['save succeeds', 'save', process.pid, replacementState],
    ['save fails', 'widen', process.ppid, originalState],
    ['import succeeds', 'save', process.ppid, importContents],
  ] as const)('cleans a private interrupted write when the next %s', async (label, action, writerPid, expectedState) => {
    const artifactRoot = `interrupted-${label.replace(' ', '-')}`;
    const { profiles, storagePath } = fixture(artifactRoot);
    const nextProfileId = 'another-profile';
    const nextStoragePath = path.join(repoRoot, profiles.getProfileStorageStatePath(nextProfileId));
    await profiles.saveProfile({ profileId: nextProfileId, storageState: originalState });
    const writer = writeInChild(artifactRoot, originalState, 'pause');
    const temporaryPath = await waitForRename(writer);
    expect(path.dirname(temporaryPath)).toBe(path.dirname(storagePath));
    expect(path.basename(temporaryPath).length).toBeLessThanOrEqual(path.basename(storagePath).length);
    await expectPrivateProfile(temporaryPath);
    writer.child.kill('SIGTERM');
    expect(await writer.exited).toEqual([null, 'SIGTERM']);
    await expectMissing(storagePath);
    await expectPrivateProfile(temporaryPath);
    const legacyTemporaryPath = `${storagePath}.tmp-${writerPid}-00000000-0000-4000-8000-000000000001`;
    await writeFile(legacyTemporaryPath, 'test abandoned staging data', { mode: 0o600 });
    const unrelatedFiles = ['.tmp-testProfile1', '.pfa-testProfile1', '.pfm-testProfile1'];
    for (const file of unrelatedFiles) {
      await writeFile(path.join(path.dirname(storagePath), file), 'test file');
    }

    const sourceStorageStatePath = Buffer.isBuffer(expectedState) ? await writeImportSource('test-sweep-import.json') : undefined;
    const next = writeInChild(artifactRoot, replacementState, action, {
      targetProfileId: nextProfileId,
      ...(sourceStorageStatePath ? { sourceStorageStatePath } : {}),
    });

    await expectWriterSucceeded(next);
    await expectMissing(temporaryPath);
    await expectMissing(legacyTemporaryPath);
    await expectMissing(storagePath);
    expect((await readdir(path.dirname(storagePath))).sort()).toEqual([...unrelatedFiles].sort());
    for (const file of unrelatedFiles) {
      expect(await readFile(path.join(path.dirname(storagePath), file), 'utf8')).toBe('test file');
    }
    await expectPublishedProfile(profiles, nextStoragePath, expectedState, { id: nextProfileId });
  });

  it.skipIf(process.getuid?.() === 0)('saves beside an unreadable profile directory', async () => {
    const { profiles, storagePath } = fixture('unreadable-sibling');
    const sibling = path.join(path.dirname(path.dirname(storagePath)), 'unreadable');
    await mkdir(sibling, { recursive: true });
    await chmod(sibling, 0o000);
    try {
      await expect(readdir(sibling)).rejects.toMatchObject({ code: 'EACCES' });
      await profiles.saveProfile({ profileId, storageState: originalState });
      await expectPrivateProfile(storagePath);
    } finally {
      await chmod(sibling, 0o700);
    }
  });

  it.each([1, 3])('publishes complete private profiles in rename order after %i overlapping saves', async (overlappingSaves) => {
    const artifactRoot = `concurrent-${overlappingSaves}`;
    const { profiles, storagePath } = fixture(artifactRoot);
    const first = writeInChild(artifactRoot, originalState, 'pause', {
      mask: 0o000, pauseBeforeRenames: overlappingSaves,
    });

    for (let index = 0; index < overlappingSaves; index += 1) {
      const pendingRename = waitForRename(first);
      if (index > 0) first.child.send('rename');
      const temporaryPath = await pendingRename;
      await expectPrivateProfile(temporaryPath);

      await profiles.saveProfile({ profileId, storageState: replacementState });
      await expectMissing(temporaryPath);
      await expectPublishedProfile(profiles, storagePath, replacementState, { onlyFile: false });
    }

    first.child.send('rename');
    await expectWriterPublished(first, profiles, storagePath, originalState);
  }, 20_000);

  it.each([
    ['rejects repeatedly removed temporary files and retains the previous profile', 'remove', originalState],
    ['publishes a replacement after a slow first write is swept once', 'remove-once', replacementState],
    ['publishes a replacement after two slow writes are swept', 'remove-twice', replacementState],
  ] as const)('%s', async (_label, action, expectedState) => {
    const artifactRoot = `write-${action}`;
    const { profiles, storagePath } = fixture(artifactRoot);
    await profiles.saveProfile({ profileId, storageState: originalState });
    const writer = writeInChild(artifactRoot, replacementState, action);
    await expectWriterPublished(writer, profiles, storagePath, expectedState);
  });
});
