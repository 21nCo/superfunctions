import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ProbefnError } from '@probefn/contracts/errors';
import { ArtifactStore } from '@probefn/storage';

import { runMacosFlow } from '../src/macos-flow.js';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'probefn-macos-root-'));
  await writeFile(path.join(folder, 'file.txt'), 'not a folder');
  await mkdir(path.join(folder, 'unreadable'));
});

afterEach(async () => {
  await chmod(path.join(folder, 'unreadable'), 0o700);
  await rm(folder, { recursive: true, force: true });
});

async function refusal(repoRoot: string, flow: unknown): Promise<unknown> {
  return runMacosFlow({
    repoRoot, artifactStore: new ArtifactStore({ repoRoot }), flow, sessionId: 'sess_root', runId: 'run_root',
    helperPath: path.join(folder, 'no-helper'),
  }).then(() => { throw new Error('expected the flow to be refused'); }, (error: unknown) => error);
}

const validFlow = { version: 1, target: { kind: 'macos-app', bundleId: 'dev.probefn.fixture' }, steps: [{ command: 'app.quit' }] };

describe('macOS flow project folder', () => {
  it.each([
    { name: 'is missing', root: 'missing', cause: 'ENOENT' },
    { name: 'is a file', root: 'file.txt', cause: undefined },
    { name: 'is below a file', root: 'file.txt/project', cause: 'ENOTDIR' },
    { name: 'cannot be read', root: 'unreadable', cause: 'EACCES' },
  ])('refuses a root that $name and writes nothing', async ({ root, cause }) => {
    // The superuser and Windows ignore the mode bits this case depends on.
    if (cause === 'EACCES' && (process.platform === 'win32' || process.getuid?.() === 0)) return;
    const repoRoot = path.join(folder, root);
    await chmod(path.join(folder, 'unreadable'), 0o000);

    // A second call gets the same answer, so the first one claimed nothing.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await refusal(repoRoot, validFlow);
      expect(error).toBeInstanceOf(ProbefnError);
      expect(error).toMatchObject({ code: 'E_CONFIG_INVALID', message: 'repoRoot must be an existing folder.', retryable: false });
      expect((error as ProbefnError).details).toEqual({ repoRoot });
      expect(((error as ProbefnError).cause as NodeJS.ErrnoException | undefined)?.code).toBe(cause);
    }

    await chmod(path.join(folder, 'unreadable'), 0o700);
    expect((await readdir(folder, { recursive: true })).sort()).toEqual(['file.txt', 'unreadable']);
  });

  it('reports an invalid flow before a missing root', async () => {
    const error = await refusal(path.join(folder, 'missing'), { ...validFlow, steps: 'none' });
    expect(error).toMatchObject({ code: 'E_CONFIG_INVALID' });
    expect((error as ProbefnError).message).not.toContain('repoRoot');
  });
});
