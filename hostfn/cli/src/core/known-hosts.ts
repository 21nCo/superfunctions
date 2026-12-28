import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { dirname, join } from 'path';
import { DEFAULT_SSH_PORT } from './server-address.js';

/** One usable line of a known_hosts file (see sshd(8), SSH_KNOWN_HOSTS FILE FORMAT) */
export interface KnownHost {
  /** File the line is in; undefined for the HOSTFN_KNOWN_HOSTS setting */
  file?: string;
  line: number;
  key: Buffer;
  fingerprint: string;
  verifiable: boolean;
  revoked: boolean;
  /** The line can cover other names too: a pattern such as *.example.com, or a list */
  shared: boolean;
}

/** HostFn's own file. The user's known_hosts is read and never written. */
export function hostfnKnownHostsPath(): string {
  return join(homedir(), '.hostfn', 'known_hosts');
}

function knownHostsFiles(): string[] {
  const ssh = join(homedir(), '.ssh');
  return [
    join(ssh, 'known_hosts'),
    join(ssh, 'known_hosts2'),
    hostfnKnownHostsPath(),
    '/etc/ssh/ssh_known_hosts',
    '/etc/ssh/ssh_known_hosts2',
  ];
}

/** The name OpenSSH files a server under: the port is part of it unless it is 22 */
export function knownHostName(host: string, port: number): string {
  const name = host.toLowerCase();
  return port === DEFAULT_SSH_PORT ? name : `[${name}]:${port}`;
}

/** The type a public key names itself, or undefined when it is not a plain key type */
export function keyType(key: Buffer): string | undefined {
  if (key.length < 4) return undefined;
  const type = key.subarray(4, 4 + key.readUInt32BE(0)).toString('latin1');
  return /^[\w@.-]+$/.test(type) ? type : undefined;
}

/** The fingerprint as ssh and ssh-keygen show it */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function knownHostLine(name: string, key: Buffer): string {
  return `${name} ${keyType(key)} ${key.toString('base64')}`;
}

/** OpenSSH matches the host field and parses the public key before reporting its fingerprint. */
export function findKnownHosts(text: string | Buffer, name: string, file?: string): KnownHost[] {
  const directory = mkdtempSync(join(tmpdir(), 'hostfn-known-hosts-'));
  const snapshot = join(directory, 'known_hosts');
  try {
    // OpenSSH and the line-number lookup must see the same private snapshot.
    writeFileSync(snapshot, text, { mode: 0o600 });
    const lookup = spawnSync('ssh-keygen', ['-F', name, '-l', '-E', 'sha256', '-f', snapshot], {
      encoding: 'utf-8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 5_000,
    });
    if (lookup.error && (lookup.error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('OpenSSH ssh-keygen is required to read known_hosts. Install OpenSSH and try again.');
    }
    if (!lookup.error && lookup.status === 1 && !lookup.stderr && !lookup.stdout) return [];
    if (lookup.error || lookup.status !== 0 || lookup.stderr) {
      throw new Error('OpenSSH could not read the server pins. Nothing was sent.');
    }

    const source = text.toString().split('\n');
    const output = lookup.stdout.trimEnd().split('\n');
    const heading = '# Host ' + name + ' found: line ';
    const found: KnownHost[] = [];
    for (let index = 0; index < output.length; index += 2) {
      const header = output[index];
      const line = Number(header.startsWith(heading) && header.slice(heading.length).match(/^\d+/)?.[0]);
      const digest = output[index + 1]?.slice(name.length + 1).split(' ')[1];
      const fields = source[line - 1]?.trimStart().split(/[ \t]+/);
      const marker = fields?.[0].startsWith('@') ? fields.shift() : undefined;
      const [patterns, type, encoded] = fields ?? [];
      if (!encoded || !output[index + 1]?.startsWith(name + ' ') || !digest?.match(/^SHA256:[A-Za-z0-9+/]{43}$/)) {
        throw new Error('OpenSSH returned an unreadable server pin. Nothing was sent.');
      }
      const key = Buffer.from(encoded, 'base64');
      found.push({
        file, line, key, fingerprint: digest,
        // An authority can identify a certificate but is never itself a host pin.
        verifiable: marker !== '@cert-authority' && keyType(key) === type && fingerprint(key) === digest,
        revoked: marker === '@revoked',
        shared: /[*?,]/.test(patterns),
      });
    }
    return found;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** What this machine remembers about a server, from the user's files and HostFn's own */
export function readKnownHosts(name: string): KnownHost[] {
  let readFile = false;
  const known = knownHostsFiles().flatMap(file => {
    let text: Buffer;
    try {
      text = readFileSync(file);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
      throw error;
    }
    readFile = true;
    return findKnownHosts(text, name, file);
  });
  return readFile ? known : findKnownHosts('', name);
}

/** Recheck the pins and, if still needed, append one line under the same writer lock. */
export function rememberKnownHost(name: string, key: Buffer, shouldRemember: (known: KnownHost[]) => boolean): void {
  const file = hostfnKnownHostsPath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(
      `HostFn known_hosts is locked. Retry after the other confirmation finishes.\n` +
      `If the lock persists after all HostFn processes exit, remove the empty directory ${lock}.`
    );
  }
  try {
    if (!shouldRemember(readKnownHosts(name))) return;
    let existing = '';
    try {
      existing = readFileSync(file, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
    appendFileSync(file, `${separator}${knownHostLine(name, key)}\n`, { mode: 0o600 });
  } finally {
    rmdirSync(lock);
  }
}
