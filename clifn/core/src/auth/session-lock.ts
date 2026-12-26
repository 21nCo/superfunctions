import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { finalDirectoryPath, preparePrivateDirectorySync } from "../private-directory.js";
import { CliAuthError } from "./oauth.js";

const lockWaitMs = 60_000;
const ownerFile = /^owner-[a-f0-9-]{36}$/u;

export function storeError(): CliAuthError {
  return new CliAuthError("credential_store_error", "Could not read or write the CLI OAuth credentials.");
}

function directorySymlinkError(): CliAuthError {
  return new CliAuthError("credential_directory_symlink", "The CLI credential directory is a symbolic link, so it was not used.");
}

/**
 * Rejects a credential file whose directory is already a link, without creating anything, so a login fails before it
 * involves the issuer or the user. `withSessionLock` still makes the full check.
 */
export function rejectLinkedCredentialDirectory(path: string): void {
  let linked = false;
  try {
    linked = lstatSync(finalDirectoryPath(dirname(path))).isSymbolicLink();
  } catch {
    // A missing or unreadable directory is reported by the calls that use it.
  }
  if (linked) throw directorySymlinkError();
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export async function retryWhileLocked<T>(path: string, attempt: () => T | undefined): Promise<T> {
  const deadline = performance.now() + lockWaitMs;
  while (true) {
    try {
      const result = attempt();
      if (result !== undefined) return result;
    } catch {
      throw storeError();
    }
    if (performance.now() >= deadline) {
      throw new CliAuthError("credential_store_busy", `Another process holds the CLI credential lock: ${path}`);
    }
    await delay(50);
  }
}

function removeEmptyLock(path: string): void {
  try {
    rmdirSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTEMPTY") && !hasCode(error, "EEXIST")) throw error;
  }
}

function removeOwner(path: string, name: string): void {
  try {
    unlinkSync(join(path, name));
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  removeEmptyLock(path);
}

function isDeadOwner(path: string, host: string): boolean {
  let owner: { host?: unknown; pid?: unknown } | null;
  try {
    owner = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || hasCode(error, "ENOENT")) return false;
    throw error;
  }
  if (owner?.host !== host || typeof owner.pid !== "number" ||
      !Number.isInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fff_ffff) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, "ESRCH");
  }
}

function reclaim(path: string, host: string): void {
  try {
    const entries = readdirSync(path, { withFileTypes: true });
    if (entries.length === 0) {
      removeEmptyLock(path);
      return;
    }
    const [entry] = entries;
    if (entries.length === 1 && entry.isFile() && ownerFile.test(entry.name) &&
        isDeadOwner(join(path, entry.name), host)) removeOwner(path, entry.name);
  } catch (error) {
    if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTDIR")) throw error;
  }
}

export async function withSessionLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  let staging: string | undefined;
  const name = `owner-${randomUUID()}`;
  try {
    const host = hostname();
    preparePrivateDirectorySync(dirname(path), { label: "session lock directory", symlinkError: directorySymlinkError });
    const candidate = staging = mkdtempSync(`${path}-`);
    writeFileSync(join(candidate, name), JSON.stringify({ host, pid: process.pid }), { mode: 0o600 });
    await retryWhileLocked(path, () => {
      try {
        // Publish a populated directory atomically. A contender can remove
        // only the marker it inspected, and rmdir cannot remove a new owner.
        renameSync(candidate, path);
        staging = undefined;
        return true;
      } catch (error) {
        const occupied = hasCode(error, "EEXIST") || hasCode(error, "ENOTEMPTY") ||
          (process.platform === "win32" && (hasCode(error, "EPERM") || hasCode(error, "EACCES")));
        if (!occupied) throw error;
        reclaim(path, host);
      }
    });
  } catch (error) {
    if (staging) {
      try { removeOwner(staging, name); } catch { /* The staging directory holds no credentials. */ }
    }
    if (error instanceof CliAuthError) throw error;
    throw storeError();
  }
  try {
    return await operation();
  } finally {
    try { removeOwner(path, name); } catch { /* Preserve the transaction outcome. The next process can recover the lock after this owner exits. */ }
  }
}
