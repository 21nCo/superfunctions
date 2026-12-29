import { Client, type ConnectConfig, type ServerHostKeyAlgorithm } from 'ssh2';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { resolve } from 'path';
import { DEFAULT_SSH_PORT, formatSSHConnection, parseSSHConnection, type ServerAddress } from './server-address.js';
import {
  ServerIdentity,
  type IdentityOptions,
  type VerifiedServer,
} from './server-identity.js';

/** The server could not be reached, or ended the connection */
class ConnectionError extends Error {
  readonly unreachable: boolean;

  constructor(reason: string, level?: string) {
    super(`SSH connection failed: ${reason}`);
    this.unreachable = ['client-socket', 'client-timeout', 'closed'].includes(level ?? '');
  }
}

const CLOSED_EARLY = 'the server closed the connection';

export interface SSHConnectionOptions {
  host: string;
  port: number;
  username: string;
  /** The check the server has to pass before the sign-in */
  identity: ServerIdentity;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
}

export interface SSHCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * SSH Connection Manager
 */
export class SSHConnection {
  private client = new Client();
  private config: ConnectConfig;
  private connected: boolean = false;

  constructor(private readonly options: SSHConnectionOptions) {
    // Build SSH config
    this.config = {
      host: options.host,
      port: options.port,
      username: options.username,
      hostVerifier: (key: Buffer) => options.identity.accepts(key),
      algorithms: { serverHostKey: options.identity.algorithms as ServerHostKeyAlgorithm[] },
      keepaliveInterval: 30000,  // Send keepalive every 30s to survive long npm installs
      keepaliveCountMax: 10,
    };

    // Add authentication method
    if (options.password) {
      this.config.password = options.password;
    } else if (process.env.HOSTFN_SSH_KEY) {
      // CI/CD mode: Load key from environment variable
      try {
        this.config.privateKey = Buffer.from(
          process.env.HOSTFN_SSH_KEY,
          'base64'
        );
        if (options.passphrase || process.env.HOSTFN_SSH_PASSPHRASE) {
          this.config.passphrase = options.passphrase || process.env.HOSTFN_SSH_PASSPHRASE;
        }
      } catch (error) {
        throw new Error(
          `Failed to decode HOSTFN_SSH_KEY from environment variable\n` +
          `Make sure it's base64 encoded: cat ~/.ssh/id_rsa | base64`
        );
      }
    } else {
      // Enable SSH agent for passphrase-protected keys
      if (process.env.SSH_AUTH_SOCK) {
        this.config.agent = process.env.SSH_AUTH_SOCK;
      }
      
      // Try to load private key from file
      const keyPath = options.privateKeyPath || this.getDefaultKeyPath();
      try {
        this.config.privateKey = readFileSync(keyPath);
        if (options.passphrase) {
          this.config.passphrase = options.passphrase;
        }
      } catch (error) {
        throw new Error(
          `Failed to load SSH key from ${keyPath}\n` +
          `Make sure the file exists or set HOSTFN_SSH_KEY environment variable\n` +
          `For CI/CD: export HOSTFN_SSH_KEY=$(cat ~/.ssh/id_rsa | base64)`
        );
      }
    }
  }

  /**
   * Get default SSH key path (~/.ssh/id_rsa)
   */
  private getDefaultKeyPath(): string {
    const sshDir = resolve(homedir(), '.ssh');
    // Try common key names
    const keyNames = ['id_rsa', 'id_ed25519', 'id_ecdsa'];
    
    for (const keyName of keyNames) {
      const keyPath = resolve(sshDir, keyName);
      try {
        readFileSync(keyPath);
        return keyPath;
      } catch {
        continue;
      }
    }

    // Default to id_rsa even if it doesn't exist (will error later)
    return resolve(sshDir, 'id_rsa');
  }

  /**
   * Connect to SSH server
   */
  async connect(): Promise<void> {
    await this.options.identity.guard(() => this.open());
  }

  /** The server this is connected to, for rsync to accept the same one only */
  get server(): VerifiedServer {
    const { username, host, port, identity } = this.options;
    if (!this.connected || !identity.hostKey) {
      throw new Error('Not connected. Call connect() first.');
    }
    return { username, host, port, hostKey: identity.hostKey };
  }

  private open(): Promise<void> {
    this.client = new Client();
    return new Promise((resolve, reject) => {
      this.client
        .on('ready', () => {
          this.connected = true;
          resolve();
        })
        // Before the sign-in
        .on('handshake', () => {
          try {
            this.options.identity.proved();
          } catch (error) {
            this.client.destroy();
            reject(error);
          }
        })
        .on('error', (err) => {
          reject(new ConnectionError(err.message, err.level));
        })
        // ssh2 reports no error when the server hangs up during the handshake
        .on('close', () => reject(new ConnectionError(CLOSED_EARLY, 'closed')))
        .connect(this.config);
    });
  }

  /**
   * Execute command on remote server
   */
  async exec(command: string, options?: {
    streaming?: boolean;
    cwd?: string;
    skipNvmSetup?: boolean;
  }): Promise<SSHCommandResult> {
    if (!this.connected) {
      throw new Error('Not connected. Call connect() first.');
    }

    // Source nvm to ensure Node.js/npm are in PATH for non-interactive sessions
    // Skip for setup scripts that install nvm
    const nvmSetup = options?.skipNvmSetup 
      ? ''
      : 'export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && ';
    
    // Add cd command if cwd provided
    const fullCommand = options?.cwd 
      ? `${nvmSetup}cd ${options.cwd} && ${command}`
      : `${nvmSetup}${command}`;

    return new Promise((resolve, reject) => {
      this.client.exec(fullCommand, (err, stream) => {
        if (err) {
          reject(new Error(`Failed to execute command: ${err.message}`));
          return;
        }

        let stdout = '';
        let stderr = '';

        stream
          .on('close', (code: number) => {
            resolve({
              stdout,
              stderr,
              exitCode: code,
            });
          })
          .on('data', (data: Buffer) => {
            const output = data.toString();
            stdout += output;
            
            if (options?.streaming) {
              process.stdout.write(output);
            }
          })
          .stderr.on('data', (data: Buffer) => {
            const output = data.toString();
            stderr += output;
            
            if (options?.streaming) {
              process.stderr.write(output);
            }
          });
      });
    });
  }

  /**
   * Upload file to remote server (SCP)
   */
  async uploadFile(
    localPath: string,
    remotePath: string
  ): Promise<void> {
    if (!this.connected) {
      throw new Error('Not connected. Call connect() first.');
    }

    return new Promise((resolve, reject) => {
      this.client.sftp((err, sftp) => {
        if (err) {
          reject(new Error(`SFTP session failed: ${err.message}`));
          return;
        }

        sftp.fastPut(localPath, remotePath, (err) => {
          if (err) {
            reject(new Error(`Failed to upload file: ${err.message}`));
          } else {
            resolve();
          }
        });
      });
    });
  }

  /**
   * Download file from remote server
   */
  async downloadFile(
    remotePath: string,
    localPath: string
  ): Promise<void> {
    if (!this.connected) {
      throw new Error('Not connected. Call connect() first.');
    }

    return new Promise((resolve, reject) => {
      this.client.sftp((err, sftp) => {
        if (err) {
          reject(new Error(`SFTP session failed: ${err.message}`));
          return;
        }

        sftp.fastGet(remotePath, localPath, (err) => {
          if (err) {
            reject(new Error(`Failed to download file: ${err.message}`));
          } else {
            resolve();
          }
        });
      });
    });
  }

  /**
   * Check if file/directory exists on remote
   */
  async exists(remotePath: string): Promise<boolean> {
    try {
      const result = await this.exec(`test -e ${remotePath} && echo "exists"`);
      return result.stdout.trim() === 'exists';
    } catch {
      return false;
    }
  }

  /**
   * Create directory on remote server
   */
  async mkdir(remotePath: string, recursive: boolean = true): Promise<void> {
    const flag = recursive ? '-p' : '';
    const result = await this.exec(`mkdir ${flag} ${remotePath}`);
    
    if (result.exitCode !== 0) {
      throw new Error(`Failed to create directory: ${result.stderr}`);
    }
  }

  /**
   * Disconnect from server
   */
  disconnect(): void {
    if (this.connected) {
      this.client.end();
      this.connected = false;
    }
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.connected;
  }
}

/** The server to connect to: HOSTFN_HOST, for CI/CD, wins over the given one */
function resolveServer(connectionString: string): Required<ServerAddress> {
  const { username, host, port } = parseSSHConnection(process.env.HOSTFN_HOST || connectionString);
  return { username, host, port: port ?? DEFAULT_SSH_PORT };
}

/**
 * Create SSH connection from connection string. The server's identity is
 * checked before the sign-in.
 */
export async function createSSHConnection(
  connectionString: string,
  options: IdentityOptions & {
    password?: string;
    privateKeyPath?: string;
    passphrase?: string;
  } = {}
): Promise<SSHConnection> {
  const server = resolveServer(connectionString);
  const ssh = new SSHConnection({
    ...server,
    identity: new ServerIdentity(server, options),
    password: options.password || process.env.HOSTFN_SSH_PASSWORD,
    privateKeyPath: options.privateKeyPath,
    passphrase: options.passphrase || process.env.HOSTFN_SSH_PASSPHRASE,
  });

  await ssh.connect();
  return ssh;
}

/** Check a server's identity and hang up before the sign-in */
export async function readServerIdentity(
  connectionString: string,
  options: IdentityOptions = {}
): Promise<ServerIdentity> {
  const server = parseSSHConnection(connectionString);
  const address = { ...server, port: server.port ?? DEFAULT_SSH_PORT };
  const identity = new ServerIdentity(address, options);
  await identity.guard(() => new Promise((resolve, reject) => {
    const client = new Client();
    client
      .on('error', error => {
        client.destroy();
        reject(new ConnectionError(error.message, error.level));
      })
      // The server has now proved that it holds the key. ssh2 would sign in next.
      .on('handshake', () => {
        client.destroy();
        try {
          identity.proved();
          resolve();
        } catch (error) {
          reject(error);
        }
      })
      .on('close', () => reject(new ConnectionError(CLOSED_EARLY, 'closed')))
      .connect({
        ...address,
        algorithms: { serverHostKey: identity.algorithms as ServerHostKeyAlgorithm[] },
        hostVerifier: (key: Buffer) => identity.accepts(key),
      });
  }));
  return identity;
}

/**
 * Check every server of a deploy before anything is sent to the first one.
 * A server that cannot be reached is left to its own deploy step to report.
 */
export async function checkServerIdentities(
  connectionStrings: string[],
  options: IdentityOptions = {}
): Promise<void> {
  const servers = new Set(connectionStrings.map(value => formatSSHConnection(resolveServer(value))));
  if (servers.size < 2) return;
  for (const server of servers) {
    try {
      await readServerIdentity(server, options);
    } catch (error) {
      if (!(error instanceof ConnectionError && error.unreachable)) throw error;
    }
  }
}
