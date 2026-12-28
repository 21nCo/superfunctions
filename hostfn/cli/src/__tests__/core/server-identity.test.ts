import { spawnSync } from 'child_process';
import { createHmac } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { createServer, type AddressInfo } from 'net';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serverSetupCommand } from '../../commands/server/setup.js';
import { findKnownHosts } from '../../core/known-hosts.js';
import { checkServerIdentities, createSSHConnection, readServerIdentity } from '../../core/ssh.js';
import { NodeJSAdapter } from '../../runtimes/nodejs/index.js';
import { RuntimeRegistry } from '../../runtimes/registry.js';
import { Logger } from '../../utils/logger.js';
import { makeHome, makeKey, startServer, type TestHome, type TestKey, type TestServer } from './helpers.js';

const { ask, homeFolder } = vi.hoisted(() => ({ ask: vi.fn(), homeFolder: vi.fn() }));
// Setting HOME does not reach homedir() in a worker thread; without this the
// tests would write to the real home folder.
vi.mock('os', async load => ({ ...(await load<typeof import('os')>()), homedir: homeFolder }));
vi.mock('child_process', async load => {
  const actual = await load<typeof import('child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
vi.mock('inquirer', () => ({ default: { createPromptModule: () => ask, prompt: ask } }));

let home: TestHome;
let first: TestKey;
let second: TestKey;
let server: TestServer;
let shown: string;

function terminal(present: boolean) {
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    Object.defineProperty(stream, 'isTTY', { value: present, configurable: true });
  }
}

const target = (port = server.port) => `test-user@127.0.0.1:${port}`;
const name = (port = server.port) => `[127.0.0.1]:${port}`;

function hashedName(saltLength = 20): string {
  const salt = Buffer.alloc(saltLength, 1);
  const hash = createHmac('sha1', salt).update(name()).digest('base64');
  return `|1|${salt.toString('base64')}|${hash}`;
}

function unreadablePin(marker = ''): string {
  const type = 'ssh-test-unsupported';
  const length = Buffer.alloc(4);
  length.writeUInt32BE(type.length);
  const encoded = Buffer.concat([length, Buffer.from(type), Buffer.from('test-public-key')]).toString('base64');
  return `${marker}${hashedName()} ${type} ${encoded}\n`;
}

/** Connect, then hang up. Resolves only when HostFn signed in. */
async function connect(to = target(), options: { ci?: boolean } = {}) {
  const ssh = await createSSHConnection(to, options);
  ssh.disconnect();
  return ssh;
}

async function refusal(to = target(), options: { ci?: boolean } = {}): Promise<string> {
  const outcome = await connect(to, options).then(() => 'connected', (error: Error) => error.message);
  expect(outcome).not.toBe('connected');
  expect(server.signIns).toEqual([]);
  return outcome;
}

const streams = [process.stdin, process.stdout, process.stderr];
const ttys = streams.map(stream => Object.getOwnPropertyDescriptor(stream, 'isTTY'));

beforeEach(async () => {
  home = makeHome();
  first = makeKey(home.path, 'first');
  second = makeKey(home.path, 'second');
  server = await startServer([first]);
  homeFolder.mockReset().mockReturnValue(home.path);
  vi.stubEnv('CI', '');
  vi.stubEnv('HOSTFN_HOST', '');
  vi.stubEnv('HOSTFN_SSH_KEY', '');
  vi.stubEnv('HOSTFN_SSH_PASSWORD', 'test-password');
  vi.stubEnv('HOSTFN_KNOWN_HOSTS', '');
  shown = '';
  const capture = (text: unknown) => { shown += String(text); return true; };
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as typeof process.stderr.write);
  ask.mockReset();
  ask.mockResolvedValue({ accept: true });
  terminal(true);
});

afterEach(async () => {
  vi.mocked(process.stderr.write).mockRestore();
  vi.unstubAllEnvs();
  streams.forEach((stream, index) => {
    const original = ttys[index];
    if (original) Object.defineProperty(stream, 'isTTY', original);
    else delete (stream as { isTTY?: boolean }).isTTY;
  });
  await server.close();
  home.remove();
});

describe('at the terminal', () => {
  it('shows an unknown server, asks once and remembers the yes', async () => {
    await connect();
    expect(ask).toHaveBeenCalledTimes(1);
    for (const part of ['127.0.0.1', String(server.port), 'ssh-ed25519', first.fingerprint]) expect(shown).toContain(part);
    expect(server.signIns.length).toBeGreaterThan(0);
    expect(readFileSync(home.hostfnFile, 'utf-8')).toBe(`${name()} ${first.line}\n`);
    expect(statSync(home.hostfnFile).mode & 0o777).toBe(0o600);
    expect(existsSync(home.userFile)).toBe(false);

    await connect();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('stops on a no before any sign-in, and does not ask again in the same run', async () => {
    ask.mockResolvedValue({ accept: false });
    expect(await refusal()).toContain('not accepted');
    expect(await refusal()).toContain('not accepted');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it('accepts the identity in the user\'s own known_hosts without asking or writing', async () => {
    home.writeUserFile(`# my servers\n${name()} ${first.line} a comment\n`);
    await connect();
    expect(ask).not.toHaveBeenCalled();
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it('keeps an OpenSSH security-key pin even when HostFn cannot verify that key type', async () => {
    const field = (text: string) => {
      const data = Buffer.from(text);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      return Buffer.concat([length, data]);
    };
    const type = 'sk-ssh-ed25519@openssh.com';
    const publicPart = Buffer.from(first.line.split(' ')[1], 'base64').subarray(field('ssh-ed25519').length);
    const securityKey = Buffer.concat([field(type), publicPart, field('ssh:test')]);
    const pin = `${name()} ${type} ${securityKey.toString('base64')}\n`;
    home.writeUserFile(pin);

    expect(await refusal()).toContain(type);
    expect(ask).not.toHaveBeenCalled();
    expect(readFileSync(home.userFile, 'utf-8')).toBe(pin);
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it.each(['', '@revoked '])('keeps a pin using an unreadable key type (%j)', async marker => {
    home.writeUserFile(`# first line\n${unreadablePin(marker)}`);

    const message = await refusal();
    expect(message).toContain('ssh-test-unsupported');
    expect(message).toContain(`${home.userFile}, line 2`);
    if (marker) expect(message).toContain('revoked');
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([false, true])('accepts a matching readable pin alongside an unreadable pin (CI: %s)', async ci => {
    const pins = unreadablePin() + `${name()} ${first.line}\n`;
    if (ci) vi.stubEnv('HOSTFN_KNOWN_HOSTS', pins);
    else home.writeUserFile(pins);
    await connect(target(), { ci });
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuses an unreadable revocation even alongside a matching readable pin', async () => {
    home.writeUserFile(unreadablePin('@revoked ') + `${name()} ${first.line}\n`);
    expect(await refusal()).toContain('OpenSSH cannot read the revoked key');
    expect(ask).not.toHaveBeenCalled();
  });

  it('reads a matching OpenSSH record with CRLF output', () => {
    const host = 'host.example.test';
    vi.mocked(spawnSync).mockReturnValueOnce({
      pid: 1, output: [], signal: null, status: 0, stderr: '',
      stdout: `# Host ${host} found: line 2\r\n${host} ED25519 ${first.fingerprint}\r\n`,
    });
    expect(findKnownHosts(`# example\n${host} ${first.line}\n`, host)).toEqual([
      expect.objectContaining({ line: 2, fingerprint: first.fingerprint, verifiable: true }),
    ]);
  });

  it('reads the fingerprint of a pinned non-ASCII name', () => {
    const host = 'münchen.example.test';
    expect(findKnownHosts(`# example\n${host} ${first.line}\n`, host)).toEqual([
      expect.objectContaining({ line: 2, verifiable: true, fingerprint: first.fingerprint }),
    ]);
  });

  it.each([false, true])('leaves the certificate authority in place (plain pin: %s)', async plainPin => {
    const authority = `@cert-authority * ${first.line}\n`;
    home.writeUserFile(authority + (plainPin ? `${name()} ${second.line}\n` : ''));
    const message = await refusal();
    expect(message).not.toContain('edit line 1');
    if (plainPin) expect(message).toContain(second.fingerprint);
    else expect(message).toContain('certificate authority');
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([
    ['an invalid base64 character', (encoded: string) => `!${encoded}`],
    ['extra base64 padding', (encoded: string) => `${encoded}=`],
    ['trailing bytes', (encoded: string) =>
      Buffer.concat([Buffer.from(encoded, 'base64'), Buffer.from('extra')]).toString('base64')],
    ['a truncated key', (encoded: string) => Buffer.from(encoded, 'base64').subarray(0, -1).toString('base64')],
  ])('ignores public-key fields with %s', (_label, malformed) => {
    const [type, encoded] = first.line.split(' ');
    expect(findKnownHosts(`${name()} ${type} ${malformed(encoded)}`, name())).toEqual([]);
  });

  it.each([
    [20, 0],
    [19, 1],
  ])('only trusts hashed names with an OpenSSH salt (%i bytes)', async (saltLength, prompts) => {
    home.writeUserFile(`${hashedName(saltLength)} ${first.line}\n`);
    await connect();
    expect(ask).toHaveBeenCalledTimes(prompts);
  });

  it.each([
    ['a host list starting with the hash', (hash: string) => `${hash},${name()}`],
    ['a host list ending with the hash', (hash: string) => `other.example.test,${hash}`],
    ['an extra field', (hash: string) => `${hash}|extra`],
    ['an invalid salt encoding', (hash: string) => hash.replace('|1|', '|1|$')],
  ])('rejects a hashed host field with %s', async (_label, hostField) => {
    home.writeUserFile(`${hostField(hashedName())} ${first.line}\n`);
    ask.mockResolvedValue({ accept: false });
    expect(await refusal()).toContain('not accepted');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it.each(['user', 'hostfn'] as const)('stops when the identity in the %s file has changed', async which => {
    const file = which === 'user' ? home.userFile : home.hostfnFile;
    mkdirSync(dirname(file), { recursive: true });
    const text = `other.example.test ${first.line}\n${name()} ${second.line}\n`;
    writeFileSync(file, text);

    const message = await refusal();
    expect(message).toContain('has changed');
    expect(message).toContain(first.fingerprint);
    expect(message).toContain(second.fingerprint);
    expect(message).toContain(`ssh-keygen -R '${name()}' -f '${file}'`);
    expect(ask).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf-8')).toBe(text);
  });

  it('stops for a revoked key even when another line accepts it', async () => {
    home.writeUserFile(`${name()} ${first.line}\n@revoked * ${first.line}\n`);
    expect(await refusal()).toContain('revoked');
  });

  it('stops when the key is revoked while the confirmation is open', async () => {
    ask.mockImplementation(async () => {
      home.writeUserFile(`@revoked ${name()} ${first.line}\n`);
      return { accept: true };
    });
    const message = await refusal();
    expect(message).toContain('marked as revoked');
    expect(message).toContain(first.fingerprint);
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it('stops when a different key is pinned while the confirmation is open', async () => {
    const pin = `${name()} ${second.line}\n`;
    ask.mockImplementation(async () => {
      mkdirSync(dirname(home.hostfnFile), { recursive: true });
      writeFileSync(home.hostfnFile, pin);
      return { accept: true };
    });
    const message = await refusal();
    expect(message).toContain('has changed');
    expect(message).toContain(second.fingerprint);
    expect(readFileSync(home.hostfnFile, 'utf-8')).toBe(pin);
    expect(existsSync(`${home.hostfnFile}.lock`)).toBe(false);
  });

  it.each([false, true])('uses the same key pinned during confirmation (unreadable pin: %s)', async unreadable => {
    ask.mockImplementation(async () => {
      home.writeUserFile(`${name()} ${first.line}\n` + (unreadable ? unreadablePin() : ''));
      return { accept: true };
    });
    await connect();
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it('does not suggest removing entries if the confirmed key was pinned alongside another key', async () => {
    const alternate = makeKey(home.path, 'alternate', 'ecdsa');
    ask.mockImplementation(async () => {
      home.writeUserFile(`${name()} ${first.line}\n${name()} ${alternate.line}\n`);
      return { accept: true };
    });
    const message = await refusal();
    expect(message).toContain('Review the known_hosts entries');
    expect(message).not.toMatch(/remove|ssh-keygen/);
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it('stops before sign-in when another process is updating the pins', async () => {
    const lock = `${home.hostfnFile}.lock`;
    mkdirSync(lock, { recursive: true });
    expect(await refusal()).toContain('known_hosts is locked');
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(home.hostfnFile)).toBe(false);
  });

  it('does not take the identity of one port for another', async () => {
    home.writeUserFile(`127.0.0.1 ${second.line}\n[127.0.0.1]:1 ${second.line}\n`);
    await connect();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('does not prefer a kind of key only because one such key is revoked', async () => {
    const rsa = makeKey(home.path, 'rsa', 'rsa');
    const both = await startServer([first, rsa]);
    try {
      home.writeUserFile(`${name(both.port)} ${rsa.line}\n@revoked * ${second.line}\n`);
      await connect(target(both.port));
      expect(ask).not.toHaveBeenCalled();
    } finally {
      await both.close();
    }
  });

  it.each([
    ['a pattern', () => `[127.0.0.*]:${server.port}`],
    ['several names', () => `${name()},other.example.test`],
  ])('says that an entry with %s has to be edited by hand', async (_kind, names) => {
    home.writeUserFile(`${names()} ${second.line}\n`);
    const message = await refusal();
    expect(message).toContain(`edit line 1 of ${home.userFile} by hand`);
    expect(message).not.toContain('ssh-keygen -R');
  });

  it('asks the server for the kind of key it remembers', async () => {
    const rsa = makeKey(home.path, 'rsa', 'rsa');
    const both = await startServer([first, rsa]);
    try {
      home.writeUserFile(`${name(both.port)} ${rsa.line}\n`);
      await connect(target(both.port));
      expect(ask).not.toHaveBeenCalled();
    } finally {
      await both.close();
    }
  });

  it('stops when a different server answers after the yes', async () => {
    ask.mockImplementation(async () => {
      const { port } = server;
      await server.close();
      server = await startServer([second], port);
      return { accept: true };
    });
    const message = await refusal();
    expect(message).toContain('has changed');
    expect(message).toContain(second.fingerprint);
  });

  it('adds to its own file without touching what is there', async () => {
    mkdirSync(dirname(home.hostfnFile), { recursive: true });
    writeFileSync(home.hostfnFile, `other.example.test ${second.line}`);
    await connect();
    expect(readFileSync(home.hostfnFile, 'utf-8')).toBe(
      `other.example.test ${second.line}\n${name()} ${first.line}\n`,
    );
  });

  it('connects to an IPv6 address', async () => {
    const six = await startServer([first], 0, '::1');
    try {
      await connect(`test-user@[::1]:${six.port}`);
      expect(readFileSync(home.hostfnFile, 'utf-8')).toBe(`[::1]:${six.port} ${first.line}\n`);
      await connect(`test-user@[0:0:0:0:0:0:0:1]:${six.port}`);
      expect(ask).toHaveBeenCalledTimes(1);
    } finally {
      await six.close();
    }
  });
});

it.each(['ENOENT', 'lookup failure'])('server setup prints no upload instructions after a reader error (%s)', async error => {
  RuntimeRegistry.register(new NodeJSAdapter());
  const exitCode = process.exitCode;
  const command = vi.spyOn(Logger, 'command').mockImplementation(() => {});
  vi.stubEnv('TMPDIR', home.path);
  ask.mockResolvedValueOnce({ executeNow: true });
  vi.mocked(spawnSync).mockReturnValueOnce({
    pid: 1, output: [], signal: null, stdout: '', stderr: '', status: error === 'ENOENT' ? null : 2,
    ...(error === 'ENOENT' ? { error: Object.assign(new Error('test program missing'), { code: error }) } : {}),
  });
  try {
    await serverSetupCommand(target(), { env: 'test', nodeVersion: '22', port: '3000', redis: false });
    expect(process.exitCode).toBe(1);
    expect(server.signIns).toEqual([]);
    expect(command).not.toHaveBeenCalled();
  } finally {
    process.exitCode = exitCode;
    command.mockRestore();
  }
});

describe('in an automatic run', () => {
  const ways: [string, () => { ci?: boolean }][] = [
    ['without a terminal', () => { terminal(false); return {}; }],
    ['with --ci', () => ({ ci: true })],
    ['with CI set', () => { vi.stubEnv('CI', 'true'); return {}; }],
  ];

  it.each(ways)('stops %s when the setting is missing, whatever this machine remembers', async (_way, start) => {
    home.writeUserFile(`${name()} ${first.line}\n`);
    const message = await refusal(target(), start());
    expect(message).toContain('HOSTFN_KNOWN_HOSTS');
    expect(message).toContain(`hostfn server identity '${target()}'`);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(ways)('connects %s when the setting has the identity', async (_way, start) => {
    vi.stubEnv('HOSTFN_KNOWN_HOSTS', `other.example.test ${second.line}\n${name()} ${first.line}`);
    await connect(target(), start());
    expect(server.signIns.length).toBeGreaterThan(0);
    expect(ask).not.toHaveBeenCalled();
  });

  it('stops when the setting has another identity', async () => {
    vi.stubEnv('HOSTFN_KNOWN_HOSTS', `${name()} ${second.line}`);
    const message = await refusal(target(), { ci: true });
    for (const part of ['HOSTFN_KNOWN_HOSTS', first.fingerprint, second.fingerprint, 'hostfn server identity']) {
      expect(message).toContain(part);
    }
  });

  it('quotes the connection argument in the suggested command', async () => {
    const address = `test'user@127.0.0.1:${server.port}`;
    const message = await refusal(address, { ci: true });
    expect(message).toContain(`hostfn server identity 'test'\\''user@127.0.0.1:${server.port}'`);
  });

  it('stops when the setting only has another port', async () => {
    vi.stubEnv('HOSTFN_KNOWN_HOSTS', `127.0.0.1 ${first.line}`);
    expect(await refusal(target(), { ci: true })).toContain(`no entry for ${name()}`);
  });
});

describe('before a deploy to several servers', () => {
  let other: TestServer;

  beforeEach(async () => {
    other = await startServer([second]);
  });
  afterEach(() => other.close());

  it('stops before the first server when a later one is not known', async () => {
    vi.stubEnv('HOSTFN_KNOWN_HOSTS', `${name()} ${first.line}`);
    await expect(checkServerIdentities([target(), target(other.port)], { ci: true }))
      .rejects.toThrow(`no entry for ${name(other.port)}`);
    expect([...server.signIns, ...other.signIns]).toEqual([]);
  });

  it('asks about each new server once, without signing in', async () => {
    await checkServerIdentities([target(), target(other.port), target()]);
    expect(ask).toHaveBeenCalledTimes(2);
    expect([...server.signIns, ...other.signIns]).toEqual([]);
  });

  it('stops before the first server when a yes cannot be remembered', async () => {
    home.writeUserFile(`${name()} ${first.line}\n`);
    writeFileSync(join(home.path, '.hostfn'), 'not a folder');
    await expect(checkServerIdentities([target(), target(other.port)])).rejects.toThrow(/EEXIST|ENOTDIR/);
    expect([...server.signIns, ...other.signIns]).toEqual([]);
  });

  it('leaves a server that cannot be reached to its own deploy step', async () => {
    const { port } = other;
    vi.stubEnv('HOSTFN_KNOWN_HOSTS', `${name()} ${first.line}\n${name(port)} ${second.line}`);
    await other.close();
    await checkServerIdentities([target(), target(port)], { ci: true });
  });
});

describe('hostfn server identity', () => {
  it('does not confirm a server that shows a key it does not hold', async () => {
    const { parseKey } = createRequire(import.meta.url)('ssh2').utils as typeof import('ssh2').utils;
    const held = parseKey(second.privateKey) as import('ssh2').ParsedKey;
    let keys = Object.getPrototypeOf(held);
    while (!Object.hasOwn(keys, 'sign')) keys = Object.getPrototypeOf(keys);
    const sign = keys.sign;
    const posing = vi.spyOn(keys, 'sign').mockImplementation((...data) => sign.apply(held, data));
    try {
      home.writeUserFile(`${name()} ${first.line}\n`);
      await expect(readServerIdentity(target())).rejects.toThrow('SSH connection failed');
      await expect(checkServerIdentities([target(), 'test-user@127.0.0.1:1'])).rejects.toThrow('SSH connection failed');
      home.writeUserFile('');
      await expect(connect()).rejects.toThrow('SSH connection failed');
      expect(ask).toHaveBeenCalledTimes(1);
      expect(existsSync(home.hostfnFile)).toBe(false);
      expect(posing).toHaveBeenCalled();
      expect(server.signIns).toEqual([]);
    } finally {
      posing.mockRestore();
    }
  });

  it('gives the new value at a terminal while the setting still has an old one', async () => {
    vi.stubEnv('HOSTFN_KNOWN_HOSTS', `${name()} ${second.line}`);
    const identity = await readServerIdentity(target(), { ignoreSetting: true });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(identity.settingValue).toBe(`${name()} ${first.line}`);
  });

  it('gives a value that the setting accepts, without signing in', async () => {
    const identity = await readServerIdentity(target());
    expect(ask).toHaveBeenCalledTimes(1);
    expect(server.signIns).toEqual([]);
    vi.stubEnv('HOSTFN_KNOWN_HOSTS', identity.settingValue);
    await connect(target(), { ci: true });
  });
});

it('says so when the server hangs up during the handshake', async () => {
  const closing = createServer(socket => {
    socket.on('error', () => {});
    socket.end('SSH-2.0-test\r\n');
  });
  await new Promise<void>(resolve => closing.listen(0, '127.0.0.1', resolve));
  try {
    const to = target((closing.address() as AddressInfo).port);
    await expect(connect(to)).rejects.toThrow('closed the connection');
    await expect(readServerIdentity(to)).rejects.toThrow('closed the connection');
  } finally {
    closing.close();
  }
});

it('opens SSH connections in one place only', () => {
  const root = join(__dirname, '../..');
  const files = (readdirSync(root, { recursive: true }) as string[])
    .filter(file => file.endsWith('.ts') && !file.includes('__tests__'));
  const using = (text: RegExp) => files.filter(file => text.test(readFileSync(join(root, file), 'utf-8')));
  const sshFile = join('core', 'ssh.ts');
  expect(using(/(?:\bfrom\s+|\b(?:import|require)\s*\(\s*)['"]ssh2['"]/)).toEqual([sshFile]);
  const ssh = readFileSync(join(root, sshFile), 'utf-8');
  expect(ssh).toMatch(/import\s*\{\s*Client\s*,[^}]*\}\s*from\s*['"]ssh2['"]/);
  expect(ssh.match(/\.connect\s*\(/g)).toHaveLength(3);
  expect(ssh).toContain('await ssh.connect()');
  expect(ssh).toContain('.connect(this.config)');
  expect(ssh).toMatch(/this\.config = \{[^}]*hostVerifier: \(key: Buffer\) => options\.identity\.accepts\(key\)/);
  expect(ssh).toMatch(/\.connect\(\{\s*\.\.\.address,\s*algorithms: \{[^}]+\},\s*hostVerifier: \(key: Buffer\) => identity\.accepts\(key\)/);
  expect(using(/StrictHostKeyChecking/)).toEqual([join('core', 'sync.ts')]);
});
