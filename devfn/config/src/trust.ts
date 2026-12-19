import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { processBirthSignature, processIdentityStatus } from "./process-identity.js";
import { isCurrentWorktree, resolveRepositoryManifest, type WorktreeBinding } from "./trust-repository.js";

interface LocationTrustKey { root: string; configPath: string }
interface RepositoryTrustKey { repositoryIdentity: string; repositoryInstance: string; configPath: string }
type TrustKey = LocationTrustKey | RepositoryTrustKey;
interface FallbackBinding { worktree: WorktreeBinding; readPath: string }
type TrustRecord = ((LocationTrustKey & { fallbackBinding?: FallbackBinding }) | RepositoryTrustKey) & { digest: string; trustedAt: string };
const MAX_REPOSITORY_DIGESTS = 20;

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, "devfn") : path.join(os.homedir(), ".local", "state", "devfn");
}

export async function configDigest(configPath: string): Promise<string> {
  return createHash("sha256").update(await readFile(configPath)).digest("hex");
}

async function readTrust(filePath: string): Promise<TrustRecord[]> {
  try {
    const value = JSON.parse(await readFile(filePath, "utf8")) as { version: number; records: TrustRecord[] };
    if (!Array.isArray(value.records)) return [];
    if (value.version === 1) return value.records.filter((record) => record && "root" in record && !("repositoryIdentity" in record));
    return value.version === 2 ? value.records : [];
  } catch { return []; }
}

function matchesKey(record: TrustRecord, key: TrustKey): boolean {
  if (!record || record.configPath !== key.configPath) return false;
  if ("repositoryIdentity" in key) {
    return "repositoryIdentity" in record && record.repositoryIdentity === key.repositoryIdentity && record.repositoryInstance === key.repositoryInstance;
  }
  return "root" in record && record.root === key.root;
}

function fallbackBinding(record: TrustRecord): FallbackBinding | undefined {
  return "fallbackBinding" in record ? record.fallbackBinding : undefined;
}

async function manifestTrust(root: string, configPath: string, worktreeStart: string) {
  const location: LocationTrustKey = { root, configPath };
  const readPath = await realpath(configPath);
  const repository = await resolveRepositoryManifest(configPath, worktreeStart);
  if (repository && repository.canonicalPath !== readPath) throw changedManifest(configPath);
  const shared: RepositoryTrustKey | undefined = repository && {
    repositoryIdentity: repository.binding.common.path,
    repositoryInstance: repository.binding.common.signature,
    configPath: repository.relativePath,
  };
  return { location, shared, binding: repository?.binding, readPath };
}

type ManifestTrust = Awaited<ReturnType<typeof manifestTrust>>;

function changedManifest(configPath: string): Error {
  return new Error(`The manifest or its Git worktree changed while checking trust: ${configPath}. Review the manifest and rerun with --trust.`);
}

async function assertCurrentManifest(manifest: ManifestTrust): Promise<void> {
  if (await realpath(manifest.location.configPath).catch(() => undefined) !== manifest.readPath ||
    (manifest.binding && !await isCurrentWorktree(manifest.binding))) throw changedManifest(manifest.location.configPath);
}

async function hasTrust(records: TrustRecord[], digest: string, manifest: ManifestTrust): Promise<boolean> {
  await assertCurrentManifest(manifest);
  const { location, shared } = manifest;
  const local = records.filter((record) => matchesKey(record, location));
  const unbound = local.find((record) => !fallbackBinding(record));
  if (unbound?.digest === digest) return true;
  if (shared) {
    return records.some((record) => record?.digest === digest && matchesKey(record, shared));
  }
  const latest = local.at(-1);
  const fallback = latest && fallbackBinding(latest);
  if (unbound || latest?.digest !== digest || fallback?.readPath !== manifest.readPath || !fallback.worktree) return false;
  if (!await isCurrentWorktree(fallback.worktree)) return false;
  await assertCurrentManifest(manifest);
  return true;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface TrustLockTicket { token: string; pid?: number; birthSignature?: string; createdAt: string; number?: number }

async function readTicket(filePath: string): Promise<TrustLockTicket | undefined> {
  try { return JSON.parse(await readFile(filePath, "utf8")) as TrustLockTicket; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * A ticket recording its holder's PID is stale once that holder is verified
 * dead (exited, or its PID reused) and the ticket is older than a floor
 * against clock skew, within a waiter's deadline. A live or unverifiable
 * holder keeps its ticket however old it is. A ticket without a valid PID,
 * or one that cannot be read, has no holder to verify and is stale only after
 * the window earlier releases also use.
 */
export const TRUST_LOCK_TIMING = { deadlineMs: 10_000, deadHolderStaleMs: 5_000, holderlessStaleMs: 300_000 } as const;

async function staleTicket(filePath: string, ticket: TrustLockTicket | undefined): Promise<boolean> {
  const createdAt = ticket?.createdAt ? Date.parse(ticket.createdAt) : await stat(filePath).then((value) => value.mtimeMs).catch(() => Date.now());
  const pid = ticket?.pid;
  const hasPid = typeof pid === "number" && Number.isInteger(pid) && pid >= 1 && pid <= 2_147_483_647;
  const staleMs = hasPid ? TRUST_LOCK_TIMING.deadHolderStaleMs : TRUST_LOCK_TIMING.holderlessStaleMs;
  if (!Number.isFinite(createdAt) || Date.now() - createdAt <= staleMs) return false;
  if (!hasPid) return true;
  const signature = ticket?.birthSignature;
  if (signature !== undefined && typeof signature !== "string") return false;
  const owner = await processIdentityStatus(pid, signature, ticket?.createdAt);
  return owner === "exited" || owner === "identity-mismatch";
}

async function ticketPaths(lockPath: string): Promise<string[]> {
  return (await readdir(lockPath)).filter((name) => name.endsWith(".choosing") || name.endsWith(".ticket")).map((name) => path.join(lockPath, name));
}

async function cleanStaleTickets(lockPath: string, ownPaths: Set<string>): Promise<void> {
  for (const filePath of await ticketPaths(lockPath)) {
    if (ownPaths.has(filePath)) continue;
    let ticket: TrustLockTicket | undefined;
    try { ticket = await readTicket(filePath); }
    catch (error) {
      if (await staleTicket(filePath, undefined)) { await rm(filePath, { force: true }); continue; }
      throw error;
    }
    if (ticket && await staleTicket(filePath, ticket)) await rm(filePath, { force: true });
  }
}

async function writeTicket(filePath: string, ticket: TrustLockTicket): Promise<void> {
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(ticket), { mode: 0o600, flag: "wx" });
    await rename(temp, filePath);
  } finally { await rm(temp, { force: true }).catch(() => undefined); }
}

async function withTrustLock<T>(stateDir: string, action: () => Promise<T>): Promise<T> {
  const lockPath = path.join(stateDir, "trust.lock");
  await mkdir(lockPath, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const choosingPath = path.join(lockPath, `${token}.choosing`);
  const ticketPath = path.join(lockPath, `${token}.ticket`);
  const ownPaths = new Set([choosingPath, ticketPath]);
  const deadline = Date.now() + TRUST_LOCK_TIMING.deadlineMs;
  const baseTicket: TrustLockTicket = { token, pid: process.pid, ...(await processBirthSignature(process.pid).then((birthSignature) => birthSignature ? { birthSignature } : {})), createdAt: new Date().toISOString() };
  await writeTicket(choosingPath, baseTicket);
  try {
    await cleanStaleTickets(lockPath, ownPaths);
    const tickets = await Promise.all((await ticketPaths(lockPath)).filter((filePath) => filePath.endsWith(".ticket")).map(readTicket));
    const number = Math.max(0, ...tickets.map((ticket) => Number.isInteger(ticket?.number) ? ticket!.number! : 0)) + 1;
    await writeTicket(ticketPath, { ...baseTicket, number });
    await rm(choosingPath, { force: true });
    while (true) {
      await cleanStaleTickets(lockPath, ownPaths);
      const others = (await ticketPaths(lockPath)).filter((filePath) => !ownPaths.has(filePath));
      let blocked = others.some((filePath) => filePath.endsWith(".choosing"));
      if (!blocked) {
        for (const filePath of others.filter((candidate) => candidate.endsWith(".ticket"))) {
          const ticket = await readTicket(filePath);
          if (!ticket || !Number.isInteger(ticket.number) || ticket.number! < number || (ticket.number === number && ticket.token < token)) { blocked = true; break; }
        }
      }
      if (!blocked) break;
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring trust-state lock ${lockPath}.`);
      await delay(20 + Math.floor(Math.random() * 20));
    }
    return await action();
  } finally {
    await rm(choosingPath, { force: true }).catch(() => undefined);
    await rm(ticketPath, { force: true }).catch(() => undefined);
  }
}

export async function readTrustedManifest(root: string, configPath: string, stateDir = defaultStateDir(), worktreeStart = root): Promise<{ bytes: Buffer; digest: string }> {
  const manifest = await manifestTrust(root, configPath, worktreeStart);
  const bytes = await readFile(manifest.readPath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const records = await readTrust(path.join(stateDir, "trust.json"));
  if (!await hasTrust(records, digest, manifest)) {
    throw new Error(`DevFn manifest is not trusted: ${configPath}`);
  }
  return { bytes, digest };
}

export async function isProjectTrusted(root: string, configPath: string, stateDir = defaultStateDir()): Promise<boolean> {
  const manifest = await manifestTrust(root, configPath, root);
  const digest = await configDigest(manifest.readPath);
  const records = await readTrust(path.join(stateDir, "trust.json"));
  return hasTrust(records, digest, manifest);
}

export async function trustProject(root: string, configPath: string, stateDir = defaultStateDir(), worktreeStart = root): Promise<void> {
  const manifest = await manifestTrust(root, configPath, worktreeStart);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await withTrustLock(stateDir, async () => {
    const filePath = path.join(stateDir, "trust.json");
    const records = await readTrust(filePath);
    const digest = await configDigest(manifest.readPath);
    const approval = { digest, trustedAt: new Date().toISOString() };
    const { location, shared, binding } = manifest;
    const next = records.filter((record) => {
      if (matchesKey(record, location)) return shared && !fallbackBinding(record) && record.digest === digest;
      return !shared || !matchesKey(record, shared);
    });
    if (shared && binding) {
      const recent = records.filter((record) => matchesKey(record, shared) && record.digest !== digest).slice(1 - MAX_REPOSITORY_DIGESTS);
      next.push(...recent, { ...shared, ...approval }, { ...location, ...approval, fallbackBinding: { worktree: binding, readPath: manifest.readPath } });
    } else {
      next.push({ ...location, ...approval });
    }
    const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify({ version: 2, records: next }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await assertCurrentManifest(manifest);
      await rename(temp, filePath);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  });
}
