import { createHash, createHmac, createPublicKey } from 'crypto';
import { appendFileSync, mkdirSync, readFileSync, rmdirSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import ssh2 from 'ssh2';
import { DEFAULT_SSH_PORT } from './server-address.js';

/** One usable line of a known_hosts file (see sshd(8), SSH_KNOWN_HOSTS FILE FORMAT) */
export interface KnownHost {
  /** File the line is in; undefined for the HOSTFN_KNOWN_HOSTS setting */
  file?: string;
  line: number;
  key: Buffer;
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

function decodeBase64(encoded: string): Buffer | undefined {
  // Buffer accepts stray characters and noncanonical padding by default.
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  const decoded = Buffer.from(encoded, 'base64');
  return decoded.toString('base64') === encoded ? decoded : undefined;
}

function decodeHostKey(type: string, encoded: string): Buffer | undefined {
  const key = decodeBase64(encoded);
  if (!key || keyType(key) !== type) return undefined;
  try {
    const parsed = ssh2.utils.parseKey(key);
    // The public-key parser can ignore surplus bytes. Require the complete wire key.
    if (parsed instanceof Error || !parsed.getPublicSSH().equals(key)) return undefined;
    createPublicKey(parsed.getPublicPEM());
    return key;
  } catch {
    return undefined;
  }
}

function matchesHashedName(field: string, name: string): boolean {
  const [, version, encodedSalt, hash, extra] = field.split('|');
  if (version !== '1' || !encodedSalt || !hash || extra !== undefined) return false;
  const salt = decodeBase64(encodedSalt);
  return salt?.length === 20 &&
    createHmac('sha1', salt).update(name).digest('base64') === hash;
}

function matchesPattern(pattern: string, name: string): boolean {
  const source = pattern.toLowerCase()
    .replace(/[\\^$+.()|[\]{}]/g, '\\$&')
    .replace(/\*+/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${source}$`).test(name);
}

function matchesName(patterns: string, name: string): boolean {
  // OpenSSH matches a hash against the whole host field, outside pattern lists.
  if (patterns.startsWith('|')) return matchesHashedName(patterns, name);
  let matched = false;
  for (const pattern of patterns.split(',')) {
    if (pattern.startsWith('!')) {
      if (matchesPattern(pattern.slice(1), name)) return false;
    } else if (matchesPattern(pattern, name)) {
      matched = true;
    }
  }
  return matched;
}

/** The lines in a known_hosts text that are about this server */
export function findKnownHosts(text: string, name: string, file?: string): KnownHost[] {
  const found: KnownHost[] = [];
  text.split('\n').forEach((content, index) => {
    const fields = content.trim().split(/\s+/);
    // A certificate authority is not itself a server's identity, and ssh2 cannot check certificates.
    const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
    const [patterns, type, encoded] = fields;
    if (!encoded || patterns.startsWith('#') || (marker && marker !== '@revoked')) return;
    if (!matchesName(patterns, name)) return;
    const key = decodeHostKey(type, encoded);
    if (!key) return;
    found.push({ file, line: index + 1, key, revoked: marker !== undefined, shared: /[*?,]/.test(patterns) });
  });
  return found;
}

/** What this machine remembers about a server, from the user's files and HostFn's own */
export function readKnownHosts(name: string): KnownHost[] {
  return knownHostsFiles().flatMap(file => {
    try {
      return findKnownHosts(readFileSync(file, 'utf-8'), name, file);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
      throw error;
    }
  });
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
