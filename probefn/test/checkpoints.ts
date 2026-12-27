import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';

import type { CheckpointPaths } from '@probefn/storage';

export async function readCheckpointJson<T = unknown>(root: string, file: string): Promise<T> {
  return JSON.parse(await readFile(path.resolve(root, file), 'utf8')) as T;
}

export async function expectCheckpointFilesAbsent(root: string, paths: CheckpointPaths): Promise<void> {
  for (const file of Object.values(paths)) {
    await expect(access(path.resolve(root, file))).rejects.toMatchObject({ code: 'ENOENT' });
  }
}

export function expectCpuTimeBelow(start: NodeJS.CpuUsage, limitMs: number): void {
  const { user, system } = process.cpuUsage(start);
  expect((user + system) / 1000).toBeLessThan(limitMs);
}
