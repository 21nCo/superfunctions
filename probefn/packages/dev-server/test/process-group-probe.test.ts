import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { linuxGroupHasLiveMembers } from '../src/dev-server-manager.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fakeProc(tasks: Array<{ pid: number; state: string; pgrp: number; comm?: string }>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-proc-'));
  roots.push(root);
  for (const task of tasks) {
    await mkdir(path.join(root, String(task.pid)));
    // Real stat lines put the command in parentheses; it may contain spaces and ')'.
    await writeFile(path.join(root, String(task.pid), 'stat'), `${task.pid} (${task.comm ?? 'node'}) ${task.state} 1 ${task.pgrp} ${task.pgrp} 0 -1 4194560\n`);
  }
  await mkdir(path.join(root, 'self'));
  return root;
}

it('reports a Linux process group with only zombie or dead members as closed', async () => {
  const proc = await fakeProc([{ pid: 15, state: 'Z', pgrp: 14 }, { pid: 22, state: 'X', pgrp: 14 }, { pid: 30, state: 'S', pgrp: 99 }]);
  expect(linuxGroupHasLiveMembers(14, proc, 'linux')).toBe(false);
});

it('reports a Linux process group with a running or sleeping member as alive', async () => {
  const proc = await fakeProc([{ pid: 15, state: 'Z', pgrp: 14 }, { pid: 22, state: 'S', pgrp: 14, comm: 'node (child) x' }]);
  expect(linuxGroupHasLiveMembers(14, proc, 'linux')).toBe(true);
});

it('defers to the caller when /proc is unavailable or the platform is not Linux', async () => {
  expect(linuxGroupHasLiveMembers(14, path.join(os.tmpdir(), 'probefn-no-such-proc'), 'linux')).toBeUndefined();
  expect(linuxGroupHasLiveMembers(14, '/proc', 'darwin')).toBeUndefined();
});

it('skips tasks that vanished but treats an unreadable member as unknown', async () => {
  const proc = await fakeProc([{ pid: 15, state: 'Z', pgrp: 14 }]);
  // A task directory whose stat is gone (ENOENT) is skipped.
  await mkdir(path.join(proc, '16'));
  expect(linuxGroupHasLiveMembers(14, proc, 'linux')).toBe(false);
  // A member whose stat cannot be read for another reason may be alive.
  await mkdir(path.join(proc, '17', 'stat'), { recursive: true });
  expect(linuxGroupHasLiveMembers(14, proc, 'linux')).toBeUndefined();
});
