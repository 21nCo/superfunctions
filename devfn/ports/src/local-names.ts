import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { isProcessId } from "./proxy-state.js";

export type LocalNameAttachTlsMode = "internal" | "none";

export interface StoredLocalNameClaim {
  hostname: string;
  instanceId: string;
  invocationId: string;
  holder: string;
  holderRuntime?: string;
  kind?: "attach";
  pid?: number;
  birthSignature?: string;
  recordedAt?: string;
  targetHost?: "127.0.0.1" | "::1";
  targetPort?: number;
  tls?: LocalNameAttachTlsMode;
  url?: string;
  urls?: string[];
  cleanupPending?: true;
}

export function localNamesFile(stateDir: string): string {
  return path.join(stateDir, "local-names.json");
}

export function isAttachLocalNameClaim(claim: StoredLocalNameClaim): claim is StoredLocalNameClaim & {
  kind: "attach";
  pid: number;
  birthSignature: string;
  recordedAt: string;
} {
  return claim.kind === "attach";
}

export function parseLocalNameClaims(raw: unknown): StoredLocalNameClaim[] {
  if (!raw || typeof raw !== "object" || (raw as { version?: unknown }).version !== 1 || !Array.isArray((raw as { claims?: unknown }).claims)) {
    throw new Error("Invalid local name claims.");
  }
  return (raw as { claims: unknown[] }).claims.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid local name claim.");
    const claim = entry as Record<string, unknown>;
    if ([claim.hostname, claim.instanceId, claim.invocationId, claim.holder].some((field) => typeof field !== "string" || !field)) {
      throw new Error("Invalid local name claim.");
    }
    if (claim.holderRuntime !== undefined && (typeof claim.holderRuntime !== "string" || !claim.holderRuntime)) {
      throw new Error("Invalid local name claim.");
    }
    if (claim.cleanupPending !== undefined && claim.cleanupPending !== true) {
      throw new Error("Invalid local name claim cleanupPending flag.");
    }
    if (claim.kind !== undefined && claim.kind !== "attach") {
      throw new Error("Invalid local name claim kind.");
    }
    if (claim.kind === "attach") {
      if (!isProcessId(claim.pid) || typeof claim.birthSignature !== "string" || !claim.birthSignature || typeof claim.recordedAt !== "string" || !claim.recordedAt) {
        throw new Error("Invalid attach local name claim.");
      }
      if (claim.targetHost !== undefined && claim.targetHost !== "127.0.0.1" && claim.targetHost !== "::1") {
        throw new Error("Invalid attach target host.");
      }
      if (claim.targetPort !== undefined && (!Number.isInteger(claim.targetPort) || (claim.targetPort as number) < 1 || (claim.targetPort as number) > 65535)) {
        throw new Error("Invalid attach target port.");
      }
      if (claim.tls !== undefined && claim.tls !== "internal" && claim.tls !== "none") {
        throw new Error("Invalid attach tls mode.");
      }
    }
    return claim as unknown as StoredLocalNameClaim;
  });
}

export async function readLocalNameClaims(
  stateDir: string,
  options: { ignoreUnreadable?: boolean } = {},
): Promise<{ claims: StoredLocalNameClaim[]; unreadable: boolean }> {
  const file = localNamesFile(stateDir);
  try {
    return { claims: parseLocalNameClaims(JSON.parse(await readFile(file, "utf8"))), unreadable: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { claims: [], unreadable: false };
    if (options.ignoreUnreadable) return { claims: [], unreadable: true };
    throw error;
  }
}

export async function writeLocalNameClaims(stateDir: string, claims: readonly StoredLocalNameClaim[]): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const file = localNamesFile(stateDir);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, claims }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file).catch(async (error: unknown) => {
    await rm(temporary, { force: true });
    throw error;
  });
}
