#!/usr/bin/env node
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, type BigIntStats } from "node:fs";
import { constants, lstat, open, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openWindowsFile, type WindowsFile } from "#windows-file";
import { createOutput, redactValue } from "@clifn/core";
import {
  DevFnConfigError,
  discoverProject,
  loadTrustedDevFnConfig,
  renderDevFnConfig,
  resolveContainedPath,
  resolveDevFnManifestPath,
  trustProject,
} from "@devfn/config";
import {
  DevFnError, DevFnOrchestrator, lifecycleOwnerMayRun, listRuntimeReceipts, oauthRelayStatus, selectRuntime, planPublicUrls, readRegisteredDomains, readTunnelBindings, recoverOrphanedProxyRoutes, recoverTunnel, registerDomain, registerTunnelBinding,
  ephemeralOriginDomain, resolveInstanceIdentity, resolveTunnelBinding, startOAuthRelay, stopOAuthRelay, tunnelStatus, unregisterDomain, unregisterTunnelBinding, type TunnelBindingInput,
} from "@devfn/core";
import { FilePortRegistry, renderPortInventory } from "@devfn/ports";
import { attach, listAttachedNames, planPlainNames, reclaimDeadAttaches, setUpPlainNames, type AttachedName, type AttachTlsMode } from "@devfn/proxy/attach";
import { defaultStateDir } from "@devfn/config";
import { forwardCommand } from "./forward-443.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  commandArgs: string[];
  json: boolean;
  yes: boolean;
  trust: boolean;
  configPath?: string;
  profile?: string;
  runtime?: string;
  stateDir?: string;
  output?: string;
  tail?: number;
  port?: number;
  allowPublic: boolean;
  tls?: string;
  certificateFile?: string;
  keyFile?: string;
  host?: string;
  checkHost?: string;
  ipv6?: boolean;
  dryRun: boolean;
  tunnel: Partial<Record<"provider" | "domain" | "accountId" | "zoneId" | "tunnelId" | "credentialsFile" | "apiTokenEnv" | "authtokenEnv" | "apiKeyEnv", string>>;
  nonproduction: boolean;
  ephemeral: boolean;
  rerunTasks: string[];
  /** --name values by route; "" stands for the profile's only local route. */
  localNames: Record<string, string>;
  /** Seconds the whole start may take (up, restart). */
  timeoutSeconds?: number;
}

export interface CliOptions { cwd?: string; env?: NodeJS.ProcessEnv; stdout?: (text: string) => void; stderr?: (text: string) => void; signal?: AbortSignal }

const HELP = `DevFn — portable local development environments

Usage: devfn <command> [options]

Commands:
  init                 Inspect a repository and preview or write devfn.config.ts
  up                   Reserve ports and start the selected profile
  down                 Stop only the selected runtime of this worktree
  restart              Restart the selected runtime of this worktree
  status               Show processes, services, ports, and health
  runtimes             List the runtimes of this checkout that have receipts
  logs [name]          Show process or Compose logs
  doctor               Diagnose runtimes, Docker, ports, leases, and proxy
  ports [gc|report]    Inspect, reconcile, collect (incl. orphaned routes), or report port state
  url [name]           Print resolved local URLs
  attach <name> --port <port> [--tls none] [-- <command> ...]
                       Hold a plain <name>.localhost route for a loopback port while a process runs
  domains [list|register|unregister]  Manage machine-owned development domains
  oauth-relay [status|start <domain>|stop]  Manage the machine's OAuth callback relay
  setup                Set up plain https://<name>.localhost addresses, asking once before anything changes
  forward-443 [install|check|undo|print]
                       macOS: forward loopback port 443 to the DevFn HTTPS port (one sudo step)
  tunnel [list|register <name>|unregister <name>|urls|status <name>|recover <name>]
                       Manage machine public tunnel bindings and preview public URLs

Options:
  --profile <name>     Select a named profile
  --runtime <name>     Select a named runtime of this checkout (up, down, restart, status,
                       logs, doctor, url, tunnel urls); omitted selects the default runtime
  --config <path>      Use an explicit manifest
  --json               Emit one machine-readable JSON value
  --version            Print the DevFn CLI version
  --trust              Trust the current manifest digest before loading it
  --allow-public       Confirm processes, ports or tunnel routes declared as public exposure
  --timeout <seconds>  up, restart: bound the whole start; on expiry what it started is rolled back
                       (DEVFN_START_TIMEOUT). Pass a value below your shell's own timeout.
                       SIGINT, SIGTERM or SIGHUP during a start also roll it back
                       (DEVFN_START_INTERRUPTED); a second signal ends DevFn at once.
  --rerun-task <name>  Run a task on this start although its record would skip or block it (repeatable)
  --name [<route>=]<name>
                       up, restart: serve a local route on exactly <name>.localhost for this start
                       (the profile's only local route, or the named one; repeatable). One running
                       lifecycle holds a name at a time.
  --yes                Confirm devfn init writes
  --state-dir <path>   Override machine state (primarily for testing)
  --output <path>      Write a ports report
  --tail <count>       Limit log lines
  --port <port>        attach: loopback TCP port to proxy to (1-65535)
  --tls <mode>         Domain TLS (internal|certificate) or attach TLS (internal|none)
  --cert <path>        Certificate PEM for certificate TLS
  --key <path>         Private key PEM for certificate TLS
  --host <label>       OAuth relay host label (default auth) or attach loopback host (127.0.0.1|::1)
  --provider <name>    Tunnel binding provider: cloudflare (default) or ngrok
  --domain, --account-id, --zone-id, --tunnel-id, --credentials-file, --api-token-env
                       Cloudflare binding fields; the token is read from the named variable, never stored
  --authtoken-env, --api-key-env
                       ngrok binding credential variable names; values are never stored
  --ipv6, --no-ipv6    forward-443: include or omit the ::1 rule (default: when ::1 is available)
  --check-host <name>  forward-443 check: the .localhost name to request (default rhombus.localhost)
  --dry-run            setup, forward-443: print the privileged script instead of running it
  --ephemeral          Register an ngrok binding whose URLs are assigned only after start
  --nonproduction      Confirm a tunnel binding uses a nonproduction account and domain
`;

const TUNNEL_OPTIONS = { "--provider": "provider", "--domain": "domain", "--account-id": "accountId", "--zone-id": "zoneId", "--tunnel-id": "tunnelId", "--credentials-file": "credentialsFile",
  "--api-token-env": "apiTokenEnv", "--authtoken-env": "authtokenEnv", "--api-key-env": "apiKeyEnv" } as const;

function parse(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const commandArgs: string[] = [];
  const values: Record<string, string | boolean> = {};
  const rerunTasks: string[] = [];
  const localNames: Record<string, string> = Object.create(null) as Record<string, string>;
  const takesValue = new Set(["--profile", "--runtime", "--config", "--state-dir", "--output", "--tail", "--port", "--tls", "--cert", "--key", "--host", "--check-host", "--timeout", ...Object.keys(TUNNEL_OPTIONS)]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") { commandArgs.push(...argv.slice(index + 1)); break; }
    if (!token.startsWith("--")) { positionals.push(token); continue; }
    if (token === "--rerun-task") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new DevFnError("DEVFN_RUNTIME_INVALID", `${token} requires a value.`);
      if (!rerunTasks.includes(value)) rerunTasks.push(value);
      index += 1;
      continue;
    }
    if (token === "--name") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new DevFnError("DEVFN_RUNTIME_INVALID", `${token} requires a value.`);
      const separator = value.indexOf("=");
      const route = separator < 0 ? "" : value.slice(0, separator);
      const name = separator < 0 ? value : value.slice(separator + 1);
      if ((separator >= 0 && !route) || !name) throw new DevFnError("DEVFN_RUNTIME_INVALID", "--name takes <name> or <route>=<name>.");
      if (Object.hasOwn(localNames, route)) throw new DevFnError("DEVFN_RUNTIME_INVALID", route ? `--name names route ${route} more than once.` : "--name <name> is given more than once; name each route with <route>=<name>.");
      localNames[route] = name;
      index += 1;
      continue;
    }
    if (takesValue.has(token)) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new DevFnError("DEVFN_RUNTIME_INVALID", `${token} requires a value.`);
      values[token] = value; index += 1;
    } else if (["--json", "--yes", "--trust", "--allow-public", "--nonproduction", "--ephemeral", "--help", "--version", "--ipv6", "--no-ipv6", "--dry-run"].includes(token)) values[token] = true;
    else throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown option ${token}.`);
  }
  const tailValue = values["--tail"];
  const tail = typeof tailValue === "string" && /^\d+$/.test(tailValue) ? Number(tailValue) : undefined;
  if (tailValue !== undefined && (tail === undefined || !Number.isSafeInteger(tail))) throw new DevFnError("DEVFN_RUNTIME_INVALID", "--tail must be a non-negative integer.");
  const portValue = values["--port"];
  const port = typeof portValue === "string" && /^\d+$/.test(portValue) ? Number(portValue) : undefined;
  if (portValue !== undefined && (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535)) throw new DevFnError("DEVFN_RUNTIME_INVALID", "--port must be an integer between 1 and 65535.");
  const timeoutValue = values["--timeout"];
  const timeoutSeconds = typeof timeoutValue === "string" && /^(\d+(\.\d+)?|\.\d+)$/.test(timeoutValue) ? Number(timeoutValue) : undefined;
  if (timeoutValue !== undefined && (timeoutSeconds === undefined || !(timeoutSeconds > 0) || timeoutSeconds > 2_147_483)) throw new DevFnError("DEVFN_RUNTIME_INVALID", "--timeout must be a positive number of seconds (at most 2147483).");
  return {
    command: values["--help"] ? "help" : values["--version"] ? "version" : positionals.shift() ?? "help",
    positionals,
    commandArgs,
    json: values["--json"] === true,
    yes: values["--yes"] === true,
    trust: values["--trust"] === true,
    allowPublic: values["--allow-public"] === true,
    ...(typeof values["--profile"] === "string" ? { profile: values["--profile"] } : {}),
    ...(typeof values["--runtime"] === "string" ? { runtime: values["--runtime"] } : {}),
    ...(typeof values["--config"] === "string" ? { configPath: values["--config"] } : {}),
    ...(typeof values["--state-dir"] === "string" ? { stateDir: values["--state-dir"] } : {}),
    ...(typeof values["--output"] === "string" ? { output: values["--output"] } : {}),
    ...(tail === undefined ? {} : { tail }),
    ...(port === undefined ? {} : { port }),
    ...(typeof values["--tls"] === "string" ? { tls: values["--tls"] } : {}),
    ...(typeof values["--cert"] === "string" ? { certificateFile: values["--cert"] } : {}),
    ...(typeof values["--key"] === "string" ? { keyFile: values["--key"] } : {}),
    ...(typeof values["--host"] === "string" ? { host: values["--host"] } : {}),
    ...(typeof values["--check-host"] === "string" ? { checkHost: values["--check-host"] } : {}),
    ...(values["--ipv6"] === true || values["--no-ipv6"] === true ? { ipv6: values["--ipv6"] === true && values["--no-ipv6"] !== true } : {}),
    dryRun: values["--dry-run"] === true,
    tunnel: Object.fromEntries(Object.entries(TUNNEL_OPTIONS).flatMap(([flag, key]) => typeof values[flag] === "string" ? [[key, values[flag]]] : [])),
    nonproduction: values["--nonproduction"] === true,
    ephemeral: values["--ephemeral"] === true,
    rerunTasks,
    localNames,
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
  };
}

function errorPayload(error: unknown): { code: string; message: string; details?: unknown } {
  if (error && typeof error === "object") {
    const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
    return { code: typeof candidate.code === "string" && candidate.code.startsWith("DEVFN_") ? candidate.code : "DEVFN_FAILED", message: typeof candidate.message === "string" ? candidate.message : String(error), ...(candidate.details === undefined ? {} : { details: redactValue(candidate.details) }) };
  }
  return { code: "DEVFN_FAILED", message: String(error) };
}

async function trustedConfig(args: ParsedArgs, cwd: string, stateDir: string) {
  const manifest = await resolveDevFnManifestPath({ cwd, configPath: args.configPath });
  if (args.trust) await trustProject(manifest.root, manifest.path, stateDir);
  try { return await loadTrustedDevFnConfig({ cwd, configPath: manifest.path, stateDir }); }
  catch (error) {
    if (error instanceof DevFnConfigError) throw error;
    if (error instanceof Error && error.message.startsWith("DevFn manifest is not trusted:")) {
      throw new DevFnError("DEVFN_MANIFEST_UNTRUSTED", `Manifest ${manifest.path} can define lifecycle commands and is not trusted. Review it, then rerun with --trust.`);
    }
    throw error;
  }
}

// The runtime ignore file is never opened through a final link (CLI-24). A new file is created exclusively. An existing
// one is opened read-only first, without O_CREAT so a dangling link is never created through, and opened for appending
// only when it still lacks the entry, so a read-only file or mount that already lists it needs no write access.
// The flags are read at each call so tests can run without O_NOFOLLOW.
const IGNORE_NOT_A_FILE = new Set(["ELOOP", "EMLINK", "ENXIO", "ENOENT", "EISDIR"]);

function ignoreOpenFlags() {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  // O_NONBLOCK keeps a FIFO at the path from blocking the open.
  const existing = noFollow | (constants.O_NONBLOCK ?? 0);
  return { create: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, read: constants.O_RDONLY | existing, append: constants.O_WRONLY | constants.O_APPEND | existing };
}

const ignoreNotAFile = () => new DevFnConfigError("DEVFN_CONFIG_INVALID", ".gitignore is a link or other entry that is not a regular file; init will not update it.");
const runtimeIgnoreEntry = ".devfn/\n";
const hasRuntimeIgnore = (ignore: string) => ignore.split(/\r?\n/).includes(".devfn/");
const runtimeIgnoreSuffix = (ignore: string) => Buffer.from(`${ignore.endsWith("\n") || ignore.length === 0 ? "" : "\n"}${runtimeIgnoreEntry}`);

function withCurrentWindowsIgnore<T>(ignorePath: string, mode: "read" | "append", use: (file: WindowsFile) => T): T {
  let file: WindowsFile | undefined;
  try {
    file = openWindowsFile(ignorePath, mode);
    if (!file.isCurrent()) throw ignoreNotAFile();
    return use(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (IGNORE_NOT_A_FILE.has(code) || ((code === "EACCES" || code === "EPERM") && !lstatSync(ignorePath, { throwIfNoEntry: false })?.isFile())) {
      throw ignoreNotAFile();
    }
    throw error;
  } finally {
    file?.close();
  }
}

async function addWindowsRuntimeIgnore(ignorePath: string): Promise<void> {
  let created: WindowsFile | undefined;
  try {
    created = openWindowsFile(ignorePath, "create");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" && !(await lstat(ignorePath).catch(() => undefined))) throw error;
  }
  if (created !== undefined) {
    try { created.write(Buffer.from(runtimeIgnoreEntry)); }
    finally { created.close(); }
    return;
  }
  withCurrentWindowsIgnore(ignorePath, "read", (reader) => {
    const ignore = reader.read().toString("utf8");
    if (hasRuntimeIgnore(ignore)) return;
    withCurrentWindowsIgnore(ignorePath, "append", (writer) => {
      if (writer.identity !== reader.identity) throw ignoreNotAFile();
      writer.write(runtimeIgnoreSuffix(ignore));
    });
  });
}

/**
 * Opens the existing runtime ignore file with `flags` and returns the handle only if it is the regular file now at the
 * path and, when `expected` is given, the same file as that earlier one. A failed open is rethrown unless the path no
 * longer holds a regular file.
 */
async function openIgnoreFile(ignorePath: string, flags: number, expected?: BigIntStats): Promise<{ handle: FileHandle; stats: BigIntStats }> {
  let handle: FileHandle;
  try {
    handle = await open(ignorePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && IGNORE_NOT_A_FILE.has(code)) throw ignoreNotAFile();
    // Without O_NOFOLLOW the failed open may have followed a link swapped in for the file.
    if (!(await lstat(ignorePath).catch(() => undefined))?.isFile()) throw ignoreNotAFile();
    throw error;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    const atPath = await lstat(ignorePath, { bigint: true }).catch(() => undefined);
    const same = (other: BigIntStats | undefined) => other?.isFile() === true && other.dev === stats.dev && other.ino === stats.ino;
    if (!stats.isFile() || !same(atPath) || (expected !== undefined && !same(expected))) throw ignoreNotAFile();
    return { handle, stats };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Writes all of `bytes` through `handle`; a single write may be short. */
async function writeAll(handle: FileHandle, bytes: Buffer, ignorePath: string): Promise<void> {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    if (bytesWritten === 0) throw new Error(`Could not append to ${ignorePath}.`);
    offset += bytesWritten;
  }
}

async function addRuntimeIgnore(ignorePath: string): Promise<void> {
  if (process.platform === "win32") return addWindowsRuntimeIgnore(ignorePath);
  const flags = ignoreOpenFlags();
  let created: FileHandle | undefined;
  try {
    created = await open(ignorePath, flags.create, 0o666);
  } catch (error) {
    // A read-only mount or directory may refuse the create even though the file exists; only a missing one fails here.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" && !(await lstat(ignorePath).then(() => true, () => false))) throw error;
  }
  if (created !== undefined) {
    try { await writeAll(created, Buffer.from(runtimeIgnoreEntry), ignorePath); }
    finally { await created.close(); }
    return;
  }
  const reader = await openIgnoreFile(ignorePath, flags.read);
  let ignore: string;
  try { ignore = (await reader.handle.readFile()).toString("utf8"); }
  finally { await reader.handle.close(); }
  if (hasRuntimeIgnore(ignore)) return;
  // O_APPEND writes at the end even if the file changed after the read; the newline is decided from the bytes read.
  const writer = await openIgnoreFile(ignorePath, flags.append, reader.stats);
  try { await writeAll(writer.handle, runtimeIgnoreSuffix(ignore), ignorePath); }
  finally { await writer.handle.close(); }
}

async function initCommand(args: ParsedArgs, cwd: string): Promise<Record<string, unknown>> {
  const configName = args.configPath ?? "devfn.config.ts";
  if (path.extname(configName).toLowerCase() !== ".ts") throw new DevFnConfigError("DEVFN_CONFIG_INVALID", `devfn init can only generate a TypeScript manifest; ${configName} must end in .ts.`);
  if (path.isAbsolute(configName) || path.dirname(configName) !== ".") throw new DevFnConfigError("DEVFN_CONFIG_INVALID", "devfn init can only generate a manifest at the repository root.");
  try { await resolveDevFnManifestPath({ cwd, configPath: args.configPath }); throw new DevFnConfigError("DEVFN_CONFIG_INVALID", "A DevFn manifest already exists; init will not overwrite it."); }
  catch (error) { if (!(error instanceof DevFnConfigError) || error.code !== "DEVFN_CONFIG_NOT_FOUND") throw error; }
  // The lookup above follows links, so a dangling link at the target reads as missing; lstat sees the entry itself.
  if (await lstat(path.join(cwd, configName)).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; })) {
    throw new DevFnConfigError("DEVFN_CONFIG_INVALID", `${configName} already exists as a link or other entry; init will not overwrite it.`);
  }
  const discovery = await discoverProject(cwd);
  const content = renderDevFnConfig(discovery.config, discovery.findings);
  if (!args.yes) return { ok: true, written: false, preview: content, findings: discovery.findings, confirmationRequired: "Review the preview, then rerun devfn init --yes." };
  const manifest = path.join(cwd, configName);
  let created: WindowsFile | undefined;
  try {
    try {
      if (process.platform === "win32") {
        created = openWindowsFile(manifest, "create");
        created.write(Buffer.from(content));
      } else {
        await writeFile(manifest, content, { encoding: "utf8", flag: "wx" });
      }
    } catch (error) {
      if (created === undefined && ((error as NodeJS.ErrnoException).code === "EEXIST" ||
        (process.platform === "win32" && await lstat(manifest).catch(() => undefined) !== undefined))) {
        throw new DevFnConfigError("DEVFN_CONFIG_INVALID", `${configName} appeared while init was running; init will not overwrite it.`);
      }
      throw error;
    }
    try {
      await addRuntimeIgnore(await resolveContainedPath(cwd, ".gitignore", ".gitignore"));
    } catch (error) {
      if (created !== undefined) {
        try { created.rollback(); } catch { /* Keep the original init error. */ }
      } else {
        await rm(manifest, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  } catch (error) {
    try { created?.close(); } catch { /* Keep the original init error. */ }
    throw error;
  }
  created?.close();
  return { ok: true, written: true, manifest, findings: discovery.findings };
}

type LoadedConfig = Awaited<ReturnType<typeof trustedConfig>>;

interface AttachedSummaryItem {
  name: string;
  hostname: string;
  url: string;
  urls: string[];
  targetHost: "127.0.0.1" | "::1";
  targetPort: number;
  tls: AttachTlsMode;
  pid: number;
  holder: string;
}

function formatAttachedSummary(items: readonly AttachedName[]): AttachedSummaryItem[] {
  return items.map((item) => ({
    name: item.name,
    hostname: item.hostname,
    url: item.url,
    urls: item.urls,
    targetHost: item.targetHost,
    targetPort: item.targetPort,
    tls: item.tls,
    pid: item.pid,
    holder: `pid ${item.pid}`,
  }));
}

async function attachCommand(
  args: ParsedArgs,
  cwd: string,
  stateDir: string,
  options: CliOptions,
  output: ReturnType<typeof createOutput>,
): Promise<number> {
  if (args.positionals.length !== 1) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Usage: devfn attach <name> --port <port> [--host <addr>] [--tls none|internal] [--json] [-- <command> ...].");
  }
  if (args.port === undefined) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "devfn attach requires --port <port>.");
  }
  const hasCommand = args.commandArgs.length > 0;
  const env = options.env ?? process.env;

  const cancel = new AbortController();
  let receivedSignal: NodeJS.Signals | undefined;
  const onExternalAbort = () => cancel.abort();
  if (options.signal?.aborted) {
    cancel.abort();
    return 1;
  }
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const setupSignalHandlers = new Map<NodeJS.Signals, () => void>();
  const uninstallSetupSignals = () => {
    for (const [signal, handler] of setupSignalHandlers) process.removeListener(signal, handler);
    setupSignalHandlers.clear();
  };
  for (const signal of START_SIGNALS) {
    const handler = () => {
      if (cancel.signal.aborted) {
        // A second signal forces immediate termination, matching `devfn up`.
        uninstallSetupSignals();
        options.signal?.removeEventListener("abort", onExternalAbort);
        try { process.kill(process.pid, signal); } catch { process.exit(128 + (osConstants.signals[signal] ?? 1)); }
        return;
      }
      receivedSignal ??= signal;
      cancel.abort();
    };
    setupSignalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  let handle: Awaited<ReturnType<typeof attach>>;
  try {
    handle = await attach({
      name: args.positionals[0],
      port: args.port,
      ...(args.host !== undefined ? { host: args.host } : {}),
      ...(args.tls !== undefined ? { tls: args.tls as AttachTlsMode } : {}),
      stateDir,
      env,
      waitForHealth: !hasCommand,
      registerExitHandlers: false,
      signal: cancel.signal,
    });
  } catch (error) {
    uninstallSetupSignals();
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (cancel.signal.aborted) {
      return receivedSignal ? 128 + (osConstants.signals[receivedSignal] ?? 1) : 1;
    }
    throw error;
  }

  if (hasCommand) {
    let exitCode = 1;
    let ended = false;
    let cleanupError: string | undefined;
    try {
      if (!args.json) plainLines([handle.url], options);
      if (cancel.signal.aborted) {
        return receivedSignal ? 128 + (osConstants.signals[receivedSignal] ?? 1) : 1;
      }
      const writeStdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
      const writeStderr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
      const pipeOutput = args.json || options.stdout !== undefined || options.stderr !== undefined;
      const child = spawn(args.commandArgs[0], args.commandArgs.slice(1), {
        cwd,
        env: { ...env, DEVFN_ATTACH_URL: handle.url, DEVFN_ATTACH_HOSTNAME: handle.hostname },
        stdio: pipeOutput ? ["inherit", "pipe", "pipe"] : "inherit",
        // The child stays in devfn's session and foreground process group, so job control (Ctrl-Z, Ctrl-\),
        // SIGWINCH and /dev/tty keep working for it.
      });
      if (pipeOutput) {
        // Decoded as streams, since a chunk can end within a character.
        child.stdout?.setEncoding("utf8").on("data", args.json ? writeStderr : writeStdout);
        child.stderr?.setEncoding("utf8").on("data", writeStderr);
      }
      uninstallSetupSignals();
      const forwarders = new Map<NodeJS.Signals, () => void>();
      let hangupTimer: NodeJS.Timeout | undefined;
      let terminating = false;
      const forwardToChild = (signal: NodeJS.Signals) => {
        // Any forwarded signal replaces a hangup that is still waiting.
        clearTimeout(hangupTimer);
        hangupTimer = undefined;
        if (signal === "SIGTERM") terminating = true;
        try { child.kill(signal); } catch { /* exited */ }
      };
      // On an interactive terminal, Ctrl-C already reaches the child through the shared foreground process group.
      // Sending it again would force-stop commands that treat a second SIGINT that way (docker compose, turbo), so
      // SIGINT is never forwarded there. Closing the terminal usually hangs up the whole group too, but can reach
      // devfn alone when it leads the session, so SIGHUP is forwarded only if the child is still running after a
      // grace period, and never after a SIGTERM, which could cut a shutdown short. SIGTERM is always forwarded at once.
      const interactive = process.platform !== "win32" && Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);
      const onChildAbort = () => forwardToChild(receivedSignal ?? "SIGTERM");
      for (const signal of START_SIGNALS) {
        const handler = () => {
          receivedSignal ??= signal;
          if (interactive && signal === "SIGINT") return;
          if (interactive && signal === "SIGHUP") {
            if (!terminating) hangupTimer ??= setTimeout(() => forwardToChild(signal), TERMINAL_HANGUP_GRACE_MS);
            return;
          }
          forwardToChild(signal);
        };
        forwarders.set(signal, handler);
        process.on(signal, handler);
      }
      if (cancel.signal.aborted) onChildAbort();
      else cancel.signal.addEventListener("abort", onChildAbort, { once: true });
      try {
        const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | { error: Error }>((resolve) => {
          child.on("error", (error) => {
            // Without a PID it never started. Later errors, such as a signal the child's owner refuses, leave it running under its name.
            if (child.pid === undefined) resolve({ error });
            else writeStderr(`devfn: ${args.commandArgs[0]}: ${error.message}\n`);
          });
          child.once("exit", (code, signal) => resolve({ code, signal }));
        });
        if ("error" in outcome) {
          throw new DevFnError("DEVFN_RUNTIME_INVALID", `Could not start command ${args.commandArgs[0]}: ${outcome.error.message}`);
        }
        exitCode = outcome.code !== null
          ? outcome.code
          : outcome.signal
            ? 128 + (osConstants.signals[outcome.signal] ?? 1)
            : 1;
        ended = true;
      } finally {
        for (const [signal, handler] of forwarders) process.removeListener(signal, handler);
        clearTimeout(hangupTimer);
        cancel.signal.removeEventListener("abort", onChildAbort);
      }
    } finally {
      uninstallSetupSignals();
      options.signal?.removeEventListener("abort", onExternalAbort);
      try { await handle.release(); }
      catch (error) {
        // The command's own result stands; the next DevFn command retries the cleanup.
        if (!ended) throw error;
        cleanupError = error instanceof Error ? error.message : String(error);
        (options.stderr ?? ((text: string) => { process.stderr.write(text); }))(`devfn: could not remove ${handle.hostname}: ${cleanupError}\n`);
      }
    }
    if (args.json) {
      output.json(redactResult({
        ok: exitCode === 0,
        name: handle.name,
        hostname: handle.hostname,
        url: handle.url,
        urls: handle.urls,
        targetHost: handle.targetHost,
        targetPort: handle.targetPort,
        tls: handle.tls,
        pid: handle.pid,
        forward443: handle.forward443,
        exitCode,
        ...(cleanupError === undefined ? {} : { cleanupError }),
      }, false));
    }
    return exitCode;
  }

  try {
    if (!cancel.signal.aborted) {
      if (args.json) {
        output.json(redactResult({
          ok: true,
          name: handle.name,
          hostname: handle.hostname,
          url: handle.url,
          urls: handle.urls,
          targetHost: handle.targetHost,
          targetPort: handle.targetPort,
          tls: handle.tls,
          pid: handle.pid,
          forward443: handle.forward443,
        }, false));
      } else {
        plainLines([handle.url], options);
      }
      await new Promise<void>((resolve) => {
        if (cancel.signal.aborted) { resolve(); return; }
        // Keep the Node event loop alive while holding the attached route until a signal or abort arrives.
        const keepAlive = setInterval(() => {}, 60_000);
        const done = () => {
          clearInterval(keepAlive);
          cancel.signal.removeEventListener("abort", done);
          resolve();
        };
        cancel.signal.addEventListener("abort", done, { once: true });
      });
    }
  } finally {
    uninstallSetupSignals();
    options.signal?.removeEventListener("abort", onExternalAbort);
    await handle.release();
  }
  return 0;
}

async function portsGc(stateDir: string, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  let attachReclaimError: unknown;
  const reclaimedAttaches = await reclaimDeadAttaches(stateDir, { env, ignoreUnreadable: true }).catch((error: unknown) => {
    attachReclaimError = error;
    return [] as Awaited<ReturnType<typeof reclaimDeadAttaches>>;
  });
  // Orphaned routes go first so their target ports and listener claims can
  // be collected in the same run.
  // An owner whose public withdrawal fails keeps its routes, which hold its
  // ports; every other lease is still collected before that is reported.
  const recovery: { recovered: string[]; error?: DevFnError } = await recoverOrphanedProxyRoutes(stateDir).then((recovered) => ({ recovered }), (error: unknown) => {
    if (!(error instanceof DevFnError) || !Array.isArray(error.details?.recovered)) throw error;
    return { recovered: error.details.recovered as string[], error };
  });
  await registry.reconcile();
  const removed = await registry.gc();
  const recoveredRoutes = [...new Set([...reclaimedAttaches.map((item) => item.instanceId), ...recovery.recovered])];
  if (recovery.error) {
    throw new DevFnError(recovery.error.code, recovery.error.message, {
      ...recovery.error.details,
      removed,
      recovered: recoveredRoutes,
      ...(attachReclaimError ? { attachReclaimError: attachReclaimError instanceof Error ? attachReclaimError.message : String(attachReclaimError) } : {}),
    });
  }
  if (attachReclaimError) {
    const message = attachReclaimError instanceof Error ? attachReclaimError.message : String(attachReclaimError);
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `Attach cleanup failed during ports gc: ${message}`, { removed, recovered: recoveredRoutes });
  }
  return { ok: true, removed, recoveredRoutes };
}

async function portsCommand(args: ParsedArgs, cwd: string, stateDir: string, loaded: LoadedConfig | undefined, env: NodeJS.ProcessEnv): Promise<unknown> {
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const action = args.positionals[0];
  if (action === "gc") return await portsGc(stateDir, env);
  if (action !== undefined && action !== "report") throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown ports action ${action}. Expected gc or report.`);
  const state = await registry.reconcile();
  if (action === undefined) return { ok: true, revision: state.revision, allocations: state.allocations.filter((item) => item.state !== "released") };
  if (!loaded) throw new DevFnConfigError("DEVFN_CONFIG_NOT_FOUND", "No DevFn manifest found.");
  const { loadDevFnPolicy } = await import("@devfn/config");
  const { renderPolicyInventory } = await import("@devfn/ports");
  const policy = await loadDevFnPolicy(loaded.root, loaded.config.policy);
  const report = `${renderPolicyInventory(policy?.policy ?? null)}\n${renderPortInventory(state)}`;
  const reportPath = args.output ? await resolveContainedPath(cwd, args.output, "--output") : undefined;
  if (reportPath) await writeFile(reportPath, report, { encoding: "utf8", mode: 0o600 });
  return { ok: true, report, ...(reportPath ? { output: reportPath } : {}) };
}

async function urlCommand(args: ParsedArgs, orchestrator: DevFnOrchestrator, loaded: LoadedConfig | undefined, stateDir: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  const attached = await listAttachedNames(stateDir, { reclaim: false, env, ignoreUnreadable: true });
  const status = loaded
    ? await orchestrator.status({ config: loaded.config, root: loaded.root, stateDir, probeRoutes: false, ...(args.runtime ? { runtime: args.runtime } : {}) }) as { urls?: Record<string, string> }
    : undefined;
  const name = args.positionals[0];
  if (!name) {
    const urls: Record<string, string> = { ...(status?.urls ?? {}) };
    for (const item of attached) {
      if (!Object.prototype.hasOwnProperty.call(urls, item.name)) urls[item.name] = item.url;
    }
    return { ok: true, urls, ...(attached.length ? { attached: formatAttachedSummary(attached) } : {}) };
  }
  const url = status?.urls && Object.prototype.hasOwnProperty.call(status.urls, name) ? status.urls[name] : undefined;
  if (url) return { ok: true, name, url };
  const attachedMatch = attached.find((item) => item.name === name || item.hostname === name);
  if (attachedMatch) return { ok: true, name: attachedMatch.name, url: attachedMatch.url, pid: attachedMatch.pid, holder: `pid ${attachedMatch.pid}` };
  throw new DevFnError("DEVFN_URL_NOT_FOUND", `No HTTP or proxy URL is resolved for ${name}. Inspect devfn ports for its transport allocation.`);
}

async function domainsCommand(args: ParsedArgs, cwd: string, stateDir: string, loaded: LoadedConfig): Promise<unknown> {
  const action = args.positionals[0] ?? "list";
  const identity = await resolveInstanceIdentity(loaded.config.project.id, loaded.root);
  if (action === "list") {
    if (args.positionals.length > 1) throw new DevFnError("DEVFN_RUNTIME_INVALID", "domains list takes no arguments.");
    return { ok: true, domains: (await readRegisteredDomains(stateDir)).filter((domain) => domain.projectId === identity.projectId && domain.repositoryIdentity === identity.repositoryIdentity) };
  }
  const domain = args.positionals[1];
  if (!domain || args.positionals.length !== 2) throw new DevFnError("DEVFN_RUNTIME_INVALID", "domains register/unregister requires exactly one domain.");
  if (action === "register") {
    if (args.tls !== "internal" && args.tls !== "certificate") throw new DevFnError("DEVFN_RUNTIME_INVALID", "--tls must be internal or certificate; DNS-01 requires a validated adapter and is unavailable.");
    const registered = await registerDomain(stateDir, { domain, projectId: identity.projectId, repositoryIdentity: identity.repositoryIdentity,
      tls: args.tls, ...(args.certificateFile ? { certificateFile: path.resolve(cwd, args.certificateFile) } : {}), ...(args.keyFile ? { keyFile: path.resolve(cwd, args.keyFile) } : {}) });
    return { ok: true, domain: registered };
  }
  if (action === "unregister") { await unregisterDomain(stateDir, domain, identity.projectId, identity.repositoryIdentity); return { ok: true, domain, removed: true }; }
  throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown domains action ${action}.`);
}

/** The relay is machine state: only start reads the trusted project, for its identity. */
async function oauthRelayCommand(args: ParsedArgs, stateDir: string, load: () => Promise<LoadedConfig>): Promise<unknown> {
  const [action = "status", domain, ...extra] = args.positionals;
  if (action === "start") {
    if (!domain || extra.length) throw new DevFnError("DEVFN_RUNTIME_INVALID", "oauth-relay start requires exactly one registered domain.");
    const loaded = await load();
    const identity = await resolveInstanceIdentity(loaded.config.project.id, loaded.root);
    return { ok: true, relay: await startOAuthRelay({ stateDir, domain, projectId: identity.projectId, repositoryIdentity: identity.repositoryIdentity, ...(args.host ? { host: args.host } : {}) }) };
  }
  if (domain !== undefined || args.host !== undefined) throw new DevFnError("DEVFN_RUNTIME_INVALID", `oauth-relay ${action} takes no domain or --host.`);
  if (action === "stop") return { ok: true, ...await stopOAuthRelay(stateDir) };
  if (action === "status") return { ok: true, relay: await oauthRelayStatus(stateDir) };
  throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown oauth-relay action ${action}. Expected status, start or stop.`);
}

/** The binding a tunnel register command describes; the options of one provider only. */
function tunnelBindingInput(args: ParsedArgs, cwd: string, name: string, identity: { projectId: string; repositoryIdentity: string }): TunnelBindingInput {
  const { provider = "cloudflare", domain, accountId, zoneId, tunnelId, credentialsFile, apiTokenEnv, authtokenEnv, apiKeyEnv } = args.tunnel;
  if (!args.nonproduction) throw new DevFnError("DEVFN_RUNTIME_INVALID", "tunnel register requires --nonproduction; DevFn binds only nonproduction tunnels and domains.");
  const base = { name, projectId: identity.projectId, repositoryIdentity: identity.repositoryIdentity, nonproduction: true as const };
  if (provider === "cloudflare") {
    if (!domain || !accountId || !zoneId || !tunnelId || !credentialsFile || !apiTokenEnv || authtokenEnv || apiKeyEnv || args.ephemeral) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", "tunnel register for cloudflare requires --domain, --account-id, --zone-id, --tunnel-id, --credentials-file and --api-token-env, and no ngrok options.");
    }
    return { ...base, provider, domain, cloudflare: { accountId, zoneId, tunnelId, credentialsFile: path.resolve(cwd, credentialsFile), apiTokenEnv } };
  }
  if (provider !== "ngrok") throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown tunnel provider ${provider}. Expected cloudflare or ngrok.`);
  if (!authtokenEnv || accountId || zoneId || tunnelId || credentialsFile || apiTokenEnv) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "tunnel register for ngrok requires --authtoken-env and takes no Cloudflare options.");
  }
  if (args.ephemeral) {
    if (domain) throw new DevFnError("DEVFN_RUNTIME_INVALID", "An ephemeral ngrok binding takes no --domain; the provider assigns its URLs after start.");
    return { ...base, provider, domain: ephemeralOriginDomain(name), ngrok: { endpoints: "ephemeral", authtokenEnv, ...(apiKeyEnv ? { apiKeyEnv } : {}) } };
  }
  if (!domain || !apiKeyEnv) throw new DevFnError("DEVFN_RUNTIME_INVALID", "tunnel register for ngrok reserved endpoints requires --domain, whose wildcard *.<domain> the account reserves, and --api-key-env; use --ephemeral for assigned URLs.");
  return { ...base, provider, domain, ngrok: { endpoints: "reserved", authtokenEnv, apiKeyEnv } };
}

/** Machine tunnel bindings of the current repository and project, and its public URLs and their timing. */
async function tunnelCommand(args: ParsedArgs, cwd: string, stateDir: string, loaded: LoadedConfig): Promise<unknown> {
  const [action = "list", name, ...extra] = args.positionals;
  const identity = await resolveInstanceIdentity(loaded.config.project.id, loaded.root);
  if (extra.length || (["list", "urls"].includes(action) ? name !== undefined : !name)) throw new DevFnError("DEVFN_RUNTIME_INVALID", `tunnel ${action} ${["list", "urls"].includes(action) ? "takes no binding name" : "requires exactly one binding name"}.`);
  if (action !== "register" && (Object.keys(args.tunnel).length || args.nonproduction || args.ephemeral)) throw new DevFnError("DEVFN_RUNTIME_INVALID", `tunnel ${action} takes no binding fields.`);
  if (action === "list") return { ok: true, bindings: (await readTunnelBindings(stateDir)).filter((item) => item.projectId === identity.projectId && item.repositoryIdentity === identity.repositoryIdentity) };
  if (action === "urls") return { ok: true, ...await planPublicUrls({ config: loaded.config, root: loaded.root, profile: args.profile, stateDir, ...(args.runtime ? { runtime: args.runtime } : {}) }) };
  if (action === "register") return { ok: true, binding: await registerTunnelBinding(stateDir, tunnelBindingInput(args, cwd, name!, identity)) };
  if (action === "unregister") { await unregisterTunnelBinding(stateDir, name!, identity.projectId, identity.repositoryIdentity); return { ok: true, binding: name, removed: true }; }
  const binding = await resolveTunnelBinding(stateDir, name!, identity.projectId, identity.repositoryIdentity);
  if (action === "status") return { ok: true, tunnel: await tunnelStatus({ stateDir, binding }) };
  if (action === "recover") {
    // Recovery may restart the connector for the published routes of owners that may still run.
    if (!args.allowPublic) throw new DevFnError("DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED", "tunnel recover restarts public exposure. Review it and rerun with --allow-public.");
    return { ok: true, tunnel: await recoverTunnel({ stateDir, binding, ownerMayRun: lifecycleOwnerMayRun(stateDir) }) };
  }
  throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown tunnel action ${action}. Expected list, register, unregister, urls, status or recover.`);
}

const START_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const TERMINAL_HANGUP_GRACE_MS = 5_000;

/**
 * For up and restart, from command dispatch until the command returns: the
 * first SIGINT, SIGTERM or SIGHUP, or the --timeout deadline, aborts the
 * start, which rolls back what it started and fails with DEVFN_START_INTERRUPTED
 * or DEVFN_START_TIMEOUT. A second signal ends DevFn at once (default
 * behavior). Other commands keep default signal handling.
 */
function startCancellation(args: ParsedArgs): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const handlers = new Map<NodeJS.Signals, () => void>();
  const release = () => { for (const [name, handler] of handlers) process.removeListener(name, handler); handlers.clear(); };
  for (const name of START_SIGNALS) {
    const handler = () => {
      // Any one signal releases all three, so the next one of any kind has its default behavior.
      release();
      controller.abort(new DevFnError("DEVFN_START_INTERRUPTED", `DevFn start was interrupted by ${name}.`, { signal: name }));
    };
    handlers.set(name, handler);
    process.on(name, handler);
  }
  const timer = args.timeoutSeconds === undefined ? undefined : setTimeout(() => {
    // The deadline counts as the first signal: a signal during the rollback that follows ends DevFn at once.
    release();
    controller.abort(new DevFnError("DEVFN_START_TIMEOUT", `DevFn start did not finish within ${args.timeoutSeconds} s.`, { timeoutSeconds: args.timeoutSeconds }));
  }, args.timeoutSeconds * 1000);
  return { signal: controller.signal, dispose: () => { release(); if (timer) clearTimeout(timer); } };
}

async function setupCommand(args: ParsedArgs, stateDir: string, env: NodeJS.ProcessEnv, options: CliOptions, output: ReturnType<typeof createOutput>): Promise<number> {
  if (args.positionals.length) throw new DevFnError("DEVFN_RUNTIME_INVALID", "setup takes no arguments.");
  if (args.dryRun) {
    const plan = await planPlainNames({ env, stateDir });
    if (args.json) output.json({ ok: true, dryRun: true, ...plan });
    else {
      const commands = plan.steps.flatMap((step) => step.commands ?? []);
      const text = [
        ...(plan.unavailable ? [`# Plain names are not available: ${plan.unavailable}.`] : plan.steps.length ? [] : ["# Plain names are set up; nothing is missing."]),
        ...plan.steps.map((step, index) => `# ${index + 1}. ${step.what}: ${step.why}.`),
        ...(plan.script ? ["# devfn setup runs this once with sudo:", plan.script.trimEnd()] : []),
        ...(commands.length ? ["# And this as you:", ...commands.map((argv) => `# ${argv.join(" ")}`)] : []),
      ].join("\n");
      (options.stdout ?? ((value: string) => { process.stdout.write(value); }))(`${text}\n`);
    }
    return 0;
  }
  const result = await setUpPlainNames({ interactive: true, env, stateDir, ...(options.signal ? { signal: options.signal } : {}) });
  if (args.json) output.json(result.ready ? { ok: true, ready: true } : { ok: false, ready: false, reason: result.reason });
  else if (result.ready) output.success("Plain names are set up: attached apps open on https://<name>.localhost.");
  else output.error(result.reason);
  return result.ready ? 0 : 1;
}

async function doctorAttachDiagnostics(stateDir: string, env: NodeJS.ProcessEnv) {
  const diagnostics: Array<{ code: string; severity: "error" | "warning" | "info"; message: string; details?: unknown }> = [];
  let reclaimed: Awaited<ReturnType<typeof reclaimDeadAttaches>> = [];
  try {
    reclaimed = await reclaimDeadAttaches(stateDir, { env, ignoreUnreadable: true });
  } catch (error) {
    diagnostics.push({
      code: "DEVFN_ATTACH_RECLAIM_FAILED",
      severity: "error",
      message: `Could not reclaim stale attach routes: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  let attached: AttachedName[] = [];
  try {
    attached = await listAttachedNames(stateDir, { reclaim: false, env });
  } catch (error) {
    diagnostics.push({
      code: "DEVFN_ATTACH_INSPECT_FAILED",
      severity: "error",
      message: `Could not inspect attached names: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  diagnostics.push(
    ...reclaimed.map((item) => ({
      code: "DEVFN_ATTACH_RECLAIMED",
      severity: "info" as const,
      message: `Reclaimed stale attach claim for ${item.hostname}${item.pid !== undefined ? ` (dead pid ${item.pid})` : ""}.`,
      details: item,
    })),
    ...attached.map((item) => ({
      code: "DEVFN_ATTACH_ACTIVE",
      severity: "info" as const,
      message: `Attached name ${item.hostname} -> ${item.url} held by pid ${item.pid}.`,
      details: { name: item.name, hostname: item.hostname, url: item.url, targetHost: item.targetHost, targetPort: item.targetPort, tls: item.tls, pid: item.pid },
    })),
  );
  return { reclaimed, attached, diagnostics };
}

async function executeCommand(args: ParsedArgs, cwd: string, stateDir: string, loaded: LoadedConfig, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<unknown> {
  if (args.command === "domains") return await domainsCommand(args, cwd, stateDir, loaded);
  if (args.command === "tunnel") return await tunnelCommand(args, cwd, stateDir, loaded);
  const orchestrator = new DevFnOrchestrator();
  const lifecycle = { config: loaded.config, root: loaded.root, stateDir, ...(args.runtime ? { runtime: args.runtime } : {}) };
  const start = async (replace: boolean) => {
    await reclaimDeadAttaches(stateDir, { env, ignoreUnreadable: true, ...(signal ? { signal } : {}) }).catch(() => undefined);
    return await orchestrator.up({ ...lifecycle, profile: args.profile, allowPublic: args.allowPublic,
      ...(replace ? { replace } : {}), ...(args.rerunTasks.length ? { rerunTasks: args.rerunTasks } : {}), ...(Object.keys(args.localNames).length ? { localNames: args.localNames } : {}), ...(signal ? { signal } : {}) });
  };
  const handlers: Record<string, () => Promise<unknown>> = {
    up: async () => { const receipt = await start(false); return { ok: receipt.state === "ready", ...receipt }; },
    down: async () => {
      await reclaimDeadAttaches(stateDir, { env, ignoreUnreadable: true }).catch(() => undefined);
      const receipt = await orchestrator.down(lifecycle);
      return { ok: receipt.state === "stopped", ...receipt };
    },
    restart: async () => { const receipt = await start(true); return { ok: receipt.state === "ready", ...receipt }; },
    status: async () => {
      const [status, attached] = await Promise.all([orchestrator.status(lifecycle), listAttachedNames(stateDir, { reclaim: false, env, ignoreUnreadable: true })]);
      return attached.length ? { ...status, attached: formatAttachedSummary(attached) } : status;
    },
    doctor: async () => {
      const attachInfo = await doctorAttachDiagnostics(stateDir, env);
      const report = await orchestrator.doctor({ ...lifecycle, profile: args.profile });
      const attachError = attachInfo.diagnostics.some((item) => item.severity === "error");
      return {
        ...report,
        ok: report.ok && !attachError,
        diagnostics: [...report.diagnostics, ...attachInfo.diagnostics],
        ...(attachInfo.attached.length ? { attached: formatAttachedSummary(attachInfo.attached) } : {}),
      };
    },
    logs: async () => ({ ok: true, runtime: args.runtime && args.runtime !== "default" ? args.runtime : null, logs: await orchestrator.logs({ config: loaded.config, root: loaded.root, name: args.positionals[0], tail: args.tail, ...(args.runtime ? { runtime: args.runtime } : {}) }) }),
    runtimes: async () => {
      if (args.positionals.length) throw new DevFnError("DEVFN_RUNTIME_INVALID", "runtimes takes no arguments.");
      return { ok: true, runtimes: await listRuntimeReceipts(loaded.config, loaded.root) };
    },
    ports: async () => await portsCommand(args, cwd, stateDir, loaded, env),
    url: async () => await urlCommand(args, orchestrator, loaded, stateDir, env),
  };
  const handler = Object.prototype.hasOwnProperty.call(handlers, args.command) ? handlers[args.command] : undefined;
  if (!handler) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unknown command ${args.command}.`);
  return await handler();
}

/** Commands that act on one runtime of the checkout. */
const RUNTIME_COMMANDS = new Set(["up", "down", "restart", "status", "logs", "doctor", "url"]);

/** Tunnel binding fields that name the environment variable holding a credential, never the credential. */
const CREDENTIAL_REFERENCES = new Set(["apiTokenEnv", "authtokenEnv", "apiKeyEnv"]);

/** Result maps keyed by route names or hostnames, which carry worktree labels, not field names (names holds each route's exact hostname). */
const URL_MAPS = new Set(["urls", "publicUrls", "names"]);

/** A receipt's resource plan (ResourcePlan): its keys name resources, services and variables. */
function isResourcePlan(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const plan = value as Record<string, unknown>;
  return typeof plan.profile === "string" && typeof plan.owner === "string" && typeof plan.ownerToken === "string"
    && !!plan.resources && typeof plan.resources === "object" && !Array.isArray(plan.resources);
}

/**
 * JSON output under the shared redaction, with three exceptions. The keys of
 * a `urls`, `publicUrls` or `names` map are data: only their values go through the
 * redaction, so a route named like a secret field still shows its URL. A
 * receipt's resource plan is shown as planned: it is credential-free by
 * construction (target URLs reject userinfo and encoded data, secrets are
 * variable names and presence, never values), and its provenance is what the
 * operator reads, while the shared key pattern would hide a resource named
 * auth-token, every secret reference and every cookie variable. In tunnel
 * output a credential reference holding a variable name is shown: it tells the
 * operator which variable a binding reads, and the shared key pattern would
 * hide it.
 */
function redactResult(value: unknown, credentialReferences: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => redactResult(item, credentialReferences));
  if (!value || typeof value !== "object") return value;
  // A receipt's per-variable environment digests serve status's own comparison and stay in the owner-only receipt.
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "startupEnvironment").map(([key, nested]) => [key,
    key === "resources" && isResourcePlan(nested) ? nested
      : credentialReferences && CREDENTIAL_REFERENCES.has(key) && typeof nested === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(nested) ? nested
        : (redactValue({ [key]: null }) as Record<string, unknown>)[key] !== null ? "[REDACTED]"
          : URL_MAPS.has(key) && nested && typeof nested === "object" && !Array.isArray(nested)
            ? Object.fromEntries(Object.entries(nested).map(([name, url]) => [name, redactResult(url, credentialReferences)]))
            : redactResult(nested, credentialReferences)]));
}

/** Text for scripts: bare lines on stdout, with no level prefix or color. */
function plainLines(lines: readonly string[], options: CliOptions): void {
  if (lines.length === 0) return;
  const text = `${lines.join("\n")}\n`;
  if (options.stdout) options.stdout(text); else process.stdout.write(text);
}

/** The shared Caddy's state, its supervisor, restarts in the last hour and its most recent exit, with the log to read. */
export function proxyLines(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const proxy = value as { caddy?: string; pid?: number; supervisor?: string; reason?: string; recentRestarts?: number; exits?: Array<{ at?: string; detail?: string; restartedPid?: number; error?: string }>; logPath?: string };
  const caddy = proxy.caddy === "running" ? `running (pid ${proxy.pid})` : proxy.caddy === "none" ? "not started" : String(proxy.caddy);
  const supervisor = proxy.supervisor === "not-running" ? "not supervised" : `supervisor ${String(proxy.supervisor)}`;
  const restarts = proxy.recentRestarts ? `, ${proxy.recentRestarts} restart${proxy.recentRestarts === 1 ? "" : "s"} in the last hour` : "";
  const lines = [`proxy caddy: ${caddy}, ${supervisor}${restarts}${proxy.reason ? `; ${proxy.reason}` : ""}`];
  const last = proxy.exits?.at(-1);
  if (last) lines.push(`proxy last exit: ${String(last.at)}: ${String(last.detail)}${last.restartedPid !== undefined ? ` Restarted as pid ${last.restartedPid}.` : ""}${last.error ? ` Restart failed: ${last.error}` : ""}`);
  if (proxy.caddy !== "running" || last) lines.push(`proxy log: ${String(proxy.logPath)}`);
  return lines;
}

/** One readable line per item of a status result: runtime header, processes, services, tasks, routes, then URLs. */
function statusLines(result: Record<string, unknown>): string[] {
  const runtime = typeof result.runtime === "string" ? result.runtime : "default";
  const named = (items: unknown, label: string, field: string) => (Array.isArray(items) ? items as Array<Record<string, unknown>> : []).map((item) => `${label} ${String(item.name)}: ${String(item[field])}`);
  const processes = (Array.isArray(result.processes) ? result.processes : []) as Array<{ name: string; state: string; orphan?: {
    processGroup: number; members: Array<{ pid: number; program?: string }>; truncated: boolean; listingError?: string;
  } }>;
  const routes = (Array.isArray(result.routes) ? result.routes : []) as Array<{ name: string; hostname: string; health: string; message: string }>;
  const urls = Object.entries((result.urls ?? {}) as Record<string, string>);
  const names = Object.entries((result.names ?? {}) as Record<string, string>);
  const publicUrls = Object.entries((result.publicUrls ?? {}) as Record<string, string>);
  const attached = (Array.isArray(result.attached) ? result.attached : []) as AttachedSummaryItem[];
  const environmentChanged = (Array.isArray(result.environmentChanged) ? result.environmentChanged : []) as Array<{ name: string; variables: string[] }>;
  const oneLine = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return [
    `runtime ${runtime}: ${String(result.state)}${typeof result.profile === "string" ? ` (profile ${result.profile})` : ""}`,
    ...processes.flatMap(({ name, state, orphan }) => [
      `process ${name}: ${state}${orphan ? ` (process group ${orphan.processGroup})` : ""}`,
      ...(orphan?.members.map(({ pid, program }) => `  PID ${pid}${program ? `: ${program}` : ""}`) ?? []),
      ...(orphan?.listingError ? [`  Member listing unavailable (${orphan.listingError}).`] : []),
      ...(orphan?.truncated ? ["  More group members omitted."] : []),
      ...(orphan ? ["  Verify the listed PIDs still belong to this runtime before stopping them, then repeat this invocation with down in place of status and all options preserved."] : []),
    ]),
    ...environmentChanged.map((item) => `process ${item.name}: environment differs from start (${item.variables.join(", ")}); restarting this runtime applies this shell's values`),
    ...named(result.services, "service", "state"),
    ...named(result.tasks, "task", "status"),
    ...routes.map((route) => `route ${route.name} (${route.hostname}): ${route.health === "not-configured" ? route.message : `${route.health}, ${route.message}`}`),
    ...names.map(([route, hostname]) => `name ${route}: ${hostname}`),
    ...attached.map((item) => `attached ${item.name} (${item.hostname}): ${item.url} (pid ${item.pid})`),
    ...proxyLines(result.proxy),
    ...urls.map(([name, url]) => `url ${name}: ${url}`),
    ...publicUrls.map(([name, url]) => `public url ${name}: ${url}${result.publicUrlsChanged === true ? " (changed since start)" : ""}`),
  ].map(oneLine);
}

function renderResult(args: ParsedArgs, result: unknown, output: ReturnType<typeof createOutput>, options: CliOptions): void {
  const safe = redactResult(result, args.command === "tunnel");
  if (args.json) { output.json(safe); return; }
  if (args.command === "logs" && result && typeof result === "object") {
    for (const [name, log] of Object.entries((result as { logs: Record<string, string> }).logs)) output.info(`${name}\n${log}`);
    return;
  }
  if (args.command === "url") {
    const value = safe as { url?: string | null; urls?: Record<string, string> };
    plainLines(value.url ? [value.url] : Object.values(value.urls ?? {}), options);
    return;
  }
  if (args.command === "status") { plainLines(statusLines(safe as Record<string, unknown>), options); return; }
  if (args.command === "doctor") {
    for (const diagnostic of (result as { diagnostics: Array<{ severity: string; code: string; message: string }> }).diagnostics) output[diagnostic.severity === "error" ? "error" : diagnostic.severity === "warning" ? "warn" : "info"](`${diagnostic.code}: ${diagnostic.message}`);
    return;
  }
  const lifecycle = safe as { state?: string; alreadyRunning?: boolean; alreadyStopped?: boolean; runtime?: string; otherRuntimes?: string[];
    cleanup?: { errors?: string[]; publicOutstanding?: string[] } };
  if (lifecycle.alreadyRunning) output.success("The selected DevFn runtime is already running.", safe);
  else if (lifecycle.alreadyStopped) {
    output.success(`DevFn runtime ${lifecycle.runtime} is already stopped.`, safe);
    if (lifecycle.otherRuntimes?.length) output.info(`Other runtimes with live receipts: ${lifecycle.otherRuntimes.join(", ")}. Use --runtime to select one.`);
  } else if (lifecycle.state === "degraded" && ["up", "restart", "down"].includes(args.command)) {
    output.warn(`${args.command} left the selected runtime degraded.`);
    for (const error of lifecycle.cleanup?.errors ?? []) output.error(error);
    if (lifecycle.cleanup?.publicOutstanding?.length) output.warn(`Public routes awaiting withdrawal: ${lifecycle.cleanup.publicOutstanding.join(", ")}.`);
  }
  else output.success(`${args.command} completed.`, safe);
}

function resultExitCode(command: string, result: { ok?: boolean; state?: string }): number {
  if (command === "status" && ["planning", "starting", "stopping"].includes(result.state ?? "")) return 3;
  if (["status", "up", "restart", "down"].includes(command) && (result.state === "degraded" || result.state === "failed")) return 2;
  if (["status", "up", "restart", "down", "doctor", "logs"].includes(command) && !result.ok) return 1;
  return 0;
}

/** This package's manifest, found next to dist/ (or src/) whichever the module runs from. */
function packageManifest(): { name: string; version: string } {
  return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name: string; version: string };
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const separatorIndex = argv.indexOf("--");
  const devfnArgv = separatorIndex >= 0 ? argv.slice(0, separatorIndex) : argv;
  let args: ParsedArgs;
  try { args = parse(argv); } catch (error) {
    const jsonMode = devfnArgv.includes("--json");
    const output = createOutput({ mode: jsonMode ? "json" : "text", stdout: options.stdout, stderr: options.stderr, color: false });
    const failure = errorPayload(error); jsonMode ? output.json({ ok: false, error: failure }) : output.error(`${failure.code}: ${failure.message}`); return 1;
  }
  const output = createOutput({ mode: args.json ? "json" : "text", stdout: options.stdout, stderr: options.stderr, color: false });
  const env = options.env ?? process.env;
  const stateDir = path.resolve(args.stateDir ?? defaultStateDir(env));
  try {
    // Before any command dispatches, so none silently ignores it.
    if (args.timeoutSeconds !== undefined && args.command !== "up" && args.command !== "restart") throw new DevFnError("DEVFN_RUNTIME_INVALID", "--timeout applies only to up and restart.");
    if (args.rerunTasks.length && args.command !== "up" && args.command !== "restart") throw new DevFnError("DEVFN_RUNTIME_INVALID", "--rerun-task applies only to up and restart.");
    if (Object.keys(args.localNames).length && args.command !== "up" && args.command !== "restart") throw new DevFnError("DEVFN_RUNTIME_INVALID", "--name applies only to up and restart.");
    if (args.port !== undefined && args.command !== "attach") throw new DevFnError("DEVFN_RUNTIME_INVALID", "--port applies only to attach.");
    if (args.commandArgs.length && args.command !== "attach") throw new DevFnError("DEVFN_RUNTIME_INVALID", "-- <command> applies only to attach.");
    if (args.runtime !== undefined) {
      // Machine-wide commands act on every runtime alike; selecting one there would be ignored.
      if (!RUNTIME_COMMANDS.has(args.command) && !(args.command === "tunnel" && args.positionals[0] === "urls")) {
        throw new DevFnError("DEVFN_RUNTIME_INVALID", "--runtime applies only to up, down, restart, status, logs, doctor, url and tunnel urls.");
      }
      selectRuntime(args.runtime);
    }
    if (args.command === "version") { const { version } = packageManifest(); if (args.json) output.json({ ok: true, version }); else { const line = `${version}\n`; options.stdout ? options.stdout(line) : process.stdout.write(line); } return 0; }
    if (args.command === "help") { if (args.json) output.json({ ok: true, help: HELP }); else options.stdout ? options.stdout(HELP) : process.stdout.write(HELP); return 0; }
    if (args.command === "init") {
      const result = await initCommand(args, cwd); if (args.json) output.json(result); else { if (!result.written) output.info(String(result.preview)); output.success(result.written ? `Created ${result.manifest}` : String(result.confirmationRequired)); } return 0;
    }
    if (args.command === "attach") {
      return await attachCommand(args, cwd, stateDir, options, output);
    }
    if (args.command === "setup") return await setupCommand(args, stateDir, env, options, output);
    if (args.command === "forward-443") {
      if (args.positionals.length > 1) throw new DevFnError("DEVFN_RUNTIME_INVALID", "forward-443 takes one action: install, check, undo or print.");
      const { result, exitCode } = await forwardCommand({ action: args.positionals[0], ipv6: args.ipv6, checkHost: args.checkHost, dryRun: args.dryRun, json: args.json, stateDir, env });
      if (args.json) output.json(result);
      else if (typeof result.script === "string" || typeof result.rules === "string") (options.stdout ?? ((text: string) => { process.stdout.write(text); }))(`${String(result.script ?? result.rules).trimEnd()}\n`);
      else if (args.positionals[0] === "check") {
        const check = result as unknown as import("./forward-443.js").ForwardCheckResult;
        for (const probe of check.probes) output.info(`${probe.address}:443 -> https://${check.host}: ${probe.ok ? `HTTP ${probe.status}${probe.trusted === false ? " (certificate not trusted by Node; curl uses the system keychain)" : ""}` : `failed (${probe.error})`}`);
        output.info(check.listeners.length ? `Listeners on 443: ${check.listeners.map((listener) => `${listener.command} ${listener.address}`).join(", ")}` : "Listeners on 443: none (the redirect is a packet-filter rule, not a listener).");
        for (const problem of check.problems) output.error(problem);
        if (check.ok) output.success(`Forward works; try: ${check.curl}`);
      } else if ((result as { ok?: boolean }).ok) output.success(`forward-443 ${args.positionals[0]} completed.`);
      else output.error(`forward-443 ${args.positionals[0]} failed.`);
      return exitCode;
    }
    const load = () => trustedConfig(args, cwd, stateDir);
    const cancellation = args.command === "up" || args.command === "restart" ? startCancellation(args) : undefined;
    try {
      let result: unknown;
      if (args.command === "oauth-relay") {
        result = await oauthRelayCommand(args, stateDir, load);
      } else {
        let loaded: LoadedConfig | undefined;
        try {
          loaded = await load();
        } catch (error) {
          const noManifest = error instanceof DevFnConfigError && error.code === "DEVFN_CONFIG_NOT_FOUND" && args.configPath === undefined;
          if (!noManifest) throw error;
          if (args.command === "ports" && args.positionals[0] === "gc") {
            result = await portsGc(stateDir, env);
          } else if (args.command === "status") {
            const attached = await listAttachedNames(stateDir, { reclaim: false, env, ignoreUnreadable: true });
            if (!attached.length) throw error;
            result = { ok: true, state: "attached", runtime: "default", processes: [], services: [], urls: Object.fromEntries(attached.map((item) => [item.name, item.url])), attached: formatAttachedSummary(attached) };
          } else if (args.command === "url") {
            const attached = await listAttachedNames(stateDir, { reclaim: false, env, ignoreUnreadable: true });
            if (!attached.length) throw error;
            result = await urlCommand(args, new DevFnOrchestrator(), undefined, stateDir, env);
          } else if (args.command === "doctor") {
            const attachInfo = await doctorAttachDiagnostics(stateDir, env);
            if (!attachInfo.reclaimed.length && !attachInfo.attached.length && !attachInfo.diagnostics.length) throw error;
            const ok = !attachInfo.diagnostics.some((item) => item.severity === "error");
            result = { ok, diagnostics: attachInfo.diagnostics, ...(attachInfo.attached.length ? { attached: formatAttachedSummary(attachInfo.attached) } : {}) };
          } else {
            throw error;
          }
        }
        if (loaded) result = await executeCommand(args, cwd, stateDir, loaded, env, cancellation?.signal);
      }
      renderResult(args, result, output, options);
      return resultExitCode(args.command, result as { ok?: boolean; state?: string });
    } finally { cancellation?.dispose(); }
  } catch (error) {
    const failure = errorPayload(error);
    if (args.json) output.json({ ok: false, error: failure }); else output.error(`${failure.code}: ${failure.message}`);
    return 1;
  }
}

/** True when this module is the process entry point, including when npm starts it through a bin symlink. */
async function isEntryPoint(): Promise<boolean> {
  const entry = process.argv[1];
  // Node's eval modes (-e, -p) put the first user argument in argv[1]; it is data, not a script.
  if (!entry || process.execArgv.some((flag) => /^(-e|-p|-pe|--eval|--print)(=|$)/.test(flag))) return false;
  const self = fileURLToPath(import.meta.url);
  if (path.resolve(entry) === self) return true;
  try {
    return (await realpath(entry)) === (await realpath(self));
  } catch {
    return false;
  }
}

if (await isEntryPoint()) process.exitCode = await runCli(process.argv.slice(2));
