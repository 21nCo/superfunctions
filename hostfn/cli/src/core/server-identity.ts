import inquirer from 'inquirer';
import { formatSSHConnection, shellQuote, type ServerAddress } from './server-address.js';
import {
  findKnownHosts,
  fingerprint,
  keyType,
  knownHostLine,
  knownHostName,
  readKnownHosts,
  rememberKnownHost,
  type KnownHost,
} from './known-hosts.js';

/** The setting that holds the identity of the server(s) in automatic runs */
export const KNOWN_HOSTS_SETTING = 'HOSTFN_KNOWN_HOSTS';

/** The server could not be shown to be the right one. Nothing was sent to it. */
export class ServerIdentityError extends Error {}

function readIdentity<T>(operation: () => T): T {
  try {
    return operation();
  } catch (cause) {
    if (cause instanceof ServerIdentityError) throw cause;
    throw new ServerIdentityError(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export interface IdentityOptions {
  /** Automatic run: never ask, and take the identity from the setting */
  ci?: boolean;
  /** At a terminal, look past the setting: this run is to get its value */
  ignoreSetting?: boolean;
  /** Running spinner, paused while HostFn asks */
  spinner?: { stop(): unknown; start(): unknown };
}

/** A server whose identity was checked, with the key it proved to hold */
export interface VerifiedServer extends Required<ServerAddress> {
  hostKey: Buffer;
}

/** ssh2's names for the ways a server can prove each type of key, best first */
const KEY_ALGORITHMS: Record<string, string[]> = {
  'ssh-ed25519': ['ssh-ed25519'],
  'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
  'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
  'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
  'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'],
};

/** ssh's names for the ways to prove this key */
export function keyAlgorithms(key: Buffer): string[] {
  return KEY_ALGORITHMS[keyType(key) ?? ''] ?? [];
}

/** Servers refused at the question, so that a run over several services asks once */
const refused = new Set<string>();

function describe(key: Buffer): string {
  return `${keyType(key)} ${fingerprint(key)}`;
}

function isAutomatic(ci?: boolean): boolean {
  const inCI = !['', '0', 'false'].includes((process.env.CI ?? '').toLowerCase());
  return Boolean(ci) || inCI || !process.stdin.isTTY || !(process.stdout.isTTY || process.stderr.isTTY);
}

/**
 * The check every SSH connection goes through. ssh2 calls `accepts` during the
 * key exchange: before the sign-in, and before any command or file.
 */
export class ServerIdentity {
  /** The key this server was accepted with */
  hostKey?: Buffer;
  private readonly name: string;
  private readonly fromSetting: boolean;
  private known: KnownHost[];
  private rejected?: Buffer;
  /** A new key the person said yes to; remembered once the server proves that it holds it */
  private approved?: Buffer;

  constructor(
    private readonly server: Required<ServerAddress>,
    private readonly options: IdentityOptions = {},
  ) {
    this.name = knownHostName(server.host, server.port);
    const automatic = isAutomatic(options.ci);
    const setting = options.ignoreSetting && !automatic ? undefined : process.env[KNOWN_HOSTS_SETTING]?.trim();
    this.fromSetting = Boolean(setting);

    if (setting) {
      this.known = readIdentity(() => findKnownHosts(setting, this.name));
      this.checkUnreadable(true);
      if (!this.known.some(entry => !entry.revoked)) {
        throw new ServerIdentityError(
          `${KNOWN_HOSTS_SETTING} has no entry for ${this.name}. Nothing was sent.\n${this.howToSet()}`
        );
      }
    } else if (automatic) {
      throw new ServerIdentityError(
        `Cannot check the identity of ${this.name}: ${KNOWN_HOSTS_SETTING} is not set. Nothing was sent.\n` +
        `Automatic runs (--ci, CI, or no terminal) take the server's identity from this setting.\n${this.howToSet()}`
      );
    } else {
      this.known = readIdentity(() => readKnownHosts(this.name));
      this.checkUnreadable(true);
    }
  }

  /** ssh2 algorithm preference: the remembered types first, so the server shows a key we can compare */
  get algorithms(): string[] {
    const rank = (type: string) => (this.known.some(entry => !entry.revoked && entry.verifiable && keyType(entry.key) === type) ? 0 : 1);
    return Object.keys(KEY_ALGORITHMS)
      .sort((a, b) => rank(a) - rank(b))
      .flatMap(type => KEY_ALGORITHMS[type]);
  }

  /** Whether this is the right server. Never asks: ssh2 drops the connection on false. */
  accepts(key: Buffer): boolean {
    const accepted = this.hostKey
      ? this.hostKey.equals(key)
      : !this.isRevoked(key) && (this.approved?.equals(key) || this.known.some(entry => entry.verifiable && entry.key.equals(key)));
    if (accepted) this.hostKey = Buffer.from(key);
    else this.rejected = Buffer.from(key);
    return accepted;
  }

  /** The handshake is complete: the server holds the key it showed */
  proved(): void {
    const key = this.approved;
    if (!key) return;
    readIdentity(() => rememberKnownHost(this.name, key, known => {
      this.known = known;
      this.checkRevocation(key);
      const active = known.filter(entry => !entry.revoked);
      const matchingPin = active.some(entry => entry.verifiable && entry.key.equals(key));
      this.checkUnreadable(matchingPin);
      const authorities = active.filter(entry => entry.authority);
      const conflicting = active.filter(entry => !entry.authority && !entry.unreadable && (!entry.verifiable || !entry.key.equals(key)));
      if (conflicting.length > 0) {
        throw new ServerIdentityError(
          `The identity recorded for ${this.name} has changed during confirmation. Nothing was sent.\n` +
          `  Shown: ${describe(key)}\n` +
          conflicting.map(entry => `  Pinned: ${describe(entry.key)} (${entry.file}, line ${entry.line})\n`).join('') +
          'Review the known_hosts entries before trying again.'
        );
      }
      if (authorities.length > 0) throw this.authorityError(authorities);
      return active.length === 0;
    }));
    this.approved = undefined;
  }

  /** Run a connection attempt, and once more after a yes when the server is new */
  async guard(attempt: () => Promise<void>): Promise<void> {
    for (;;) {
      this.rejected = undefined;
      try {
        return await attempt();
      } catch (error) {
        if (!this.rejected) throw error;
        await this.decide(this.rejected);
      }
    }
  }

  /** The value for the setting: the line that identifies this server */
  get settingValue(): string {
    return knownHostLine(this.name, this.hostKey!);
  }

  /** What a person needs to compare */
  get summary(): [string, string][] {
    return this.details(this.hostKey!);
  }

  private isRevoked(key: Buffer): boolean {
    const digest = fingerprint(key);
    return this.known.some(entry => entry.revoked && entry.fingerprint === digest);
  }

  private checkRevocation(key: Buffer): void {
    if (this.isRevoked(key)) {
      throw new ServerIdentityError(
        `The key of ${this.name} is marked as revoked: ${describe(key)}. Nothing was sent.`
      );
    }
  }

  private location(entry: KnownHost): string {
    return `${entry.file ?? KNOWN_HOSTS_SETTING}, line ${entry.line}`;
  }

  private checkUnreadable(revokedOnly = false): void {
    const entry = this.known.find(pin => pin.unreadable && !pin.authority && (!revokedOnly || pin.revoked));
    if (!entry) return;
    const kind = entry.revoked ? 'revoked key' : 'pin';
    throw new ServerIdentityError(
      `Cannot verify ${this.name}: OpenSSH cannot read the ${kind} (${keyType(entry.key)}) in ${this.location(entry)}. Nothing was sent.`
    );
  }

  private authorityError(authorities: KnownHost[]): ServerIdentityError {
    return new ServerIdentityError(
      `Cannot verify ${this.name} using a certificate authority entry. Nothing was sent.\n` +
      authorities.map(entry => `  ${this.location(entry)}\n`).join('') +
      'Add a separately verified plain host key for this server and keep the certificate authority entry.'
    );
  }

  private details(key: Buffer): [string, string][] {
    return [
      ['Server', this.server.host],
      ['Port', String(this.server.port)],
      ['Kind of key', String(keyType(key))],
      ['Fingerprint', fingerprint(key)],
    ];
  }

  /** Return only when the person accepted the new server; otherwise say why HostFn stops */
  private async decide(key: Buffer): Promise<void> {
    this.checkRevocation(key);
    this.checkUnreadable();
    const remembered = this.known.filter(entry => !entry.revoked && !entry.authority);
    const authorities = this.known.filter(entry => entry.authority);
    if (remembered.length === 0 && authorities.length > 0) throw this.authorityError(authorities);
    if (remembered.length > 0 && remembered.every(entry => !entry.verifiable || keyAlgorithms(entry.key).length === 0)) {
      throw new ServerIdentityError(
        `The existing identity for ${this.name} uses a key that HostFn cannot verify. Nothing was sent.\n` +
        remembered.map(entry => `  Pinned: ${keyType(entry.key)} ${entry.fingerprint}\n`).join('').trimEnd()
      );
    }
    if (remembered.length > 0) throw this.changed(key, remembered);

    if (this.approved) {
      throw new ServerIdentityError(
        `The identity of ${this.name} has changed since you confirmed it. Nothing was sent.\n` +
        `  Confirmed:  ${describe(this.approved)}\n  Shown now:  ${describe(key)}`
      );
    }

    const refusal = `${this.name} ${fingerprint(key)}`;
    if (refused.has(refusal) || !(await this.ask(key))) {
      refused.add(refusal);
      throw new ServerIdentityError(`The identity of ${this.name} was not accepted. Nothing was sent.`);
    }
    this.approved = key;
  }

  private async ask(key: Buffer): Promise<boolean> {
    const output = process.stderr.isTTY ? process.stderr : process.stdout;
    this.options.spinner?.stop();
    output.write(
      '\nHostFn has not connected to this server before.\n' +
      this.details(key).map(([label, value]) => `  ${`${label}:`.padEnd(13)}${value}\n`).join('') +
      'Compare the fingerprint with the one your provider or the server itself shows.\n\n'
    );
    const { accept } = await inquirer.createPromptModule({ output })([{
      type: 'confirm',
      name: 'accept',
      message: 'Is this your server? HostFn remembers a yes.',
      default: false,
    }]);
    this.options.spinner?.start();
    return accept === true;
  }

  private changed(key: Buffer, remembered: KnownHost[]): ServerIdentityError {
    const shown = `  Shown now:  ${describe(key)}`;
    if (this.fromSetting) {
      return new ServerIdentityError(
        `The identity of ${this.name} is not the one in ${KNOWN_HOSTS_SETTING}. Nothing was sent.\n` +
        remembered.map(entry => `  Expected:   ${describe(entry.key)}\n`).join('') +
        `${shown}\n` +
        `Another server may be answering in its place. Only if you replaced the server or its keys:\n${this.howToSet()}`
      );
    }
    // ssh-keygen -R skips lines with a pattern, and removes a list with all its names
    const steps = new Set(remembered.map(({ file, line, shared }) => shared
      ? `  edit line ${line} of ${file} by hand: it can cover other servers too`
      : `  ssh-keygen -R '${this.name}' -f '${file!.replace(/'/g, "'\\''")}'`));
    return new ServerIdentityError(
      `The identity of ${this.name} has changed. Nothing was sent.\n` +
      remembered.map(entry => `  Remembered: ${describe(entry.key)} (${entry.file}, line ${entry.line})\n`).join('') +
      `${shown}\n` +
      'Another server may be answering in its place. Only if you replaced the server or its keys,\n' +
      'remove the old entry and run the command again:\n' +
      [...steps].join('\n')
    );
  }

  private howToSet(): string {
    const address = formatSSHConnection(this.server);
    return (
      'To get the value, run this at a terminal and compare the fingerprint it shows:\n' +
      `  hostfn server identity ${shellQuote(address)}\n` +
      `Then add the line it prints to ${KNOWN_HOSTS_SETTING}.`
    );
  }
}
