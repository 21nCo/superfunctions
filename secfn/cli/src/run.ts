import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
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
  // found. Replacement refs are ignored so the blob read is the one the index
  // records. Git runs from the caller's directory (a relative GIT_DIR resolves
  // there) and prints paths relative to the repository root.
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  const { stdout: rootOut } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { env });
  const root = rootOut.trim();
  // `--raw -z` gives ":<old mode> <new mode> <old oid> <new oid> <status>\0<path>\0"
  // per staged entry, so the output scales with the staged set and each path
  // comes with its own index blob (no lookup by decoded name).
  const { stdout: raw } = await execFileAsync(
    "git",
    ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=ACMRT"],
    { env, maxBuffer: 64 * 1024 * 1024 },
  );
  const fields = raw.split("\0");
  const findings: SecurityFinding[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const header = fields[i];
    const path = fields[i + 1];
    if (!header.startsWith(":") || !path) continue;
    const [, mode, , object] = header.slice(1).split(" ");
    // Gitlinks (submodules) have no blob to read.
    if (mode === "160000" || !object) continue;
    let content: string;
    try {
      const { stdout: size } = await execFileAsync("git", ["cat-file", "-s", object], { env });
      if (Number(size.trim()) > MAX_STAGED_BLOB_BYTES) continue;
      const blob = await execFileAsync("git", ["cat-file", "blob", object], {
        env,
        encoding: "buffer",
        maxBuffer: MAX_STAGED_BLOB_BYTES + 1,
      });
      content = blob.stdout.toString("utf8");
    } catch {
      // Unreadable staged entries are ignored, as unreadable files are in path scans.
      continue;
    }
    findings.push(...scanner.scanContent(content, { path: resolve(root, path) }));
  }
  return findings;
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

  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    child.on("exit", (code) => {
      process.exitCode = code ?? 1;
      resolvePromise();
    });
    child.on("error", reject);
  });
}

function runtimeFromArgs(parsed: ParsedArgs) {
  // Prefer env vars for the endpoint/API key so credentials need not appear in
  // the process argument list (visible via `ps`/shell history).
  const endpoint = optionalString(parsed.values.endpoint) ?? process.env.SECFN_ENDPOINT;
  const apiKey = optionalString(parsed.values["api-key"]) ?? process.env.SECFN_API_KEY;
  const environment = optionalString(parsed.values.environment) ?? process.env.SECFN_ENVIRONMENT;
  if (!endpoint) throw new Error("--endpoint or SECFN_ENDPOINT is required");
  if (!apiKey) throw new Error("--api-key or SECFN_API_KEY is required");
  return createSecFnRuntime({ endpoint, apiKey, environment });
}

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
