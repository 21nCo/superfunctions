import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { DevFnError, type RoutingIdentity } from "./types.js";

const execFileAsync = promisify(execFile);

async function git(root: string, args: string[]): Promise<string | undefined> {
  try { return (await execFileAsync("git", ["-C", root, ...args], { timeout: 5000 })).stdout.trim() || undefined; } catch { return undefined; }
}

/** Remove leading and trailing hyphens without a backtracking pattern. */
function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") start += 1;
  while (end > start && value[end - 1] === "-") end -= 1;
  return value.slice(start, end);
}

/** The runtime a command selects when it names none: the identity of every DevFn v0.1 lifecycle. */
export const DEFAULT_RUNTIME = "default";

const RUNTIME_NAME = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;

/**
 * The validated runtime name a command selects; omitted selects the default
 * runtime. A name is one to 24 lowercase letters, digits and inner hyphens,
 * so it fits a DNS label next to the worktree name.
 */
export function selectRuntime(requested?: string): string {
  const name = requested ?? DEFAULT_RUNTIME;
  if (!RUNTIME_NAME.test(name)) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `Runtime name ${JSON.stringify(name.slice(0, 64))} must be 1 to 24 lowercase letters, digits or inner hyphens.`);
  }
  return name;
}

/** Whether an identity or receipt belongs to a named runtime; one without a recorded name is the default runtime. */
export const isNamedRuntime = (runtime: string | undefined): boolean => (runtime ?? DEFAULT_RUNTIME) !== DEFAULT_RUNTIME;

/**
 * The identity of one runtime of a checkout. The default runtime keeps the
 * instance ID, worktree label and canonical domain alias of DevFn v0.1, so
 * its receipts, locks, leases and routes stay its own. A named runtime is
 * another opaque owner of the same checkout: its instance ID and worktree
 * label also digest its name, so every lock, receipt, lease, route, Compose
 * project and namespace keyed by them is separate, and it never takes the
 * canonical alias.
 */
export async function resolveInstanceIdentity(projectId: string, root: string, requestedRuntime?: string): Promise<RoutingIdentity> {
  const runtime = selectRuntime(requestedRuntime);
  const named = isNamedRuntime(runtime);
  const manifestPath = await realpath(root);
  // A Git common directory is available in both bare repositories and worktrees.
  // Outside a repository the remaining Git queries have no result.
  const commonDirectory = await git(root, ["rev-parse", "--git-common-dir"]);
  const topLevel = commonDirectory ? await git(root, ["rev-parse", "--show-toplevel"]) : undefined;
  const worktreePath = topLevel ? await realpath(topLevel) : manifestPath;
  const repositoryIdentity = commonDirectory ? await realpath(path.resolve(root, commonDirectory)) : manifestPath;
  // Instance IDs predate readable domain aliases and remain tied to the
  // manifest root. Routing names instead describe the Git worktree itself.
  const instanceId = createHash("sha256").update(`${repositoryIdentity}\0${manifestPath}\0${projectId}${named ? `\0runtime\0${runtime}` : ""}`).digest("hex").slice(0, 12);
  // NUL-delimited records (Git 2.36+) keep a path that contains a newline
  // intact. Older Git lists lines; a path cut at a newline then fails the
  // comparison below, so it only withholds the alias.
  // Outside a Git worktree there is no inventory to read.
  let firstField: string | undefined;
  if (topLevel) {
    const worktrees = await git(root, ["worktree", "list", "--porcelain", "-z"]);
    firstField = worktrees === undefined
      ? (await git(root, ["worktree", "list", "--porcelain"]))?.split("\n", 1)[0]
      : worktrees.split("\0", 1)[0];
  }
  const primaryPath = firstField?.startsWith("worktree ") ? firstField.slice("worktree ".length) : undefined;
  // A failed or incomplete Git inventory cannot authorize the canonical alias.
  const isPrimaryWorktree = primaryPath !== undefined && await realpath(primaryPath).then((resolved) => resolved === worktreePath).catch(() => false);
  const worktreeName = trimHyphens(path.basename(worktreePath).toLowerCase().replace(/[^a-z0-9-]+/g, "-")) || "worktree";
  const readable = named ? trimHyphens(`${runtime}-${worktreeName}`.slice(0, 42)) : worktreeName.slice(0, 42);
  // Keep enough of the path digest to make same-named worktrees practically
  // collision resistant, including paths that share the old six-hex prefix.
  const suffix = createHash("sha256").update(named ? `${worktreePath}\0runtime\0${runtime}` : worktreePath).digest("hex").slice(0, 20);
  const readableWorktreeLabel = `${readable}-${suffix}`;
  const revision = commonDirectory ? await git(root, ["rev-parse", "HEAD"]) : undefined;
  const branch = commonDirectory ? await git(root, ["branch", "--show-current"]) : undefined;
  return {
    projectId,
    repositoryRoot: root,
    repositoryIdentity,
    worktreePath,
    instanceId,
    ...(named ? { runtime } : {}),
    isPrimaryWorktree,
    readableWorktreeLabel,
    ...(revision ? { revision } : {}),
    ...(branch ? { branch } : {}),
  };
}

/**
 * Route hostnames of a registered-domain route. An exact route is the
 * registered FQDN itself for the default runtime of any worktree, primary or
 * linked; one lifecycle at a time holds it, so the start checks its holder.
 * A named runtime falls back to generated aliases.
 */
export function registeredRouteHostnames(spec: { domain: string; host?: string; exact?: boolean }, name: string, identity: RoutingIdentity): string[] {
  if (spec.exact && !isNamedRuntime(identity.runtime)) return [spec.domain];
  return domainAliases(spec.host ?? name, spec.domain, identity);
}

export function domainAliases(label: string, domain: string, identity: RoutingIdentity): string[] {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) throw new Error("Registered route needs a DNS-safe host label.");
  const available = 63 - label.length - 1;
  if (available < 22) throw new Error("Registered route has no room for a readable worktree label.");
  const readable = trimHyphens(identity.readableWorktreeLabel.slice(0, -21).slice(0, available - 21)) + identity.readableWorktreeLabel.slice(-21);
  const aliases = [`${label}-${readable}.${domain}`];
  // The canonical alias belongs to the default runtime of the primary worktree only.
  if (identity.isPrimaryWorktree && !isNamedRuntime(identity.runtime)) aliases.push(`${label}.${domain}`);
  if (aliases.some((hostname) => hostname.length > 253)) throw new Error("Registered route exceeds the DNS hostname length limit.");
  return aliases;
}
