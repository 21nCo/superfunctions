import { expect, it } from 'vitest';
import { gone } from './process-gone.js';

const pid = 15;
const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const alive = () => {};

it.each(['ENOENT', 'ESRCH'])('reports a process reaped between the signal probe and the stat read as gone (%s)', code => {
  const calls: string[] = [];
  expect(gone(pid, {
    platform: 'linux',
    probe: () => { calls.push('probe'); },
    readStat: () => { calls.push('stat'); return fail(code)(); },
  })).toBe(true);
  expect(calls).toEqual(['probe', 'stat']);
});

it('does not report a process as gone when its stat cannot be read for another reason', () => {
  expect(gone(pid, { platform: 'linux', probe: alive, readStat: fail('EACCES') })).toBe(false);
});

it.each([null, undefined])('does not report a process as gone when its stat read throws %s', thrown => {
  expect(gone(pid, { platform: 'linux', probe: alive, readStat: () => { throw thrown; } })).toBe(false);
});

it.each([['S', false], ['R', false], ['Z', true], ['X', true]])('judges a signalable process by its stat state (%s)', (state, expected) => {
  expect(gone(pid, { platform: 'linux', probe: alive, readStat: () => `${pid} (node (child) x) ${state} 1 14 14 0` })).toBe(expected);
});

it.each([['ESRCH', true], ['EPERM', false]])('judges a failed signal probe by its error (%s)', (code, expected) => {
  expect(gone(pid, { platform: 'linux', probe: fail(code), readStat: fail('EACCES') })).toBe(expected);
});

it('does not read stat outside Linux', () => {
  expect(gone(pid, { platform: 'darwin', probe: alive, readStat: fail('ENOENT') })).toBe(false);
});

it('reports the running test process as not gone with the real probe and read', () => {
  expect(gone(process.pid)).toBe(false);
});
