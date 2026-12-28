import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { FileSync } from '../../core/sync.js';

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

  it('puts an IPv6 address in brackets', async () => {
    await FileSync.sync('/source', '/var/www/app', { username: 'test-user', host: '::1', port: 22, hostKey });
    expect(run.args.at(-1)).toBe('test-user@[::1]:/var/www/app');
  });
});
