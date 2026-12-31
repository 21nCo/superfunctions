import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, isIP } from "node:net";
import { devNull, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, sep, win32 } from "node:path";
import { promisify } from "node:util";

export interface SshTarget {
  readonly host: string;
  readonly user: string;
  readonly port?: number;
  readonly hostKey: string | readonly string[];
  readonly identity: { readonly file: string } | { readonly agentSocket: string };
  /** Reuse a connection authenticated by this factory for nearby commands. */
  readonly keepConnection?: boolean;
  /** Absolute path of the local `ssh` program. The default looks it up by name in the search path. */
  readonly sshPath?: string;
  /** Absolute path of the local `ssh-keyscan` program. The default looks it up by name in the search path. */
  readonly sshKeyscanPath?: string;
  /** `PATH` for both local programs and their helpers, made of absolute folders. The default is the `PATH` of this process. */
  readonly searchPath?: string;
}

export interface SshConnection {
  open(argv: readonly [string, ...string[]], signal?: AbortSignal): ChildProcessWithoutNullStreams;
  close(): Promise<void>;
}

const hostName = /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/;
const userName = /^[a-zA-Z_][a-zA-Z0-9._-]*$/;
const fingerprint = /^SHA256:[A-Za-z0-9+/]{43}$/;
const run = promisify(execFile);
const minimumVersion = "8.5";

const endpointReasons = {
  refused: "refused the connection",
  timeout: "did not answer in time",
  noKeys: "did not provide usable host keys",
  unreachable: "could not be reached",
};

export function endpointMessage(host: string, port: number, reason: keyof typeof endpointReasons): string {
  const address = isIP(host) === 6 ? `[${host}]` : host;
  return `SSH at ${address}:${port} ${endpointReasons[reason]}.`;
}

// ssh-keyscan can exit without saying whether the port refused the connection, was silent,
// or answered without a key. This follow-up uses only TCP and takes no part in verification.
function scanFailure(host: string, port: number): Promise<SshError> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, signal: AbortSignal.timeout(5000) });
    const finish = (reason: keyof typeof endpointReasons) => {
      socket.destroy();
      resolve(new SshError("PROVIDER_UNAVAILABLE", endpointMessage(host, port, reason)));
    };
    socket.once("data", () => finish("noKeys"));
    socket.once("end", () => finish("noKeys"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") finish("refused");
      else if (error.code === "ETIMEDOUT" || error.code === "ABORT_ERR") finish("timeout");
      else finish("unreachable");
    });
  });
}

export class SshError extends Error {
  readonly code: "UNSUPPORTED" | "HOST_KEY_MISMATCH" | "PROVIDER_UNAVAILABLE";

  constructor(code: SshError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

function shellArgument(value: string): string {
  if (value.includes("\0")) throw new TypeError("An SSH argument contains a null byte");
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function plainPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !/[%$\r\n\0]/.test(value);
}

function programPath(value: unknown): value is string {
  return plainPath(value) && (process.platform !== "win32" || win32.parse(value).root.length > 1);
}

/** Look a program up only in the given folders. Windows would try the current folder before the search path. */
function findProgram(name: string, searchPath: string | undefined): string {
  if (searchPath === undefined) return name;
  const file = process.platform === "win32" ? name + ".exe" : name;
  // Preserve parent segments so the filesystem can resolve symlinks before `..`.
  const candidates = searchPath.split(delimiter).map((folder) => folder + (folder.endsWith(sep) ? "" : sep) + file);
  // Without a match, starting the first candidate reports a missing program.
  return candidates.find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  }) ?? candidates[0];
}

async function requireOpenSsh(program: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const { stderr } = await run(program, ["-V"], { env, timeout: 5000 });
    const match = /OpenSSH_(\d+)\.(\d+)/.exec(stderr);
    if (match && (Number(match[1]) > 8 || (Number(match[1]) === 8 && Number(match[2]) >= 5))) return;
  } catch {
    // The client must be available and identify itself before a connection opens.
  }
  throw new SshError("UNSUPPORTED", `Install OpenSSH client ${minimumVersion} or later.`);
}

async function knownHostsText(
  host: string, port: number, pin: string | readonly string[], program: string, env: NodeJS.ProcessEnv,
): Promise<string> {
  if (typeof pin === "string" && !pin.startsWith("SHA256:")) {
    if (!pin.trim() || pin.includes("\0") || Buffer.byteLength(pin) > 64 * 1024) {
      throw new TypeError("Provide known_hosts text or SHA-256 host fingerprints");
    }
    return pin + "\n";
  }
  const fingerprints = typeof pin === "string" ? [pin] : pin;
  if (!Array.isArray(fingerprints) || !fingerprints.length || fingerprints.some((value) =>
    typeof value !== "string" || !fingerprint.test(value)
  )) {
    throw new TypeError("Provide known_hosts text or SHA-256 host fingerprints");
  }
  let stdout;
  try {
    ({ stdout } = await run(program, ["-T", "5", "-p", String(port), host], { env, timeout: 7000, maxBuffer: 64 * 1024 }));
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    if (failure.code === "ENOENT") {
      throw new SshError("UNSUPPORTED", "Install ssh-keyscan from the OpenSSH client package.");
    }
    if (failure.killed && failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new SshError("PROVIDER_UNAVAILABLE", endpointMessage(host, port, "timeout"));
    }
    throw await scanFailure(host, port);
  }
  const matched = [];
  let hasKey = false;
  const lookup = port === 22 ? host : `[${host}]:${port}`;
  for (const line of stdout.split("\n")) {
    const [, algorithm, encoded] = line.trim().split(/\s+/);
    if (!algorithm || !/^[A-Za-z0-9._@-]+$/.test(algorithm) || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue;
    hasKey = true;
    const value = createHash("sha256").update(Buffer.from(encoded, "base64")).digest("base64").replace(/=+$/, "");
    if (fingerprints.includes("SHA256:" + value)) matched.push(`${lookup} ${algorithm} ${encoded}`);
  }
  if (!hasKey) throw await scanFailure(host, port);
  if (!matched.length) throw new SshError("HOST_KEY_MISMATCH", "The SSH host key did not match.");
  return matched.join("\n") + "\n";
}

export async function createSshConnection({
  host, user, port = 22, hostKey, identity, keepConnection, sshPath, sshKeyscanPath, searchPath,
}: SshTarget): Promise<SshConnection> {
  if (typeof host !== "string" || (!hostName.test(host) && !isIP(host)) ||
    typeof user !== "string" || !userName.test(user) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("Provide a valid SSH hostname, user and port");
  }
  if (!identity || ("file" in identity ? !plainPath(identity.file) : !plainPath(identity.agentSocket))) {
    throw new TypeError("Provide an explicit absolute SSH identity or agent socket path");
  }
  if ([sshPath, sshKeyscanPath].some((path) => path !== undefined && !programPath(path))) {
    throw new TypeError("Provide absolute paths for the ssh and ssh-keyscan programs");
  }
  if (searchPath !== undefined && (typeof searchPath !== "string" || !searchPath.split(delimiter).every(programPath))) {
    throw new TypeError("Provide only absolute folders in the SSH search path");
  }
  const localEnv = searchPath === undefined ? process.env : { ...process.env, PATH: searchPath };
  const sshProgram = sshPath ?? findProgram("ssh", searchPath);
  await requireOpenSsh(sshProgram, localEnv);
  const contents = await knownHostsText(host, port, hostKey, sshKeyscanPath ?? findProgram("ssh-keyscan", searchPath), localEnv);
  const multiplex = keepConnection === true && process.platform !== "win32";
  const temporary = tmpdir();
  const socketParent = multiplex && Buffer.byteLength(join(temporary, "runfn-ssh-000000", "mux")) >= 90 ? "/tmp" : temporary;
  const directory = await mkdtemp(join(socketParent, "runfn-ssh-"));
  const knownHosts = join(directory, "known_hosts");
  if (!plainPath(knownHosts)) {
    await rm(directory, { recursive: true, force: true });
    throw new SshError("UNSUPPORTED", "Use a temporary directory without SSH path expansion characters.");
  }
  try {
    await writeFile(knownHosts, contents, { mode: 0o600, flag: "wx" });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  // This private socket cannot select a connection from the user's SSH config.
  // OpenSSH reauthenticates with the same pin whenever the idle connection closes.
  const socket = join(directory, "mux");
  const fileIdentity = "file" in identity;
  const env = { PATH: localEnv.PATH, LC_ALL: "C", SSH_AUTH_SOCK: fileIdentity ? undefined : identity.agentSocket };
  const options = [
    "-F", devNull,
    "-T",
    "-p", String(port),
    "-l", user,
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${JSON.stringify(knownHosts)}`,
    "-o", `GlobalKnownHostsFile=${devNull}`,
    "-o", "UpdateHostKeys=no",
    "-o", "VerifyHostKeyDNS=no",
    "-o", "CheckHostIP=no",
    "-o", "ProxyCommand=none",
    "-o", "ProxyJump=none",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "ClearAllForwardings=yes",
    "-o", "PermitLocalCommand=no",
    "-o", "RemoteCommand=none",
    "-o", "PreferredAuthentications=publickey",
    "-o", fileIdentity ? "IdentityAgent=none" : "IdentityAgent=SSH_AUTH_SOCK",
    "-o", fileIdentity ? "IdentitiesOnly=yes" : "IdentityFile=none",
    ...(multiplex
      ? ["-o", "ControlMaster=auto", "-o", "ControlPersist=6", "-S", socket]
      : ["-o", "ControlMaster=no", "-o", "ControlPath=none"]),
    "-o", "ConnectTimeout=5",
    "-o", "ServerAliveInterval=2",
    "-o", "ServerAliveCountMax=2",
  ];
  if (fileIdentity) options.push("-i", identity.file);

  let closing: Promise<void> | undefined;
  return {
    open(argv, signal) {
      if (closing) throw new SshError("PROVIDER_UNAVAILABLE", "The SSH connection factory is closed.");
      signal?.throwIfAborted();
      const command = argv.map(shellArgument).join(" ");
      return spawn(sshProgram, [...options, "--", host, command], { env, signal });
    },
    close() {
      closing ??= (async () => {
        if (multiplex) {
          await run(sshProgram, [...options, "-O", "exit", "--", host], { env, timeout: 2_000 }).catch(() => {});
        }
        await rm(directory, { recursive: true, force: true });
      })();
      return closing;
    },
  };
}
