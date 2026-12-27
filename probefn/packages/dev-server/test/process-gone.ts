import { readFileSync } from 'node:fs';

export interface ProcessGoneDeps {
  probe?: (pid: number) => void;
  readStat?: (pid: number) => string;
  platform?: NodeJS.Platform;
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null | undefined)?.code;

// A zombie has exited; it only lingers until something reaps it, which a
// container without a reaping init may never do for orphaned descendants.
function exited(pid: number, readStat: (pid: number) => string): boolean {
  try {
    const stat = readStat(pid);
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
    return state === 'Z' || state === 'X';
  } catch (error) {
    // Reaped between the signal probe and this read: ENOENT on open, ESRCH on read.
    return errorCode(error) === 'ENOENT' || errorCode(error) === 'ESRCH';
  }
}

export function gone(pid: number, {
  probe = target => { process.kill(target, 0); },
  readStat = target => readFileSync(`/proc/${target}/stat`, 'utf8'),
  platform = process.platform,
}: ProcessGoneDeps = {}): boolean {
  try { probe(pid); } catch (error) { return errorCode(error) === 'ESRCH'; }
  return platform === 'linux' && exited(pid, readStat);
}
