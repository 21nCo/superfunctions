import { execFile, spawn } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { FileSync } from '../../core/sync.js';
import { makeHome, makeKey, startServer, type TestHome, type TestKey, type TestServer } from './helpers.js';

const { execaMock } = vi.hoisted(() => ({
  execaMock: vi.fn(),
}));

vi.mock('execa', () => ({
  execa: execaMock,
}));

describe('FileSync.syncLocal', () => {
  beforeEach(() => {
    execaMock.mockReset();
    execaMock.mockResolvedValue({
      exitCode: 0,
      stdout: '',
      stderr: '',
    });
  });

  it('applies include filters before exclude filters so rsync overrides work', async () => {
    await FileSync.syncLocal('/tmp/source', '/tmp/destination', {
      include: ['.env.production'],
      exclude: ['.env.*'],
    });

    expect(execaMock).toHaveBeenCalledWith(
      'rsync',
      expect.arrayContaining([
        '--include',
        '.env.production',
        '--exclude',
        '.env.*',
      ]),
      expect.any(Object),
    );

    const args = execaMock.mock.calls[0][1] as string[];
    expect(args.indexOf('--include')).toBeLessThan(args.indexOf('--exclude'));
  });
});

describe('FileSync.sync', () => {
  // A made-up key: rsync is not started here, only its arguments are read.
  const type = Buffer.from('ssh-ed25519');
  const hostKey = Buffer.concat([Buffer.from([0, 0, 0, type.length]), type, Buffer.from('test-server-key')]);
  let run: { args: string[]; cwd: string; knownHosts: string; ssh: string };

  beforeEach(() => {
    execaMock.mockReset();
    execaMock.mockImplementation(async (_command: string, args: string[], options: { cwd: string }) => {
      run = {
        args,
        cwd: options.cwd,
        knownHosts: readFileSync(join(options.cwd, 'known_hosts'), 'utf-8'),
        ssh: args[args.indexOf('-e') + 1],
      };
      return { exitCode: 0, stdout: '', stderr: '' };
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe.each([
    ['remote', () => FileSync.sync('/source', '/target', {
      username: 'test-user', host: 'host.example.test', port: 22, hostKey,
    })],
    ['local', () => FileSync.syncLocal('/source', '/target')],
  ] as const)('%s rsync errors', (_mode, sync) => {
    it('preserves the original command failure', async () => {
      const error = new Error('no matching host key type found: host key not found');
      execaMock.mockRejectedValueOnce(error);
      await expect(sync()).rejects.toBe(error);
    });

    it('reports missing rsync from the spawn error code', async () => {
      execaMock.mockRejectedValueOnce(Object.assign(new Error('Cannot start rsync'), { code: 'ENOENT' }));
      await expect(sync()).rejects.toThrow('rsync is not installed');
    });
  });

  it.each([
    ['', 'the user\'s own key'],
    [Buffer.from('test key').toString('base64'), 'HOSTFN_SSH_KEY'],
  ])('lets ssh accept only the verified identity (%#: %s)', async key => {
    vi.stubEnv('HOSTFN_SSH_KEY', key);
    await FileSync.sync('source', '/var/www/app', {
      username: 'test-user', host: 'host.example.test', port: 2222, hostKey,
    });

    expect(run.ssh).toContain('-p 2222 ');
    expect(run.ssh).toContain('-o StrictHostKeyChecking=yes');
    expect(run.ssh).toContain('-o UserKnownHostsFile=known_hosts');
    expect(run.ssh).toContain('-o GlobalKnownHostsFile=/dev/null');
    expect(run.ssh).toContain('-o GSSAPIKeyExchange=no');
    expect(run.ssh).toContain('-o HostKeyAlgorithms=ssh-ed25519 ');
    expect(run.ssh).not.toMatch(/StrictHostKeyChecking=no|UserKnownHostsFile=\/dev\/null/);
    expect(run.ssh.includes('-i id')).toBe(key !== '');
    const alias = run.ssh.match(/HostKeyAlias=(\S+)/)?.[1];
    expect(run.knownHosts).toBe(`${alias} ssh-ed25519 ${hostKey.toString('base64')}\n`);
    expect(run.args.slice(-2)).toEqual([
      `${join(process.cwd(), 'source')}/`,
      'test-user@host.example.test:/var/www/app',
    ]);
    expect(existsSync(run.cwd)).toBe(false);
  });

  it('does not let ssh take SHA-1 for an RSA key', async () => {
    const rsa = Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.from('ssh-rsa'), Buffer.from('test-server-key')]);
    await FileSync.sync('/source', '/target', { username: 'test-user', host: 'host.example.test', port: 22, hostKey: rsa });
    expect(run.ssh).toContain('-o HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256 ');
  });

  it('hands an IPv6 address to ssh, because not every rsync can read one', async () => {
    await FileSync.sync('/source', '/var/www/app', { username: 'test-user', host: '::1', port: 22, hostKey });
    expect(run.args.at(-1)).toBe('test-user@hostfn-verified-server:/var/www/app');
    expect(run.ssh).toContain('-o HostName=::1');
    // The key is filed under the address itself, not under the name rsync sees
    expect(run.ssh).toContain('-o HostKeyAlias=::1 ');
    expect(run.knownHosts).toBe(`::1 ssh-ed25519 ${hostKey.toString('base64')}\n`);
  });

  it('names an IPv4 address or host name to rsync and leaves HostName to the user', async () => {
    for (const host of ['192.0.2.1', 'host.example.test']) {
      await FileSync.sync('/source', '/var/www/app', { username: 'test-user', host, port: 22, hostKey });
      expect(run.args.at(-1)).toBe(`test-user@${host}:/var/www/app`);
      expect(run.ssh).not.toContain('HostName=');
    }
  });
});

describe('the ssh of FileSync.sync with the user\'s own ssh settings', () => {
  const run = promisify(execFile);
  let home: TestHome;
  let verified: TestKey;
  let other: TestKey;
  let server: TestServer;

  beforeEach(() => {
    home = makeHome();
    verified = makeKey(home.path, 'verified');
    other = makeKey(home.path, 'other');
    vi.stubEnv('HOSTFN_SSH_KEY', readFileSync(join(home.path, 'verified')).toString('base64'));
    vi.stubEnv('SSH_AUTH_SOCK', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.close();
    home.remove();
  });

  const configFile = () => join(home.path, 'config');

  /** Run the real ssh as rsync would, with this file in place of ~/.ssh/config */
  async function sync(config: string, host = '127.0.0.1') {
    writeFileSync(configFile(), config);
    execaMock.mockReset();
    execaMock.mockImplementation(async (_command: string, args: string[], { cwd }: { cwd: string }) => {
      const [ssh, ...options] = args[args.indexOf('-e') + 1].split(' ');
      const destination = args.at(-1)!.replace(/:\/target$/, '');
      await run(ssh, ['-F', configFile(), ...options, destination, 'test-command'], { cwd, timeout: 10_000 });
      return { exitCode: 0 };
    });
    await FileSync.sync('/source', '/target', {
      username: 'test-user', host, port: server.port, hostKey: Buffer.from(verified.line.split(' ')[1], 'base64'),
    });
  }

  it.each<[string, () => string, string?]>([
    ['KnownHostsCommand', () => 'KnownHostsCommand /bin/echo %H %t %K'],
    ['known_hosts files', () => {
      home.writeUserFile(`* ${other.line}\n`);
      return `StrictHostKeyChecking no\nHostKeyAlias other\nUserKnownHostsFile ${home.userFile}\nGlobalKnownHostsFile ${home.userFile}`;
    }],
    ['VerifyHostKeyDNS', () => 'VerifyHostKeyDNS yes'],
    ['NoHostAuthenticationForLocalhost', () => 'NoHostAuthenticationForLocalhost yes'],
    ['NoHostAuthenticationForProxyCommand', () =>
      'IgnoreUnknown NoHostAuthenticationForProxyCommand\nNoHostAuthenticationForProxyCommand yes\n' +
      'ProxyCommand /usr/bin/nc 127.0.0.1 %p'],
    ['HostName', () => 'HostName 127.0.0.1', 'host.example.test'],
  ])('refuses another server before the sign-in, whatever %s says', async (_name, config, host) => {
    server = await startServer([other]);
    await expect(sync(config(), host)).rejects.toThrow('Host key verification failed');
    expect(server.signIns).toEqual([]);
  });

  it('does not use a shared connection to another server', async () => {
    server = await startServer([other]);
    const socket = join(home.path, 'shared');
    const shared = spawn('ssh', [
      '-F', '/dev/null', '-MN', '-S', socket, '-i', join(home.path, 'verified'), '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-p', String(server.port), 'test-user@127.0.0.1',
    ], { stdio: 'ignore' });
    const ended = new Promise(resolve => shared.on('exit', resolve));
    try {
      await vi.waitFor(() => expect(existsSync(socket)).toBe(true), 5_000);
      await expect(sync(`ControlMaster auto\nControlPath ${socket}`)).rejects.toThrow('Host key verification failed');
      expect(server.commands).toEqual([]);
    } finally {
      shared.kill();
      await ended;
    }
  });

  it('asks a server with several keys for the one that was checked', async () => {
    server = await startServer([verified, makeKey(home.path, 'ecdsa', 'ecdsa')]);
    await sync('HostKeyAlgorithms ecdsa-sha2-nistp256,ssh-ed25519');
    expect(server.commands).toEqual(['test-command']);
  });

  it.each(['ProxyCommand /usr/bin/nc 127.0.0.1', 'ProxyJump other-user@127.0.0.1:'])(
    'connects directly, as HostFn itself does, and not through %s', async proxy => {
      server = await startServer([verified]);
      const between = await startServer([other]);
      const port = proxy.startsWith('ProxyJump') ? String(between.port) : ` ${between.port}`;
      try {
        await sync(`${proxy}${port}\nStrictHostKeyChecking no\n`);
        expect(server.commands).toEqual(['test-command']);
        expect(between.signIns).toEqual([]);
      } finally {
        await between.close();
      }
    },
  );

  it('reaches the verified server with settings that this ssh does not know', async () => {
    server = await startServer([verified]);
    await sync('IgnoreUnknown TestSetting\nTestSetting yes\nHostKeyAlias other');
    expect(server.commands).toEqual(['test-command']);
  });

  describe('at an IPv6 address', () => {
    it.each([
      ['another key of the same kind', 'Host key verification failed', () => other],
      ['a kind of key that was not checked', 'no matching host key type found', () => makeKey(home.path, 'rsa', 'rsa')],
    ])('refuses a server with %s before the sign-in', async (_name, message, key) => {
      server = await startServer([key()], 0, '::1');
      await expect(sync('', '::1')).rejects.toThrow(message);
      expect(server.signIns).toEqual([]);
    });

    it.each(['hostfn-verified-server', '*'])('is not led elsewhere by the user\'s settings for %s', async name => {
      server = await startServer([verified], 0, '::1');
      const elsewhere = await startServer([other], server.port);
      const settings = `Host ${name}\nHostName 127.0.0.1\nPort 1\nUser other\nHostKeyAlias other\n` +
        'StrictHostKeyChecking no\nKnownHostsCommand /bin/echo %H %t %K\n';
      try {
        await sync(settings, '::1');
        expect(server.commands).toEqual(['test-command']);

        await sync(`${settings}ProxyCommand /usr/bin/nc 127.0.0.1 ${server.port}\n`, '::1');
        expect(server.commands).toEqual(['test-command', 'test-command']);
        expect(elsewhere.signIns).toEqual([]);
      } finally {
        await elsewhere.close();
      }
    });
  });
});
