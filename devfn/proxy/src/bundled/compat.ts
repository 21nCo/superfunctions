import { readFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import { parseProxyOwner, proxyOwnerStatus, type ProxyOwner } from "@devfn/ports";

/**
 * The proxy protocol: the locks, route journal, owner record and local name claims that every DevFn version sharing a
 * state directory uses. Raise it only for a change an earlier version would misread. Owner records written before it
 * was recorded are version 1.
 */
export const PROXY_PROTOCOL = 1;

/** One DevFn build as the shared proxy sees it. */
export interface ProxyBuild {
  /** Package version, recorded for messages only: the protocol alone decides compatibility. */
  version?: string;
  protocol: number;
  /** Every protocol this build can share a proxy with; defaults to its own. */
  supports?: readonly number[];
}

function packageVersion(): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name?: unknown; version?: unknown };
    return manifest.name === "@devfn/proxy" && typeof manifest.version === "string" ? manifest.version : undefined;
  } catch { return undefined; } // An app that bundles this module into its own file has no manifest here.
}

export function currentProxyBuild(): ProxyBuild {
  const version = packageVersion();
  return { ...(version ? { version } : {}), protocol: PROXY_PROTOCOL };
}

export interface ProtocolMismatch { protocol: number; pid: number; version?: string }

/** Whether the state directory still records routes; a file that cannot be read as this build knows it counts as routes. */
async function recordsRoutes(stateDir: string): Promise<boolean> {
  for (const file of ["proxy-routes.json", "proxy-routes.pending.json"]) {
    try {
      const state = JSON.parse(await readFile(path.join(stateDir, file), "utf8")) as { version?: unknown; routes?: unknown };
      if (state?.version !== 1 || !Array.isArray(state.routes) || state.routes.length) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return await lstat(path.join(stateDir, "proxy-routes.pending.uncertain")).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
}

/**
 * The proxy another DevFn version left in this state directory when this build cannot share it: its Caddy may still
 * run, or its routes are still recorded for a restart. Read under the routing lock before anything there is changed.
 */
export async function unsupportedProxy(stateDir: string, build: ProxyBuild = currentProxyBuild()): Promise<ProtocolMismatch | undefined> {
  let owner: ProxyOwner;
  try { owner = parseProxyOwner(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")); }
  catch { return undefined; } // No owner, or one the callers report themselves.
  const protocol = owner.protocol ?? 1;
  if ((build.supports ?? [build.protocol]).includes(protocol)) return undefined;
  const status = await proxyOwnerStatus(owner);
  if (status !== "active" && status !== "unverified" && !await recordsRoutes(stateDir)) return undefined;
  return { protocol, pid: owner.pid, ...(owner.version ? { version: owner.version } : {}) };
}

export function describeProtocolMismatch({ protocol, version }: ProtocolMismatch, build: ProxyBuild = currentProxyBuild()): string {
  return `Another DevFn version${version ? ` (${version})` : ""} runs the shared proxy with protocol ${protocol}, which this one${build.version ? ` (${build.version})` : ""} does not support. Its proxy and routes were left as they are; update the older of the two.`;
}
