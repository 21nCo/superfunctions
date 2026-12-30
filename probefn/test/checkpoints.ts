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

/**
 * Check that processor time grows with the input and not faster. One run on 1 MiB is compared with eight runs on an
 * eighth of it, in the same test on the same machine. Linear work takes about the same time both ways, quadratic work
 * up to eight times as long. There are always six rounds. The first warms up, and the fastest of the other five counts,
 * since other processes can only add time. `maxMs` limits the fastest run on 1 MiB, so linear work that became slow
 * fails too.
 */
export async function expectLinearCpuTime(
  prepare: (size: number) => () => unknown, maxGrowth = 2.5, maxMs = 500,
): Promise<void> {
  const size = 1024 * 1024;
  const [whole, part] = [prepare(size), prepare(size / 8)];
  const measure = async (run: () => unknown, times: number) => {
    const start = process.cpuUsage();
    for (let index = 0; index < times; index++) await run();
    const { user, system } = process.cpuUsage(start);
    return (user + system) / 1000;
  };
  let wholeMs = Infinity;
  let partsMs = Infinity;
  for (let round = 0; round < 6; round++) {
    const parts = round % 2 ? await measure(part, 8) : undefined;
    const current = await measure(whole, 1);
    const currentParts = parts ?? await measure(part, 8);
    if (round === 0) continue;
    wholeMs = Math.min(wholeMs, current);
    partsMs = Math.min(partsMs, currentParts);
  }
  const times = `${wholeMs} ms for 1 MiB, ${partsMs} ms for eight times an eighth of it`;
  expect(wholeMs / partsMs, times).toBeLessThan(maxGrowth);
  expect(wholeMs, times).toBeLessThan(maxMs);
}
