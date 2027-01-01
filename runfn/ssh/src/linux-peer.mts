import { readFile, readdir, readlink } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { endianness } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const loopback = '127.0.0.1';
const procLoopback = endianness() === 'LE' ? '0100007F' : '7F000001';
const proofTimeoutMs = 500;
const acceptPollMs = 10;
const positiveDecimal = /^[1-9]\d*$/;

export interface PeerValidatorOptions {
  readFile?: (path: string) => Promise<string>;
  readdir?: (path: string) => Promise<readonly string[]>;
  readlink?: (path: string) => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type PeerValidator = (socket: Socket, cgroupPath: string) => Promise<boolean>;

function validCgroupPath(path: string): boolean {
  if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)) return false;
  return path.slice(1).split('/').every((part) => part && part !== '.' && part !== '..');
}

function procEndpoint(port: number): string {
  return `${procLoopback}:${port.toString(16).toUpperCase().padStart(4, '0')}`;
}

function validPort(port: number | undefined): port is number {
  return port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535;
}

function serverInode(table: string, server: string, client: string): string | undefined {
  let inode: string | undefined;
  for (const line of table.split('\n')) {
    const [, local, remote, state, , , , , , entryInode] = line.trim().split(/\s+/);
    if (local !== server || remote !== client || state !== '01') continue;
    if (inode !== undefined || !entryInode || !/^\d+$/.test(entryInode)) {
      throw new Error('Unverifiable TCP tuple');
    }
    inode = entryInode;
  }
  // Linux can list the established connection before accept installs a descriptor.
  return inode && positiveDecimal.test(inode) ? inode : undefined;
}

function processStart(stat: string, pid: string): string {
  // The command name can itself contain spaces and closing parentheses.
  const commandEnd = stat.lastIndexOf(')');
  const start = stat.slice(commandEnd + 1).trim().split(/\s+/)[19];
  if (!stat.startsWith(`${pid} (`) || commandEnd < 0 || !start || !/^\d+$/.test(start)) {
    throw new Error('Unverifiable process identity');
  }
  return start;
}

/** A process can hide its open files from its own user. */
async function whileReadable<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    return undefined;
  }
}

async function whilePresent<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
    return undefined;
  }
}

/** Verify a connected socket before the caller pipes or writes application data. */
export function createPeerValidator({
  readFile: readText = (path) => readFile(path, 'utf8'),
  readdir: listNames = readdir,
  readlink: readLink = readlink,
  now = () => performance.now(),
  sleep = (ms) => delay(ms),
}: PeerValidatorOptions = {}): PeerValidator {
  return async (socket, cgroupPath) => {
    const { localPort, remotePort } = socket;
    const sameConnection = () => !socket.destroyed && socket.readyState === 'open'
      && socket.localAddress === loopback && socket.remoteAddress === loopback
      && socket.localPort === localPort && socket.remotePort === remotePort;
    if (!validPort(localPort) || !validPort(remotePort) || localPort === remotePort
      || !validCgroupPath(cgroupPath) || !sameConnection()) return false;

    const server = procEndpoint(remotePort);
    const client = procEndpoint(localPort);
    const cgroupProcs = `/sys/fs/cgroup${cgroupPath}/cgroup.procs`;
    const deadline = now() + proofTimeoutMs;
    const proof = new AbortController();
    const active = () => !proof.signal.aborted && now() < deadline && sameConnection();
    const read = <T,>(operation: (path: string) => Promise<T>, path: string): Promise<T> => {
      if (!active()) throw new Error('Peer proof interrupted');
      return operation(path);
    };

    const getInode = async () => serverInode(await read(readText, '/proc/net/tcp'), server, client);
    const inCgroup = async (proc: string) => {
      const entries = (await read(readText, `${proc}/cgroup`)).split('\n');
      const unified = entries.filter((line) => line.startsWith('0::'));
      return unified.length === 1 && unified[0] === `0::${cgroupPath}`;
    };
    const getStart = async (proc: string, pid: string) => processStart(await read(readText, `${proc}/stat`), pid);

    const ownerIn = async (pid: string, proc: string, target: string) => {
      const start = await whilePresent(() => getStart(proc, pid));
      if (start === undefined || !await whilePresent(() => inCgroup(proc))) return undefined;
      const names = await whilePresent(() => read(listNames, `${proc}/fd`));
      for (const fd of names ?? []) {
        if (!/^\d+$/.test(fd)) continue;
        const fdPath = `${proc}/fd/${fd}`;
        if (await whilePresent(() => read(readLink, fdPath)) === target) return { pid, proc, start, fdPath };
      }
      return undefined;
    };

    const findOwner = async (inode: string) => {
      const pids = new Set((await read(readText, cgroupProcs)).trim().split(/\s+/).filter(Boolean));
      const target = `socket:[${inode}]`;
      let owner: Awaited<ReturnType<typeof ownerIn>>;
      for (const pid of pids) {
        if (!positiveDecimal.test(pid)) throw new Error('Unverifiable cgroup membership');
        const proc = `/proc/${pid}`;
        // An unreadable process proves nothing. Without another owner the proof fails.
        const found = await whileReadable(() => ownerIn(pid, proc, target));
        if (!found) continue;
        if (owner) throw new Error('Ambiguous TCP socket owner');
        owner = found;
      }
      return owner;
    };

    const verify = async () => {
      while (active()) {
        const inode = await getInode();
        const owner = inode && await findOwner(inode);
        if (owner) {
          return await getInode() === inode
            && await read(readLink, owner.fdPath) === `socket:[${inode}]`
            && await inCgroup(owner.proc)
            && await getStart(owner.proc, owner.pid) === owner.start
            && active();
        }
        if (!active()) break;
        await sleep(Math.min(acceptPollMs, deadline - now()));
      }
      return false;
    };

    try {
      return await Promise.race([delay(proofTimeoutMs, false, { signal: proof.signal }), verify()]);
    } catch {
      return false;
    } finally {
      proof.abort();
    }
  };
}
