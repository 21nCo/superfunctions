import { execa } from 'execa';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { knownHostLine } from './known-hosts.js';
import { keyAlgorithms, type VerifiedServer } from './server-identity.js';

/** Stands in for the server where its own name or address cannot be used */
const SERVER_NAME = 'hostfn-verified-server';

export interface SyncOptions {
  exclude?: string[];
  include?: string[];
  dryRun?: boolean;
  verbose?: boolean;
}

/**
 * Sync files to remote server using rsync
 */
export class FileSync {
  private static buildBaseArgs(options: SyncOptions = {}): string[] {
    const args = [
      '-avz',
      '--delete',
    ];

    if (options.dryRun) {
      args.push('--dry-run');
    }

    if (options.include && options.include.length > 0) {
      for (const pattern of options.include) {
        args.push('--include', pattern);
      }
    }

    if (options.exclude && options.exclude.length > 0) {
      for (const pattern of options.exclude) {
        args.push('--exclude', pattern);
      }
    }

    return args;
  }

  /**
   * The ssh command for rsync. It accepts exactly the key the server proved to
   * hold on HostFn's own connection, whatever the user's ssh config says.
   */
  private static sshCommand(server: VerifiedServer, directory: string): string {
    const isIPv6 = server.host.includes(':');
    const hostKeyAlias = isIPv6 ? server.host : SERVER_NAME;
    writeFileSync(join(directory, 'known_hosts'), `${knownHostLine(hostKeyAlias, server.hostKey)}\n`, { mode: 0o600 });
    const command = ['ssh', '-p', String(server.port)];

    // CI/CD mode: the key comes base64-encoded from the environment. Without it,
    // ssh uses ~/.ssh/config and the ssh-agent.
    if (process.env.HOSTFN_SSH_KEY) {
      writeFileSync(join(directory, 'id'), Buffer.from(process.env.HOSTFN_SSH_KEY, 'base64'), { mode: 0o600 });
      command.push('-i', 'id');
    }

    // ssh takes the first value it finds, so these win over the user's ssh config.
    for (const option of [
      // Older versions of ssh do not know every option below. A list of names here
      // would replace the user's own IgnoreUnknown, and ssh would then stop at their file.
      'IgnoreUnknown=*',
      'StrictHostKeyChecking=yes',
      'UserKnownHostsFile=known_hosts',
      'GlobalKnownHostsFile=/dev/null',
      // A server can have several keys; ask for the one that was checked.
      // An RSA key also has a SHA-1 way (ssh-rsa), which ssh itself no longer takes
      `HostKeyAlgorithms=${keyAlgorithms(server.hostKey).filter(name => name !== 'ssh-rsa').join(',')}`,
      'KnownHostsCommand=none',
      `HostKeyAlias=${hostKeyAlias}`,
      'NoHostAuthenticationForLocalhost=no',
      'NoHostAuthenticationForProxyCommand=no',
      // This way to connect trusts Kerberos instead of the server's key
      'GSSAPIKeyExchange=no',
      'CheckHostIP=no',
      'VerifyHostKeyDNS=no',
      'UpdateHostKeys=no',
      // HostFn's own connection is direct too. A server in between would get a sign-in unchecked.
      'ProxyCommand=none',
      'ProxyJump=none',
      // A shared connection would skip the check
      'ControlMaster=no',
      'ControlPath=none',
      'BatchMode=yes',
      // ssh reads a % here as the start of a placeholder
      ...(isIPv6 ? [`HostName=${server.host.replace('%', '%%')}`] : []),
    ]) {
      command.push('-o', option);
    }
    return command.join(' ');
  }

  /**
   * Sync local directory to a server whose identity was checked
   */
  static async sync(
    localPath: string,
    remotePath: string,
    server: VerifiedServer,
    options: SyncOptions = {}
  ): Promise<void> {
    const args = this.buildBaseArgs(options);
    const source = resolve(localPath);
    // Not every rsync can read an IPv6 address, so ssh gets it instead (see sshCommand).
    const destination = `${server.username}@${server.host.includes(':') ? SERVER_NAME : server.host}:${remotePath}`;

    // rsync runs in this private directory, so the ssh command can name the files
    // in it without quoting a path.
    const directory = mkdtempSync(join(tmpdir(), 'hostfn-ssh-'));

    try {
      args.push('-e', this.sshCommand(server, directory));
      // Ensure trailing slash on source (rsync behavior)
      args.push(source.endsWith('/') ? source : `${source}/`, destination);
      const result = await execa('rsync', args, {
        cwd: directory,
        stdio: options.verbose ? 'inherit' : 'pipe',
      });

      if (result.exitCode !== 0) {
        throw new Error(`rsync failed with exit code ${result.exitCode}`);
      }
    } catch (error) {
      if (error instanceof Error) {
        // Check if rsync is not installed
        if (error.message.includes('ENOENT') || error.message.includes('not found')) {
          throw new Error(
            'rsync is not installed on your system.\n' +
            'Please install it:\n' +
            '  - macOS: brew install rsync\n' +
            '  - Ubuntu/Debian: apt-get install rsync\n' +
            '  - Windows: Install via WSL or use Git Bash'
          );
        }
      }
      throw error;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /**
   * Sync local directory to another local directory using the same rsync rules
   * as remote deploys.
   */
  static async syncLocal(
    sourcePath: string,
    destinationPath: string,
    options: SyncOptions = {}
  ): Promise<void> {
    const args = this.buildBaseArgs(options);
    const source = sourcePath.endsWith('/') ? sourcePath : `${sourcePath}/`;

    args.push(source, destinationPath);

    try {
      const result = await execa('rsync', args, {
        stdio: options.verbose ? 'inherit' : 'pipe',
      });

      if (result.exitCode !== 0) {
        throw new Error(`rsync failed with exit code ${result.exitCode}`);
      }
    } catch (error) {
      if (error instanceof Error) {
        if (error.message.includes('ENOENT') || error.message.includes('not found')) {
          throw new Error(
            'rsync is not installed on your system.\n' +
            'Please install it:\n' +
            '  - macOS: brew install rsync\n' +
            '  - Ubuntu/Debian: apt-get install rsync\n' +
            '  - Windows: Install via WSL or use Git Bash'
          );
        }
      }
      throw error;
    }
  }

  /**
   * Check if rsync is available
   */
  static async isRsyncAvailable(): Promise<boolean> {
    try {
      await execa('rsync', ['--version']);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get rsync version
   */
  static async getRsyncVersion(): Promise<string> {
    try {
      const result = await execa('rsync', ['--version']);
      const match = result.stdout.match(/rsync\s+version\s+([\d.]+)/);
      return match ? match[1] : 'unknown';
    } catch {
      return 'not installed';
    }
  }
}
