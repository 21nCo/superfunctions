import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { createJiti } from 'jiti';

const [repoRoot, artifactRoot, profileId, serializedState, action, serializedOptions] = process.argv.slice(2);
const { mask = 0o022, pauseBeforeRenames = 1, sourceStorageStatePath, stagingAcl } = JSON.parse(serializedOptions);
process.umask(mask);

let renameAttempts = 0;
const removedRenames = { remove: Infinity, 'remove-once': 1, 'remove-twice': 2 }[action] ?? 0;
if (action === 'pause' || removedRenames > 0) {
  const rename = fs.rename;
  fs.rename = async (temporaryPath, targetPath) => {
    if (String(targetPath).endsWith('/storage-state.json')) {
      renameAttempts += 1;
      if (renameAttempts <= removedRenames) {
        await fs.unlink(temporaryPath);
      } else if (action === 'pause' && renameAttempts <= pauseBeforeRenames) {
        process.send(temporaryPath);
        await once(process, 'message');
      }
    }
    await rename(temporaryPath, targetPath);
  };
}

const sourcePath = sourceStorageStatePath && path.join(repoRoot, sourceStorageStatePath);
let sourceOpens = 0;
let sourceReads = 0;
if (sourcePath) {
  for (const method of ['readFile', 'copyFile']) {
    const original = fs[method];
    fs[method] = (input, ...args) => {
      assert.notEqual(input, sourcePath, `Import should avoid ${method} on the source.`);
      return original(input, ...args);
    };
  }
}

const open = fs.open;
let stagingPath;
let sweptStaging = false;
if (stagingAcl === 'retain' || stagingAcl === 'sweep') {
  const run = promisify(childProcess.execFile);
  childProcess.execFile = Object.assign(childProcess.execFile.bind(childProcess), {
    [promisify.custom]: async (command, args, ...options) => {
      if (stagingAcl === 'retain' && command === '/bin/chmod' && args[0] === '-N' && args[1] === stagingPath) {
        // Simulate chmod reporting success while the staging ACL remains on disk.
        return { stdout: '', stderr: '' };
      }
      if (stagingAcl === 'sweep' && !sweptStaging && command === '/bin/ls' && args.includes(stagingPath)) {
        sweptStaging = true;
        await fs.unlink(stagingPath);
      }
      return run(command, args, ...options);
    },
  });
}

fs.open = async (...args) => {
  const file = await open(...args);
  if (args[0] === sourcePath) {
    sourceOpens += 1;
    const read = file.read.bind(file);
    file.read = (buffer, offset, length, position) => {
      assert.ok(length > 0 && length <= 64 * 1024, 'Import should read at most 64 KiB at a time.');
      sourceReads += 1;
      return read(buffer, offset, length, position);
    };
  }
  if (String(args[0]).includes('/auth-profiles/')) {
    assert.equal((await file.stat()).mode & 0o777, 0o600);
    if (sourcePath) {
      // A short write must leave the rest of the chunk for the next write.
      const write = file.write.bind(file);
      file.write = (buffer, offset, length, position) => write(buffer, offset, Math.min(length, 8192), position);
    }
    if (action === 'widen') {
      const sync = file.sync.bind(file);
      file.sync = async () => {
        await sync();
        await file.chmod(0o644);
      };
    }
    if (stagingAcl) {
      stagingPath = args[0];
      // Model a staging inode with an ACE even after the parent directories are scrubbed.
      execFileSync('/bin/chmod', ['+a', 'everyone allow read', stagingPath]);
      const method = sourcePath ? 'write' : 'writeFile';
      const write = file[method].bind(file);
      file[method] = (...writeArgs) => {
        assert.notEqual(stagingAcl, 'retain', 'The writer must fail before writing with a retained ACE.');
        const listing = execFileSync('/bin/ls', ['-lde', stagingPath], { encoding: 'utf8' });
        assert.doesNotMatch(listing, /^\s+\d+:/m, 'The staging ACL must be empty before writing.');
        file[method] = write;
        return write(...writeArgs);
      };
    }
  }
  return file;
};

syncBuiltinESMExports();
const { AuthProfileStore } = await createJiti(import.meta.url).import('../../src/auth-profiles.ts');
const { ArtifactStore } = await import('@probefn/storage');
const profiles = new AuthProfileStore({ repoRoot, artifactStore: new ArtifactStore({ repoRoot, artifactRoot }) });
if (action === 'pause' || removedRenames > 0) {
  Object.defineProperty(performance, 'now', { value: () => renameAttempts * 60_000 });
}
const saved = sourceStorageStatePath
  ? profiles.saveProfileFromPath({ profileId, sourceStorageStatePath })
  : profiles.saveProfile({ profileId, storageState: JSON.parse(serializedState) });
if (action === 'widen' || stagingAcl === 'retain') {
  await assert.rejects(saved, { code: 'E_STORAGE_WRITE_FAILED', retryable: false });
} else if (action === 'remove') {
  await assert.rejects(saved, (error) => (
    error.code === 'E_STORAGE_WRITE_FAILED' && error.retryable === true && error.cause?.code === 'ENOENT'
  ));
  assert.equal(renameAttempts, 32, 'The writer should stop after 32 missing-temp attempts.');
} else {
  await saved;
  if (stagingAcl === 'sweep') assert.ok(sweptStaging, 'The staging file should be swept during ACL verification.');
  if (removedRenames > 0) {
    assert.equal(renameAttempts, removedRenames + 1, 'The writer should publish on the first rename without a sweep.');
  }
  if (sourcePath) {
    assert.equal(sourceOpens, removedRenames + 1, 'The writer should reopen the source for each attempt.');
    assert.ok(sourceReads > 4 * sourceOpens, 'The writer should read the source in multiple chunks.');
  }
}
process.disconnect();
