import { isIPv6 } from 'net';

export interface ServerAddress {
  username: string;
  /** Host name or address, without the brackets around an IPv6 address */
  host: string;
  port?: number;
}

export const DEFAULT_SSH_PORT = 22;

// The host is written to known_hosts files and handed to rsync and ssh, so only
// characters that have no meaning of their own there are allowed.
const USERNAME = /^[^\s@:/-][^\s@:/]*$/;
const HOST_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u;

/** The usual short form of an IPv6 address, so that every spelling finds the same identity */
function normalizeIPv6(address: string): string {
  const [ip, zone] = address.split('%');
  const short = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  return zone ? `${short}%${zone}` : short;
}

/**
 * Parse an SSH connection string: user@host, user@host:port, user@[ipv6] or
 * user@[ipv6]:port. An IPv6 address without a port also works without brackets.
 */
export function parseSSHConnection(connectionString: string): ServerAddress {
  const at = connectionString.indexOf('@');
  const username = connectionString.slice(0, Math.max(at, 0));
  const rest = connectionString.slice(at + 1);
  const parts = isIPv6(rest) ? [rest, rest] : rest.match(/^(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d{1,5}))?$/);
  const address = parts?.[1];
  const name = parts?.[2];
  const port = parts?.[3] === undefined ? undefined : Number(parts[3]);

  const validHost = address !== undefined
    ? isIPv6(address) && /^[\w:.%-]+$/.test(address)
    : name !== undefined && HOST_NAME.test(name);
  if (!USERNAME.test(username) || !validHost || (port !== undefined && (port < 1 || port > 65535))) {
    throw new Error(
      `Invalid SSH connection string: ${connectionString}\n` +
      `Expected format: user@host or user@host:port (IPv6: user@[address]:port)`
    );
  }

  return { username, host: address === undefined ? name! : normalizeIPv6(address), port };
}

/** The host as URLs and connection strings need it: an IPv6 address in brackets */
export function urlHost({ host }: Pick<ServerAddress, 'host'>): string {
  return host.includes(':') ? `[${host}]` : host;
}

/** The connection string for an address, as parseSSHConnection reads it */
export function formatSSHConnection({ username, host, port }: ServerAddress): string {
  const suffix = port === undefined || port === DEFAULT_SSH_PORT ? '' : `:${port}`;
  return `${username}@${urlHost({ host })}${suffix}`;
}

/** The host of a connection string for a message; text that is not a valid one stays as it is */
export function displayHost(connectionString: string): string {
  try {
    return urlHost(parseSSHConnection(connectionString));
  } catch {
    return connectionString.slice(connectionString.indexOf('@') + 1);
  }
}

/** The parts of ssh and scp commands for a person to paste into a shell */
export function manualTarget(connectionString: string): { scp: string; to: string; ssh: string } {
  const { username, host, port } = parseSSHConnection(connectionString);
  return {
    scp: port === undefined ? 'scp' : `scp -P ${port}`,
    to: shellQuote(`${username}@${urlHost({ host })}`),
    ssh: `ssh ${port === undefined ? '' : `-p ${port} `}${shellQuote(`${username}@${host}`)}`,
  };
}

export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}
