import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { Agent, request as httpRequest, validateHeaderValue, type IncomingMessage } from "node:http";
import type { LookupFunction } from "node:net";
import { resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { debuglog, promisify } from "node:util";
import {
  createSecurityScanner,
  findingMeetsSeverity,
  formatFindingsJson,
  formatFindingsSarif,
  formatFindingsTable,
  type ScanFormat,
  type SecFnSeverity,
  type SecurityFinding,
} from "@secfn/core";
import { createSecFnRuntime } from "@secfn/runtime";

const execFileAsync = promisify(execFile);

interface ParsedArgs {
  command?: string;
  subcommand?: string;
  values: Record<string, string | boolean>;
  rest: string[];
}

export async function runSecFnCli(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv);
  if (!parsed.command || parsed.values.help) {
    printHelp();
    return;
  }

  if (parsed.command === "scan") {
    await runScan(parsed);
    return;
  }

  if (parsed.command === "env" && parsed.subcommand === "pull") {
    await runEnvPull(parsed);
    return;
  }

  if (parsed.command === "env" && parsed.subcommand === "run") {
    await runEnvRun(parsed);
    return;
  }

  throw new Error(`Unknown command: ${[parsed.command, parsed.subcommand].filter(Boolean).join(" ")}`);
}

export async function runScan(parsed: ParsedArgs): Promise<SecurityFinding[]> {
  const scanner = createSecurityScanner();
  const findings = parsed.values["git-history"]
    ? await scanner.scanGitHistory({
      commits: numberValue(parsed.values.commits, 100),
      branch: stringValue(parsed.values.branch, "HEAD"),
    })
    : parsed.values.staged
      ? await scanStagedFiles(scanner)
    : await scanner.scanDirectory(resolve(stringValue(parsed.values.path, ".")));

  const baseline = await loadBaseline(parsed.values.baseline);
  const filtered = baseline.size > 0
    ? findings.filter((finding) => !baseline.has(finding.fingerprint))
    : findings;

  const format = stringValue(parsed.values.format, "table") as ScanFormat;
  const output = format === "json"
    ? formatFindingsJson(filtered)
    : format === "sarif"
      ? formatFindingsSarif(filtered)
      : formatFindingsTable(filtered);

  if (parsed.values.output) {
    await writeFile(String(parsed.values.output), output);
  } else {
    console.log(output);
  }

  const failOn = parsed.values["fail-on"] as SecFnSeverity | undefined;
  if (failOn && filtered.some((finding) => findingMeetsSeverity(finding, failOn))) {
    process.exitCode = 1;
  }

  return filtered;
}

const MAX_STAGED_BLOB_BYTES = 1024 * 1024;

async function scanStagedFiles(scanner: ReturnType<typeof createSecurityScanner>): Promise<SecurityFinding[]> {
  // Scan the blobs recorded in the index, which are what the commit will
  // contain, never the working-tree files: with partial staging the two differ
  // and a secret that is staged but since edited out locally must still be
  // found. Git runs from the caller's directory (a relative GIT_DIR resolves
  // there).
  const { stdout: rootOut } = await execFileAsync("git", ["rev-parse", "--show-toplevel"]);
  const root = rootOut.trim();
  const base = await stagedDiffBase();
  // The plumbing `diff-index` ignores porcelain config such as diff.relative,
  // so it lists every staged path relative to the repository root. `--raw -z`
  // gives ":<old mode> <new mode> <old oid> <new oid> <status>\0<path>\0" per
  // entry: the output scales with the staged set and each path comes with its
  // own index blob.
  const { stdout: raw } = await execFileAsync(
    "git",
    ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=ACMRT", base, "--"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  // Replacement refs are ignored when reading blobs, so the content scanned is
  // the object the index records.
  const readEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  const fields = raw.split("\0");
  const findings: SecurityFinding[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const header = fields[i];
    const path = fields[i + 1];
    if (!header.startsWith(":") || !path) continue;
    const [, mode, , object] = header.slice(1).split(" ");
    // Gitlinks (submodules) have no blob to read.
    if (mode === "160000" || !object) continue;
    // A failed read is an error, not a skip: an unread blob would let the
    // commit pass a scan that never saw it.
    const { stdout: size } = await execFileAsync("git", ["cat-file", "-s", object], { env: readEnv });
    if (Number(size.trim()) > MAX_STAGED_BLOB_BYTES) continue;
    const blob = await execFileAsync("git", ["cat-file", "blob", object], {
      env: readEnv,
      encoding: "buffer",
      maxBuffer: MAX_STAGED_BLOB_BYTES + 1,
    });
    findings.push(...scanner.scanContent(blob.stdout.toString("utf8"), { path: resolve(root, path) }));
  }
  return findings;
}

/** HEAD, or the empty tree before the first commit. */
async function stagedDiffBase(): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return stdout.trim();
  } catch {
    const child = execFile("git", ["hash-object", "-t", "tree", "--stdin"]);
    const done = new Promise<string>((resolvePromise, reject) => {
      let out = "";
      child.stdout?.on("data", (chunk) => { out += String(chunk); });
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolvePromise(out.trim()) : reject(new Error("git hash-object failed")));
    });
    child.stdin?.end();
    return done;
  }
}

async function runEnvPull(parsed: ParsedArgs): Promise<void> {
  const runtime = runtimeFromArgs(parsed);
  const setName = required(parsed.values.set, "--set");
  const dotenv = await runtime.toDotEnv(setName);
  if (parsed.values.output) {
    // Pulled secrets must not be readable by other local users.
    await writeFile(String(parsed.values.output), dotenv, { mode: 0o600 });
  } else {
    console.log(dotenv);
  }
}

async function runEnvRun(parsed: ParsedArgs): Promise<void> {
  const runtime = runtimeFromArgs(parsed);
  const setName = required(parsed.values.set, "--set");
  const env = await runtime.toEnv(setName);
  const [command, ...args] = parsed.rest;
  if (!command) throw new Error("secfn env run requires a command after --");
  // Checked here so that the message names only the secret.
  for (const [name, value] of Object.entries(env)) {
    if (`${name}${value}`.includes("\0")) {
      throw new Error(`The secret ${JSON.stringify(name)} contains a NUL character and cannot be passed to a command`);
    }
  }

  // The CLI's own key can read every set it is allowed to, so the child does not
  // inherit it. A secret of that name in the resolved set is still passed.
  // Windows variable names ignore case.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    (process.platform === "win32" ? name.toUpperCase() : name) !== "SECFN_API_KEY"));

  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      env: { ...inherited, ...env },
    });
    child.on("exit", (code) => {
      process.exitCode = code ?? 1;
      resolvePromise();
    });
    child.on("error", reject);
  });
}

function runtimeFromArgs(parsed: ParsedArgs) {
  assertNoNodeDebug();
  // Prefer env vars for the endpoint/API key so credentials need not appear in
  // the process argument list (visible via `ps`/shell history).
  const endpoint = optionalString(parsed.values.endpoint) ?? process.env.SECFN_ENDPOINT;
  const apiKey = optionalString(parsed.values["api-key"]) ?? process.env.SECFN_API_KEY;
  const environment = optionalString(parsed.values.environment) ?? process.env.SECFN_ENVIRONMENT;
  if (!endpoint) throw new Error("--endpoint or SECFN_ENDPOINT is required");
  if (!apiKey) throw new Error("--api-key or SECFN_API_KEY is required");
  const { protocol } = assertPrivateEndpoint(endpoint);
  assertSendableApiKey(apiKey);
  return createSecFnRuntime({
    endpoint,
    apiKey,
    environment,
    // A followed redirect could leave the checked endpoint for plain HTTP.
    fetch: protocol === "http:" ? fetchFromLoopback : (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
}

/**
 * The `env` commands run only without Node's debug output, so any NODE_DEBUG value stops them, also an empty one.
 * Node reads the variable when it starts, so its debug categories are checked as well.
 */
function assertNoNodeDebug(): void {
  const categories = ["child_process", "fetch", "http", "https", "net", "stream", "tls", "undici"];
  if (process.env.NODE_DEBUG !== undefined || categories.some((category) => debuglog(category).enabled)) {
    throw new Error("secfn env does not run while NODE_DEBUG is set, even to an empty value. Clear NODE_DEBUG: remove it from the environment and start again");
  }
}

/** The API key and secrets cross the network in the clear over plain HTTP. */
function assertPrivateEndpoint(endpoint: string): URL {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  // URL parsing normalises IPv4 forms, so a 127.x.x.x hostname is an address.
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
  if (!url || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.test(url.hostname)))) {
    throw new Error("The endpoint must use https:// (http:// is allowed only for localhost, 127.0.0.0/8 and [::1])");
  }
  if (url.username || url.password) {
    throw new Error("The endpoint must not contain a user name or a password. SecFn uses only the API key");
  }
  // node:http treats port 0 as unset, not as a port.
  if (url.protocol === "http:" && url.port === "0") {
    throw new Error("The endpoint must not use port 0: give the port the SecFn server listens on");
  }
  return url;
}

/** Checks the API key once, before any request, so that both transports report an invalid one in the same way. */
function assertSendableApiKey(apiKey: string): void {
  try {
    // `Headers` trims the value as `fetch` does, but accepts control characters that node:http refuses.
    new Headers({ authorization: `Bearer ${apiKey}` }).forEach((value, name) => validateHeaderValue(name, value));
  } catch {
    throw new Error("The API key contains a character that cannot be sent, such as a line break. Check --api-key or SECFN_API_KEY");
  }
}

/**
 * Answers for `localhost`, the only name accepted over plain HTTP, without the system resolver.
 * The order is fixed: 127.0.0.1 is tried only when nothing answers on ::1.
 */
const loopbackLookup: LookupFunction = (_hostname, options, callback) => {
  const addresses = [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }];
  if (options.all) callback(null, addresses);
  else callback(null, addresses[0].address, addresses[0].family);
};

/** How long a server on this machine may take for its whole response. `fetch` waits as long for the headers. */
const LOOPBACK_DEADLINE_MS = 5 * 60 * 1000;

/**
 * Sends a plain HTTP request straight to this machine, without the global
 * `fetch`, a proxy set in the environment or the system resolver.
 * A redirect is refused as soon as its headers arrive, as `fetch` does with `redirect: "error"`.
 */
const fetchFromLoopback: typeof fetch = async (input, init) => {
  const deadline = AbortSignal.timeout(LOOPBACK_DEADLINE_MS);
  const request = httpRequest(String(input), {
    method: init?.method,
    signal: deadline,
    // An agent of our own, because the global one can be set up to use a proxy.
    agent: new Agent({ autoSelectFamily: true, lookup: loopbackLookup }),
  });
  // Set on the request, not passed in the options above.
  new Headers(init?.headers).forEach((value, name) => { request.setHeader(name, value); });
  // Unlike `fetch`, node:http does not decode a compressed response.
  request.setHeader("accept-encoding", "identity");
  try {
    const response = await new Promise<IncomingMessage>((resolveResponse, reject) => {
      const noResponse = () => reject(new Error("The SecFn server closed or upgraded the connection without sending a response"));
      request.on("response", resolveResponse);
      request.on("error", (error: NodeJS.ErrnoException) => error.code === "ECONNRESET" ? noResponse() : reject(error));
      // Node ends an unexpected upgrade without an error event.
      request.on("close", noResponse);
      request.end(init?.body);
    });
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      response.destroy();
      throw new Error(`The SecFn server answered with a redirect (${status}), which is not followed`);
    }
    const body = await buffer(response);
    return new Response(body.length > 0 ? body : null, { status });
  } catch (error) {
    if (deadline.aborted) throw new Error("The SecFn server did not finish its response within 5 minutes");
    throw error;
  }
};

function parseArgs(argv: string[]): ParsedArgs {
  const values: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const restIndex = argv.indexOf("--");
  const beforeRest = restIndex >= 0 ? argv.slice(0, restIndex) : argv;
  const rest = restIndex >= 0 ? argv.slice(restIndex + 1) : [];

  for (let i = 0; i < beforeRest.length; i++) {
    const arg = beforeRest[i];
    if (arg.startsWith("--")) {
      const [rawKey, inline] = arg.slice(2).split("=", 2);
      if (inline !== undefined) {
        values[rawKey] = inline;
      } else if (beforeRest[i + 1] && !beforeRest[i + 1].startsWith("--")) {
        values[rawKey] = beforeRest[++i];
      } else {
        values[rawKey] = true;
      }
    } else {
      positionals.push(arg);
    }
  }

  return {
    command: positionals[0],
    subcommand: positionals[1],
    values,
    rest,
  };
}

async function loadBaseline(value: string | boolean | undefined): Promise<Set<string>> {
  if (!value || typeof value !== "string") return new Set();
  const { readFile } = await import("node:fs/promises");
  const data = JSON.parse(await readFile(value, "utf8")) as
    | { findings?: Array<{ fingerprint?: string }> }
    | Array<{ fingerprint?: string }>;
  const findings = Array.isArray(data) ? data : data.findings ?? [];
  return new Set(findings.map((finding) => finding.fingerprint).filter(Boolean) as string[]);
}

function stringValue(value: string | boolean | undefined, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function numberValue(value: string | boolean | undefined, fallback: number): number {
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalString(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function required(value: string | boolean | undefined, name: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new Error(`${name} is required`);
}

function printHelp(): void {
  console.log(`SecFn CLI

Usage:
  secfn scan [--path .] [--staged] [--git-history --commits 100] [--format table|json|sarif] [--fail-on high]
  secfn env pull --endpoint <url> --api-key <key> --set <name> [--output .env]
  secfn env run --endpoint <url> --api-key <key> --set <name> -- <command>

Environment variables (used when the matching flag is omitted):
  SECFN_ENDPOINT, SECFN_API_KEY, SECFN_ENVIRONMENT
`);
}
