import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, chmod, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, stat, symlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { createProbefnError } from '@probefn/contracts/errors';
import { ArtifactStore, assertArtifactIdentifier, assertRepositoryRelativePath } from '@probefn/storage';

const PROFILE_PUBLISH_ATTEMPTS = 32;
const PROFILE_IMPORT_CHUNK_BYTES = 64 * 1024;
const PROFILE_STAGING_MARKER_NAME = /^\.pfm-([A-Za-z0-9_-]{12})$/;
// Interrupted writes from the preceding format still need to be swept.
const LEGACY_PROFILE_STAGING_NAME = /^storage-state\.json\.tmp-[1-9]\d*-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const activeProfileWrites = new Set<string>();
const execFileAsync = promisify(execFile);

export interface PlaywrightStorageState {
  cookies: unknown[];
  origins: unknown[];
}

export interface AuthProfileStoreOptions {
  repoRoot: string;
  artifactStore: ArtifactStore;
}

export interface SavedAuthProfile {
  profileId: string;
  storageStatePath: string;
}

export interface LoadedAuthProfile extends SavedAuthProfile {
  storageState: PlaywrightStorageState;
}

export class AuthProfileStore {
  private readonly repoRoot: string;
  private readonly artifactStore: ArtifactStore;

  public constructor(options: AuthProfileStoreOptions) {
    this.repoRoot = options.repoRoot;
    this.artifactStore = options.artifactStore;
  }

  public getProfileStorageStatePath(profileId: string): string {
    return path.posix.join(
      this.artifactStore.getArtifactRoot(),
      'auth-profiles',
      sanitizeSegment(profileId),
      'storage-state.json',
    );
  }

  public getSessionStorageStatePath(runId: string): string {
    return path.posix.join(
      this.artifactStore.getRunPaths(runId).runRoot,
      'session-storage',
      'storage-state.json',
    );
  }

  public async saveProfile(
    input: {
      profileId: string;
      storageState: PlaywrightStorageState;
    },
  ): Promise<SavedAuthProfile> {
    const storageStatePath = this.getProfileStorageStatePath(input.profileId);
    const contents = `${JSON.stringify(input.storageState, null, 2)}\n`;
    await this.writeProfile(storageStatePath, (file) => file.writeFile(contents));
    return {
      profileId: input.profileId,
      storageStatePath,
    };
  }

  public async saveProfileFromPath(
    input: {
      profileId: string;
      sourceStorageStatePath: string;
    },
  ): Promise<SavedAuthProfile> {
    const storageStatePath = this.getProfileStorageStatePath(input.profileId);
    await this.assertExists(input.sourceStorageStatePath, 'sourceStorageStatePath');
    assertRepositoryRelativePath(storageStatePath);
    const sourcePath = path.resolve(this.repoRoot, input.sourceStorageStatePath);
    await this.writeProfile(storageStatePath, (file) => copyProfileContents(sourcePath, file), sourcePath);
    return {
      profileId: input.profileId,
      storageStatePath,
    };
  }

  public async loadProfile(profileId: string): Promise<LoadedAuthProfile> {
    const storageStatePath = this.getProfileStorageStatePath(profileId);
    try {
      const storageState = JSON.parse(
        await readFile(path.resolve(this.repoRoot, storageStatePath), 'utf8'),
      ) as PlaywrightStorageState;
      return {
        profileId,
        storageStatePath,
        storageState,
      };
    } catch (error) {
      if (isMissing(error)) {
        throw createProbefnError({
          code: 'E_AUTH_PROFILE_NOT_FOUND',
          message: `Auth profile ${profileId} was not found.`,
          retryable: false,
          details: {
            authProfileId: profileId,
          },
        });
      }

      throw error;
    }
  }

  public async initializeSessionStorageFromProfile(
    input: {
      profileId: string;
      runId: string;
    },
  ): Promise<SavedAuthProfile> {
    const storageStatePath = this.getSessionStorageStatePath(input.runId);
    const loaded = await this.loadProfile(input.profileId);
    await this.artifactStore.importArtifactFile(storageStatePath, path.resolve(this.repoRoot, loaded.storageStatePath));
    return {
      profileId: input.profileId,
      storageStatePath,
    };
  }

  public async writeSessionStorageState(
    input: {
      runId: string;
      storageState: PlaywrightStorageState;
    },
  ): Promise<string> {
    const storageStatePath = this.getSessionStorageStatePath(input.runId);
    await this.artifactStore.writeArtifact(storageStatePath, `${JSON.stringify(input.storageState, null, 2)}\n`);
    return storageStatePath;
  }

  public async hasStorageStatePath(storageStatePath: string | undefined): Promise<boolean> {
    if (!storageStatePath) {
      return false;
    }

    try {
      await this.assertExists(storageStatePath, 'storageStatePath');
      return true;
    } catch (error) {
      const probefnError =
        error &&
        typeof error === 'object' &&
        'code' in error
          ? (error as { code?: string })
          : null;
      if (probefnError?.code === 'E_STORAGE_WRITE_FAILED') {
        return false;
      }

      throw error;
    }
  }

  private async writeProfile(
    relativePath: string,
    writeContents: (file: FileHandle) => Promise<void>,
    sourcePath?: string,
  ): Promise<void> {
    const absolutePath = path.resolve(this.repoRoot, relativePath);
    const profileDirectory = path.dirname(absolutePath);
    const profilesDirectory = path.dirname(profileDirectory);
    try {
      await mkdir(path.dirname(profilesDirectory), { recursive: true });
      await ensurePrivateDirectory(profilesDirectory, relativePath);
      await ensurePrivateDirectory(profileDirectory, relativePath);

      for (let attempt = 1; ; attempt += 1) {
        const stagingId = process.platform === 'win32' ? undefined : randomBytes(9).toString('base64url');
        // On POSIX, both names are shorter than storage-state.json so the same paths fit.
        const temporaryName = stagingId
          ? `.pfa-${stagingId}`
          : `${path.basename(absolutePath)}.tmp-${process.pid}-${randomUUID()}`;
        const temporaryPath = path.join(profileDirectory, temporaryName);
        // Track the name so directory aliases resolve to the same active write.
        activeProfileWrites.add(temporaryName);
        let created = false;
        let markerPath: string | undefined;
        try {
          const file = await open(temporaryPath, 'wx', 0o600);
          created = true;
          try {
            if (process.platform !== 'darwin' || await clearStagingAcl(temporaryPath, relativePath, file)) {
              if (stagingId) {
                // Publish the inode marker before writing any credential bytes.
                const marker = path.join(profileDirectory, `.pfm-${stagingId}`);
                await symlink(stagingIdentity(await file.stat({ bigint: true })), marker);
                markerPath = marker;
              }
              await writeContents(file);
              await file.sync();
              // Check the inode about to be published, even if another save replaces the target.
              if (process.platform !== 'win32' && ((await file.stat()).mode & 0o077) !== 0) {
                throw createProbefnError({
                  code: 'E_STORAGE_WRITE_FAILED',
                  message: 'Auth profile storage state has group or other permissions.',
                  retryable: false,
                  details: { path: relativePath },
                });
              }
            }
          } finally {
            await file.close();
          }
          try {
            await rename(temporaryPath, absolutePath);
          } catch (error) {
            if (!isMissing(error)) throw error;
            // Another save may have swept this temp. Start again with a fresh file.
            if (attempt < PROFILE_PUBLISH_ATTEMPTS) continue;
            throw createProbefnError({
              code: 'E_STORAGE_WRITE_FAILED',
              message: 'Auth profile temporary file went missing before publication.',
              retryable: true,
              details: { path: relativePath },
              cause: error,
            });
          }
          created = false;
          return;
        } finally {
          if (created) await rm(temporaryPath, { force: true }).catch(() => undefined);
          if (markerPath) await rm(markerPath, { force: true }).catch(() => undefined);
          activeProfileWrites.delete(temporaryName);
        }
      }
    } finally {
      // If cleanup sweeps another writer, that writer can publish after this call's attempt.
      await sweepTemporaryProfileWrites(profilesDirectory, sourcePath);
    }
  }

  private async assertExists(relativePath: string, pathLabel: string): Promise<void> {
    assertRepositoryRelativePath(relativePath);
    try {
      await access(path.resolve(this.repoRoot, relativePath));
    } catch (error) {
      throw createProbefnError({
        code: 'E_STORAGE_WRITE_FAILED',
        message: `${pathLabel} does not exist.`,
        retryable: false,
        details: {
          path: relativePath,
        },
        cause: error,
      });
    }
  }
}

async function copyProfileContents(sourcePath: string, destination: FileHandle): Promise<void> {
  const source = await open(sourcePath, 'r');
  try {
    const buffer = Buffer.alloc(PROFILE_IMPORT_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return;

      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await destination.write(buffer, offset, bytesRead - offset, null);
        if (bytesWritten === 0) throw new Error('Auth profile import made no write progress.');
        offset += bytesWritten;
      }
    }
  } finally {
    await source.close();
  }
}

async function ensurePrivateDirectory(directory: string, relativePath: string): Promise<void> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32' && ((await stat(directory)).mode & 0o7777) !== 0o700) {
      await chmod(directory, 0o700);
    }
    if (process.platform === 'darwin') await clearExtendedAcl(directory);
  } catch (cause) {
    if (process.platform !== 'darwin') throw cause;
    throw profileAclError(relativePath, cause);
  }
}

async function clearStagingAcl(temporaryPath: string, relativePath: string, file: FileHandle): Promise<boolean> {
  try {
    await clearExtendedAcl(temporaryPath);
    return true;
  } catch (cause) {
    // A concurrent sweep can unlink the staging file during either command.
    // Skip the write and let rename take the normal missing-file retry path.
    if ((await file.stat().catch(() => undefined))?.nlink === 0) return false;
    throw profileAclError(relativePath, cause);
  }
}

async function clearExtendedAcl(absolutePath: string): Promise<void> {
  await execFileAsync('/bin/chmod', ['-N', absolutePath]);
  // In long format, ls -e prints each ACE on its own line. -q keeps the path on one line.
  const { stdout, stderr } = await execFileAsync('/bin/ls', ['-ldeq', absolutePath]);
  const listing = stdout.trimEnd();
  if (!listing || listing.includes('\n') || stderr) {
    throw new Error('Could not verify an empty macOS ACL.');
  }
}

function profileAclError(relativePath: string, cause: unknown) {
  return createProbefnError({
    code: 'E_STORAGE_WRITE_FAILED',
    message: 'Could not secure macOS auth profile permissions.',
    retryable: false,
    details: { path: relativePath },
    cause,
  });
}

function stagingIdentity(file: { dev: bigint; ino: bigint }): string {
  return `probefn-stage:${file.dev}:${file.ino}`;
}

async function sweepTemporaryProfileWrites(profilesDirectory: string, sourcePath?: string): Promise<void> {
  const source = sourcePath ? await stat(sourcePath, { bigint: true }).catch(() => undefined) : undefined;
  const sourceIdentity = source && stagingIdentity(source);
  // A failed listing or removal in one profile must allow the save to proceed.
  for (const profile of await readdir(profilesDirectory, { withFileTypes: true }).catch(() => [])) {
    if (!profile.isDirectory()) continue;
    const directory = path.join(profilesDirectory, profile.name);
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const marker = entry.isSymbolicLink() && PROFILE_STAGING_MARKER_NAME.exec(entry.name);
      const legacy = entry.isFile() && LEGACY_PROFILE_STAGING_NAME.test(entry.name);
      if (!marker && !legacy) continue;
      const temporaryName = marker ? `.pfa-${marker[1]}` : entry.name;
      if (activeProfileWrites.has(temporaryName)) continue;

      const markerPath = path.join(directory, entry.name);
      const identity = marker ? await readlink(markerPath).catch(() => '') : undefined;
      if (marker && (!identity || !/^probefn-stage:\d+:\d+$/.test(identity) || identity === sourceIdentity)) continue;

      const stagingPath = path.join(directory, temporaryName);
      const staging = await lstat(stagingPath, { bigint: true }).catch((error) => isMissing(error) ? null : undefined);
      if (staging === undefined) continue;
      if (staging?.isFile()) {
        const actualIdentity = stagingIdentity(staging);
        if (actualIdentity !== sourceIdentity && (legacy || actualIdentity === identity)) {
          try {
            await rm(stagingPath, { force: true });
          } catch {
            continue;
          }
        }
      }
      if (marker) await rm(markerPath, { force: true }).catch(() => undefined);
    }
  }
}

function sanitizeSegment(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (sanitized.length === 0) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: 'Auth profile identifiers must contain at least one safe character.',
      retryable: false,
    });
  }

  assertArtifactIdentifier(sanitized, 'Auth profile id');
  return sanitized;
}

function isMissing(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: string }).code === 'ENOENT',
  );
}
