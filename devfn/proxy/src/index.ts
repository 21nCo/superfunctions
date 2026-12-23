import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync } from "node:fs";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import path from "node:path";
import net from "node:net";
import { lookup } from "node:dns/promises";
import { promisify } from "node:util";

import { bindProbe, clientHttpsPort, connectionRefused, defaultProxySettings, effectiveProxySettings, forwardTargetPortFor, installedForwardTarget, isPortAvailable, parsePersistedProxyRoutes, parseProxyOwner, proxyOwnerStatus, proxySettingsConflict, requestedProxySettings, sameProxySettings, scanListenerState, withFileLock, withRoutingLock, ADMIN_PORT_ENV, HTTP_PORT_ENV, HTTPS_PORT_ENV, type ListenerInfo, type ProxyOwner, type ProxySettings } from "@devfn/ports";
import { matchesProcessIdentity, processBirthSignature, processGroupStatus } from "@devfn/processes";
import { domainContains, DomainError, ipv6LoopbackAvailable, readRegisteredDomains, verifyCertificate, verifyLocalDns } from "./domains.js";
import { currentProxyBuild, describeProtocolMismatch, unsupportedProxy, type ProxyBuild } from "./bundled/compat.js";
import { findCaddy } from "./bundled/provision.js";
import { ensureProxySupervisor, openCaddyLog, supervisionEnabled, type ProxyRestartOutcome, type SupervisorController } from "./supervision.js";
export { CADDY_LOG_FILE, CADDY_LOG_MAX_BYTES, PROXY_SUPERVISOR_ENV, PROXY_SUPERVISOR_FILE, RESTART_LIMIT, caddyLogPath, describeSupervisorLauncher, ensureProxySupervisor, proxySupervisionStatus, readSupervisorRecord, runProxySupervisor, supervisionEnabled, type ProxyExitEvent, type SupervisorLauncher, type ProxySupervisionStatus, type ProxySupervisorRecord, type ProxyRestartOutcome, type SupervisorController, type SupervisorOptions } from "./supervision.js";
export { DomainError, domainContains, normalizeDomain, readRegisteredDomains, registerDomain, unregisterDomain, verifyCertificate, verifyLocalDns, type RegisteredDomain } from "./domains.js";

const execFileAsync = promisify(execFile);
const PROXY_LOCK_TIMEOUT_MS = 30_000;
export { inspectRouteCertificate, inspectRouteDns, probeRoute, proxyHttpsListenerState, waitForRouteHealth, type ProxyListenerState, type RouteCertificateDiagnostic, type RouteDnsDiagnostic, type RouteProbeInput, type RouteProbeResult, type RouteProbeState } from "./route-health.js";
export { ProxySettingsError, type ProxySettings } from "@devfn/ports";

/** The admin and listener ports this invocation's environment requests (DEVFN_PROXY_ADMIN_PORT, _HTTP_PORT, _HTTPS_PORT), else the platform defaults. */
export function proxySettings(): ProxySettings { return requestedProxySettings(); }

export function proxyListenerPorts(): { httpPort: number; httpsPort: number } {
  const { httpPort, httpsPort } = requestedProxySettings();
  return { httpPort, httpsPort };
}

/** The ports in force for a state directory: those of its running DevFn Caddy when one is recorded, else the requested ones. */
export async function resolveProxySettings(stateDir: string): Promise<ProxySettings> { return (await effectiveProxySettings(stateDir)).settings; }

/** The remedy sentence for a port conflict: the setting that moves the port, or a hint to free the fixed public origin port. */
function portSetting(settings: ProxySettings, port: number): string {
  if (port === settings.httpPort) return `Set ${HTTP_PORT_ENV} to choose another port.`;
  if (port === settings.httpsPort) return `Set ${HTTPS_PORT_ENV} to choose another port.`;
  return `Port ${port} is fixed; free it.`;
}

/** The forward target listener this configuration binds: none off macOS, and none when a recorded setting already uses the port (so an older Caddy can still be torn down). */
function forwardPortFor(settings: Pick<ProxySettings, "httpPort" | "httpsPort"> & { adminPort?: number }): number[] {
  const port = forwardTargetPortFor();
  return port === undefined || [settings.httpPort, settings.httpsPort, settings.adminPort].includes(port) ? [] : [port];
}

/** The holder of a port as far as listener inspection can read it, for messages. */
export function describeHolder(listeners: readonly ListenerInfo[], port: number): string {
  const holder = listeners.find((listener) => listener.protocol === "tcp" && listener.port === port);
  return holder ? ` held by ${holder.pid !== undefined ? `pid ${holder.pid}` : "an unidentified process"}${holder.process ? ` (${holder.process})` : ""}` : "";
}

/**
 * The loopback HTTPS listener that serves only public tunnel origin routes.
 * A tunnel connector reaches DevFn through this port alone, so private
 * routes, which never render on it, are unreachable through a tunnel.
 */
export const PUBLIC_ORIGIN_PORT = 8444;
/** Marks the public origin's own responses: "fallback" on an allowlisted host's unrouted paths, "deny" for any other name. */
export const PUBLIC_ORIGIN_HEADER = "Devfn-Public-Origin";

/** Deterministic, locale-independent ordering of identifiers and hostnames. */
const compareText = (a: string, b: string): number => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

/** The Caddy DevFn runs (see findCaddy). */
async function caddyCommand(env: NodeJS.ProcessEnv): Promise<string> {
  const caddy = await findCaddy(env);
  if (!caddy) throw Object.assign(new Error("caddy was not found in an absolute PATH directory."), { code: "ENOENT" });
  return caddy;
}

/** A plain-HTTP Caddy site address; an empty host matches every host. */
const plainHttpSite = (host: string): string => `http://${host}`;

export interface ProxyRoute {
  id: string; instanceId: string; hostname: string; targetHost: string; targetPort: number;
  tls: "off" | "internal" | "certificate"; updatedAt: string;
  path?: string; match?: "exact" | "prefix"; stripPrefix?: boolean;
  registeredDomain?: string; projectId?: string; repositoryIdentity?: string;
  certificateFile?: string; keyFile?: string;
  /** Private, immutable copy of the certificate used by an activated route. */
  certificateDigest?: string;
  /** A route to a process group leader DevFn started outside a lifecycle; the next transition that changes routes drops it once that whole group is verified gone. */
  serviceProcess?: { pid: number; birthSignature: string };
  /** A public tunnel origin route: served only on PUBLIC_ORIGIN_PORT with internal TLS. */
  exposure?: "public";
  /** The tunnel binding's public domain; the hostname is one of its subdomains. */
  publicDomain?: string;
  /** Manifest root of the lifecycle serving an exact local name, named when another start asks for that name. */
  holder?: string;
  /** Named runtime of that lifecycle; absent for the default runtime. */
  holderRuntime?: string;
}
interface ProxyState { version: 1; routes: ProxyRoute[] }

/**
 * An instance's route state together with the private certificate material
 * its committed routes are served with, so a later rollback restores exactly
 * what was activated rather than whatever its source files hold by then.
 */
export interface ProxyRouteSnapshot {
  committed: ProxyRoute[];
  pending?: ProxyRoute[];
  certificates: Record<string, { certificate: Buffer; key: Buffer }>;
}

function certificateDigestOf(certificate: Buffer, key: Buffer): string {
  return createHash("sha256").update(certificate).update("\0").update(key).digest("hex");
}
export { proxyOwnerStatus } from "@devfn/ports";

export class ProxyError extends Error {
  public constructor(public readonly code: "DEVFN_PROXY_UNAVAILABLE" | "DEVFN_PROXY_CONFIG_INVALID" | "DEVFN_PROXY_RELOAD_FAILED" | "DEVFN_PROXY_OWNERSHIP_CONFLICT" | "DEVFN_PROXY_PROTOCOL_UNSUPPORTED", message: string, public readonly details?: Record<string, unknown>) {
    super(message); this.name = "ProxyError";
  }
}

const isPublic = (route: Pick<ProxyRoute, "exposure">): boolean => route.exposure === "public";

export interface ProxyPreflightDiagnostic { code: string; severity: "error" | "info"; message: string; details?: Record<string, unknown> }

/**
 * Read-only check of the admin and listener ports DevFn's Caddy needs, for
 * `doctor`: a foreign holder is an error naming the port, pid and command when
 * listener inspection can read them and the setting that chooses another port;
 * a holder that is DevFn's own recorded Caddy is information. It starts,
 * reconfigures and stops nothing.
 */
export async function proxyPreflight(stateDir: string, options: { tls?: boolean; forwardTarget?: boolean; listeners?: readonly ListenerInfo[] } = {}): Promise<ProxyPreflightDiagnostic[]> {
  let effective: Awaited<ReturnType<typeof effectiveProxySettings>>;
  try { effective = await effectiveProxySettings(stateDir); }
  catch (error) { return [{ code: "DEVFN_PROXY_SETTINGS_INVALID", severity: "error", message: error instanceof Error ? error.message : String(error) }]; }
  const diagnostics: ProxyPreflightDiagnostic[] = [];
  const { settings, owner, running } = effective;
  if (running && effective.requested === undefined) {
    try { requestedProxySettings(); } catch (error) { diagnostics.push({ code: "DEVFN_PROXY_SETTINGS_INVALID", severity: "error", message: error instanceof Error ? error.message : String(error) }); }
  }
  if (running && effective.requested && !sameProxySettings(settings, effective.requested)) {
    const conflict = proxySettingsConflict(settings, effective.requested, owner?.pid);
    diagnostics.push({ code: conflict.code, severity: "error", message: conflict.message, ...(conflict.details ? { details: conflict.details } : {}) });
  }
  const listeners = options.listeners ?? (await scanListenerState(false)).listeners;
  const checks: Array<{ port: number; kind: "admin" | "listener"; setting: string }> = [
    { port: settings.adminPort, kind: "admin", setting: ADMIN_PORT_ENV },
    { port: settings.httpPort, kind: "listener", setting: HTTP_PORT_ENV },
    ...(options.tls === false ? [] : [{ port: settings.httpsPort, kind: "listener" as const, setting: HTTPS_PORT_ENV }]),
    ...(options.tls === false || options.forwardTarget !== true ? [] : forwardPortFor(settings).map((port) => ({ port, kind: "listener" as const, setting: "" }))),
  ];
  for (const { port, kind, setting } of checks) {
    const holders = listeners.filter((listener) => listener.protocol === "tcp" && listener.port === port);
    const foreign = holders.filter((listener) => !running || listener.pid !== owner?.pid);
    // A holder that inspection cannot see still refuses the bind. Only a refused bind of a port no recorded DevFn Caddy holds counts.
    const unseenHolder = !running && !holders.length && await bindProbe(port, "tcp", "127.0.0.1") === "occupied";
    if (foreign.length || unseenHolder) {
      const first = foreign[0];
      diagnostics.push({ code: kind === "admin" ? "DEVFN_PROXY_ADMIN_PORT_CONFLICT" : "DEVFN_PROXY_LISTENER_PORT_CONFLICT", severity: "error",
        message: `The ${kind === "admin" ? "Caddy admin" : "proxy listener"} port ${port} is held by another process${describeHolder(listeners, port)}. DevFn never takes over a Caddy it did not start; ${setting ? `set ${setting} to choose another port` : `port ${port} is fixed (the port 443 forward target), so free it`}.`,
        details: { port, setting, ...(first?.pid !== undefined ? { pid: first.pid } : {}), ...(first?.process ? { command: first.process } : {}) } });
    } else if (holders.length) {
      diagnostics.push({ code: "DEVFN_PROXY_PORT_OWNED", severity: "info", message: `The ${kind === "admin" ? "Caddy admin" : "proxy listener"} port ${port} is held by DevFn's own Caddy (pid ${owner?.pid}).`, details: { port, pid: owner?.pid } });
    }
  }
  return diagnostics;
}

export function renderCaddyfile(routes: readonly ProxyRoute[], ipv6Loopback = false, ports: Pick<ProxySettings, "httpPort" | "httpsPort"> & { adminPort?: number } = defaultProxySettings(), publicPort = PUBLIC_ORIGIN_PORT, forwardPort?: number): string {
  const adminPort = ports.adminPort ?? defaultProxySettings().adminPort;
  if (publicPort === ports.httpPort || publicPort === ports.httpsPort || publicPort === adminPort) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "The public origin port must differ from the local proxy listener and admin ports.");
  if (forwardPort !== undefined && [ports.httpPort, ports.httpsPort, adminPort, publicPort].includes(forwardPort)) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "The forward target port must differ from the local proxy listener, admin and public origin ports.");
  const publicRoutes = routes.filter(isPublic);
  // strict_sni_host keyed by the first bound address applies to every bind of
  // that server; a bare :port key silently matches nothing under default_bind.
  const lines = ["{", `  admin 127.0.0.1:${adminPort}`, `  http_port ${ports.httpPort}`, `  https_port ${ports.httpsPort}`, `  default_bind 127.0.0.1${ipv6Loopback ? " [::1]" : ""}`, "  skip_install_trust", "  auto_https disable_redirects",
    ...(publicRoutes.length ? [`  servers 127.0.0.1:${publicPort} {`, "    strict_sni_host on", "  }"] : []), "}", ""];
  const hosts = new Map<string, ProxyRoute[]>();
  const publicHosts = new Map<string, ProxyRoute[]>();
  const hostExposure = new Map<string, boolean>();
  const routeKeys = new Set<string>();
  const hostOwners = new Map<string, ProxyRoute>();
  for (const route of routes) {
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(route.hostname) || route.hostname.length > 253 ||
      (!isPublic(route) && route.publicDomain === undefined && !route.hostname.toLowerCase().endsWith(".localhost") && (!route.registeredDomain || !domainContains(route.registeredDomain, route.hostname)))) {
      throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Proxy hostname ${route.hostname} must be a concrete .localhost or registered domain name.`);
    }
    if ((isPublic(route) || route.publicDomain !== undefined) && (!isPublic(route) || !route.publicDomain || route.publicDomain.endsWith(".localhost") ||
      !route.hostname.toLowerCase().endsWith(`.${route.publicDomain.toLowerCase()}`) || route.tls !== "internal" || route.registeredDomain || route.serviceProcess)) {
      throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Public route ${route.id} must use internal TLS for a subdomain of its tunnel domain.`);
    }
    if (route.targetHost !== "127.0.0.1" && route.targetHost !== "::1") throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Proxy target ${route.targetHost} must be a literal loopback address.`);
    if (!Number.isInteger(route.targetPort) || route.targetPort < 1 || route.targetPort > 65535) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Proxy target port ${route.targetPort} must be an integer between 1 and 65535.`);
    const routePath = route.path ?? "/";
    const match = route.match ?? "prefix";
    if (!/^\/[A-Za-z0-9._~!$&'()+,;=:@/-]*$/.test(routePath) || routePath.includes("//") || routePath.split("/").some((part) => part === "." || part === "..") ||
      !["exact", "prefix"].includes(match) || (route.stripPrefix && (match !== "prefix" || routePath === "/"))) {
      throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Invalid proxy path for ${route.id}.`);
    }
    if (!["off", "internal", "certificate"].includes(route.tls) || (route.tls === "certificate" && (!route.certificateFile || !route.keyFile)) ||
      (route.certificateDigest !== undefined && (route.tls !== "certificate" || !/^[a-f0-9]{64}$/.test(route.certificateDigest)))) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Invalid TLS mode for ${route.id}.`);
    const hostname = route.hostname.toLowerCase();
    const owner = hostOwners.get(hostname);
    if (owner !== undefined && owner.instanceId !== route.instanceId) {
      const held = owner.holder ?? route.holder;
      throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", `Proxy hostname ${route.hostname} is already owned by another instance.${held ? ` One of them is the lifecycle in ${held}.` : ""}`);
    }
    hostOwners.set(hostname, route);
    if (hostExposure.has(hostname) && hostExposure.get(hostname) !== isPublic(route)) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Proxy hostname ${route.hostname} cannot be both public and local.`);
    hostExposure.set(hostname, isPublic(route));
    // Caddy path matchers ignore case. Prefix /api and /api/ also render
    // identical matchers, so both must have one canonical ownership key.
    const canonicalPath = (match === "prefix" ? routePath.replace(/\/$/, "") || "/" : routePath).toLowerCase();
    const key = `${hostname}\0${match}\0${canonicalPath}`;
    if (routeKeys.has(key)) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Ambiguous route for ${route.hostname}${routePath}; path is already owned.`);
    routeKeys.add(key);
    const group = isPublic(route) ? publicHosts : hosts;
    const hostRoutes = group.get(hostname) ?? [];
    if (hostRoutes.length && hostRoutes[0].tls !== route.tls) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Conflicting TLS modes for ${route.hostname}.`);
    hostRoutes.push(route);
    group.set(hostname, hostRoutes);
  }
  // Browsers follow this redirect, so it names the port they can reach: 443 while the forward is installed, never the hanging listener port.
  const clientPort = clientHttpsPort(ports.httpsPort);
  const httpsPortSuffix = clientPort === 443 ? "" : `:${clientPort}`;
  const redirect = (hostname: string) => [`${plainHttpSite(hostname)} {`, `  redir https://{host}${httpsPortSuffix}{uri} 308`, "}", ""];
  const tlsLines = (route: ProxyRoute): string[] => {
    if (route.tls === "internal") return ["  tls internal"];
    return route.tls === "certificate" ? [`  tls ${JSON.stringify(route.certificateFile)} ${JSON.stringify(route.keyFile)}`] : [];
  };
  for (const [hostname, hostRoutes] of [...hosts].sort(([a], [b]) => compareText(a, b))) {
    const tls = hostRoutes[0];
    const tlsLine = tlsLines(tls);
    // The forward target listener serves the same TLS sites, so the port 443 forward never needs the HTTPS port itself.
    const site = tls.tls === "off" ? plainHttpSite(hostname) : forwardPort === undefined ? hostname : `${hostname}, https://${hostname}:${forwardPort}`;
    if (hostRoutes.length === 1 && (tls.path ?? "/") === "/" && (tls.match ?? "prefix") === "prefix") {
      lines.push(`${site} {`, ...reverseProxy(tls, "  "), ...tlsLine, "}", "");
      if (tls.tls !== "off") lines.push(...redirect(hostname));
      continue;
    }
    // Exact routes outrank prefixes; longer paths outrank shorter ones.
    lines.push(`${site} {`, ...tlsLine);
    lines.push(...pathRoutes(hostRoutes), "}", "");
    if (tls.tls !== "off") lines.push(...redirect(hostname));
  }
  if (hosts.size) lines.push(`${plainHttpSite("")} {`, "  respond 404", "}", "");
  // The public origin is an explicit allowlist: each public host serves only
  // its selected paths (404 elsewhere), a Host header that differs from the
  // TLS server name is refused (421), and any other name Caddy holds a
  // certificate for, including every local route, is denied (403).
  for (const [hostname, hostRoutes] of [...publicHosts].sort(([a], [b]) => compareText(a, b))) {
    lines.push(`https://${hostname}:${publicPort} {`, "  tls internal", ...pathRoutes(hostRoutes, `header ${PUBLIC_ORIGIN_HEADER} fallback`), "}", "");
  }
  if (publicHosts.size) lines.push(`https://:${publicPort} {`, "  tls internal", `  header ${PUBLIC_ORIGIN_HEADER} deny`, "  respond 403", "}", "");
  return lines.join("\n");
}

/**
 * Most connections one dev-server route's proxy opens to its upstream at once;
 * further requests wait for a free connection. The count is per route and
 * listener (each rendered reverse_proxy has its own transport). Streamed responses such as server-sent
 * events hold a connection while open; WebSocket upgrades do not.
 */
export const UPSTREAM_MAX_CONNECTIONS = 32;
/** Window in which Caddy retries a failed upstream dial; it starts no new attempt after it and then answers 502. */
export const UPSTREAM_DIAL_RETRY = "10s";

/**
 * A dev-server route (every local route, including a registered domain's
 * exact name) caps its upstream connections and retries failed dials: a dev
 * server's cold start, such as Vite's burst of module requests, otherwise
 * overflows its listen queue and the dropped dials surface as 502s. Public
 * origin routes keep a plain proxy.
 */
function upstreamProtected(route: ProxyRoute): boolean {
  return !isPublic(route);
}

function reverseProxy(route: ProxyRoute, indent: string): string[] {
  const target = `${route.targetHost === "::1" ? "[::1]" : route.targetHost}:${route.targetPort}`;
  if (!upstreamProtected(route)) return [`${indent}reverse_proxy ${target}`];
  return [`${indent}reverse_proxy ${target} {`, `${indent}  lb_try_duration ${UPSTREAM_DIAL_RETRY}`, `${indent}  transport http {`,
    `${indent}    max_conns_per_host ${UPSTREAM_MAX_CONNECTIONS}`, `${indent}  }`, `${indent}}`];
}

/** Path routes of one host, exact before prefix and longer before shorter, with a 404 fallback. */
function pathRoutes(hostRoutes: readonly ProxyRoute[], fallbackHeader?: string): string[] {
  const exactRank = (route: ProxyRoute) => ((route.match ?? "prefix") === "exact" ? 1 : 0);
  const ordered = [...hostRoutes].sort((a, b) => exactRank(b) - exactRank(a) || (b.path ?? "/").length - (a.path ?? "/").length);
  const pathMatcher = (route: ProxyRoute): string => {
    const routePath = route.path ?? "/";
    if ((route.match ?? "prefix") === "exact") return routePath;
    const prefix = routePath.replace(/\/$/, "");
    return prefix ? `${prefix} ${prefix}/*` : "/*";
  };
  const lines = ["  route {"];
  ordered.forEach((route, index) => {
    const routePath = route.path ?? "/";
    lines.push(`    @route${index} path ${pathMatcher(route)}`, `    handle @route${index} {`, ...(route.stripPrefix ? [`      uri strip_prefix ${routePath.replace(/\/$/, "")}`] : []), ...reverseProxy(route, "      "), "    }");
  });
  lines.push("    handle {", ...(fallbackHeader ? [`      ${fallbackHeader}`] : []), "      respond 404", "    }", "  }");
  return lines;
}

/**
 * TCP listener ports a rendered configuration binds: every local site uses
 * HTTP; local TLS sites also use HTTPS; public routes use only the public origin port.
 */
export function proxyListenerPortsFor(routes: readonly Pick<ProxyRoute, "tls" | "exposure">[], ports: Pick<ProxySettings, "httpPort" | "httpsPort"> = proxyListenerPorts(), forwardPort: number | undefined = forwardPortFor(ports)[0]): number[] {
  const local = routes.filter((route) => !isPublic(route));
  const listeners = !local.length ? [] : local.some((route) => route.tls !== "off") ? [ports.httpPort, ports.httpsPort, ...(forwardPort === undefined ? [] : [forwardPort])] : [ports.httpPort];
  return routes.some(isPublic) ? [...listeners, PUBLIC_ORIGIN_PORT] : listeners;
}

/**
 * Whether something accepts connections on a loopback listener port. While the 443 forward targets that port a direct
 * connection hangs, so the forwarded port 443 is tried first; the direct connection stays as the fallback for a forward
 * that is installed but not enforced.
 */
async function listenerAccepts(port: number, host: string): Promise<boolean> {
  // Only the redirect target itself is reached through 443; every other listener port is checked directly.
  const via = installedForwardTarget() === port ? 443 : port;
  if (via !== port && await connects(via, host)) return true;
  return await connects(port, host);
}

async function connects(port: number, host: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
}

/** Whether anything answers HTTP on the admin port. A plain request, because fetch refuses some ports (for example 6000) before connecting. */
async function adminAnswers(adminPort: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const request = http.get({ host: "127.0.0.1", port: adminPort, headers: { Host: `127.0.0.1:${adminPort}` }, path: "/config/", timeout: 1000, signal: AbortSignal.timeout(1000) }, (response) => { response.resume(); resolve(true); });
    request.once("timeout", () => { request.destroy(); resolve(false); });
    request.once("error", () => resolve(false));
  });
}

// Caddy's admin origin check rejects fetch's browser-style request headers,
// so read its live configuration with a plain HTTP request.
async function readAdminConfig(adminPort: number): Promise<unknown> {
  return await new Promise<unknown>((resolve) => {
    const request = http.get({ host: "127.0.0.1", port: adminPort, headers: { Host: `127.0.0.1:${adminPort}` }, path: "/config/", timeout: 1000 }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => {
        try { resolve(response.statusCode === 200 ? JSON.parse(body) : undefined); } catch { resolve(undefined); }
      });
    });
    request.once("timeout", () => request.destroy());
    request.once("error", () => resolve(undefined));
  });
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => compareText(a, b))) : item);
}

/**
 * The one check route state passes before it is written, the same parse and
 * render every read applies, so no update can persist a state that later
 * reads, updates or removals refuse.
 */
function validateRouteState(routes: readonly ProxyRoute[]): void {
  renderCaddyfile(routes);
  try { parsePersistedProxyRoutes({ version: 1, routes }); }
  catch (error) { throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "The proxy route update would not be readable route state.", { cause: error instanceof Error ? error.message : String(error) }); }
}

/**
 * Routes without a service process whose recorded process group is verified gone.
 * Every apply that changes routes drops those: upsert, removeInstance, a
 * rollback restore and a recovered activation journal (or its rollback), so
 * a crashed service's route does not outlive the next such operation. The
 * service process leads its own process group, and a member that outlives
 * the leader may still serve the route, so only a group verified gone drops
 * it; an unverifiable process or group keeps its route. A call that changes no routes never
 * applies Caddy for this sweep alone, so route-less lifecycles stay
 * independent of Caddy.
 */
async function withoutExitedServices(routes: readonly ProxyRoute[]): Promise<ProxyRoute[]> {
  const statuses = await Promise.all(routes.map(async (route) => route.serviceProcess && await processGroupStatus(route.serviceProcess.pid, route.serviceProcess.birthSignature)));
  return routes.filter((_route, index) => statuses[index] !== "exited" && statuses[index] !== "identity-mismatch");
}

/**
 * The routes a transition or its preflight leaves. Each candidate is first
 * validated alone, so malformed input still rejects. Routes of services
 * verified gone, siblings and candidates alike, are then dropped, and only
 * the survivors are checked for route ID ownership and as one route state.
 */
async function survivingRoutes(siblings: readonly ProxyRoute[], candidates: readonly ProxyRoute[], conflict: string): Promise<{ kept: ProxyRoute[]; selected: ProxyRoute[] }> {
  for (const route of candidates) validateRouteState([route]);
  const [kept, selected] = await Promise.all([withoutExitedServices(siblings), withoutExitedServices(candidates)]);
  if (selected.some((route) => kept.some((saved) => saved.id === route.id))) throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", conflict);
  validateRouteState([...kept, ...selected]);
  return { kept, selected };
}

export interface CaddyProxyControllerOptions {
  /** Start the state directory's Caddy supervisor after a confirmed activation; defaults to on unless DEVFN_PROXY_SUPERVISOR is off. */
  supervise?: boolean;
  /** How the supervisor process is started; defaults to this package's compiled supervisor entry under the current Node. */
  supervisorCommand?: { command: string; args: string[] };
  /** Called with each Caddy process this controller spawns, as soon as it is spawned, whether or not its start is then confirmed. */
  onCaddySpawned?: (child: ChildProcess) => void;
  /** Optional environment override for proxy port settings resolution. */
  env?: NodeJS.ProcessEnv;
  /** The DevFn build this controller acts as (defaults to this package). */
  build?: ProxyBuild;
}

export class CaddyProxyController implements SupervisorController {
  private readonly statePath: string;
  private readonly pendingPath: string;
  private readonly uncertainPath: string;
  private readonly configPath: string;
  private readonly lockPath: string;
  private readonly ownerPath: string;
  private readonly certificateDir: string;
  /** The ports of the stopped Caddy a supervisor restart replaces, so its routes come back where they were. */
  private restartSettings: ProxySettings | undefined;

  public constructor(private readonly stateDir: string, private readonly resolveDns: typeof lookup = lookup, private readonly dnsTimeoutMs = 5_000,
    private readonly acceptsListener: (port: number, host: string) => Promise<boolean> = listenerAccepts,
    private readonly liveConfigProbe?: () => Promise<boolean>, private readonly options: CaddyProxyControllerOptions = {}) {
    this.statePath = path.join(stateDir, "proxy-routes.json");
    this.pendingPath = path.join(stateDir, "proxy-routes.pending.json");
    this.uncertainPath = path.join(stateDir, "proxy-routes.pending.uncertain");
    this.configPath = path.join(stateDir, "Caddyfile");
    this.lockPath = path.join(stateDir, "proxy.lock");
    this.ownerPath = path.join(stateDir, "proxy-owner.json");
    this.certificateDir = path.join(stateDir, "certificates");
  }

  /**
   * Another DevFn version's proxy that this build cannot share is never stopped, replaced or rewritten. Called under
   * the routing and proxy locks before route state is read, since its format may differ.
   */
  public async assertProxyShareable(): Promise<void> {
    const mismatch = await unsupportedProxy(this.stateDir, this.options.build);
    if (mismatch) throw new ProxyError("DEVFN_PROXY_PROTOCOL_UNSUPPORTED", describeProtocolMismatch(mismatch, this.options.build), { ...mismatch });
  }

  /** What Caddy is found with and runs in: its data directory, which holds the local CA, follows HOME and XDG_DATA_HOME. */
  private get caddyEnv(): NodeJS.ProcessEnv { return this.options.env ?? process.env; }

  private certificatePaths(digest: string): { certificateFile: string; keyFile: string } {
    return { certificateFile: path.join(this.certificateDir, `${digest}.crt.pem`), keyFile: path.join(this.certificateDir, `${digest}.key.pem`) };
  }

  private renderState(state: ProxyState, ipv6Loopback: boolean, settings: ProxySettings): string {
    return renderCaddyfile(state.routes.map((route) => route.certificateDigest
      ? { ...route, ...this.certificatePaths(route.certificateDigest) } : route), ipv6Loopback, settings, PUBLIC_ORIGIN_PORT, forwardPortFor(settings)[0]);
  }

  private async writeCertificateSnapshot(digest: string, certificate: Buffer, key: Buffer): Promise<void> {
    const target = this.certificatePaths(digest);
    await mkdir(this.certificateDir, { recursive: true, mode: 0o700 });
    const directory = await lstat(this.certificateDir);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("Certificate snapshot directory is not private.");
    await chmod(this.certificateDir, 0o700);
    for (const [destination, content] of [[target.certificateFile, certificate], [target.keyFile, key]] as const) {
      const temp = `${destination}.${process.pid}.${randomUUID()}.tmp`;
      try { await writeFile(temp, content, { mode: 0o600 }); await rename(temp, destination); }
      finally { await rm(temp, { force: true }); }
    }
  }

  private async snapshotCertificate(route: ProxyRoute, validate: boolean): Promise<string> {
    try {
      const [certificate, key] = await Promise.all([readFile(route.certificateFile!), readFile(route.keyFile!)]);
      const digest = certificateDigestOf(certificate, key);
      await this.writeCertificateSnapshot(digest, certificate, key);
      const target = this.certificatePaths(digest);
      if (validate) await verifyCertificate(route.hostname, target.certificateFile, target.keyFile);
      return digest;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("DEVFN_DOMAIN_CERT_INVALID", `Certificate material is unavailable for ${route.hostname}.`);
    }
  }

  private async pruneCertificateSnapshots(routes: readonly ProxyRoute[]): Promise<void> {
    const directory = await lstat(this.certificateDir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (!directory) return;
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("Certificate snapshot directory is invalid.");
    const keep = new Set(routes.flatMap((route) => route.certificateDigest ? Object.values(this.certificatePaths(route.certificateDigest)) : []));
    for (const name of await readdir(this.certificateDir)) {
      if (!/^[a-f0-9]{64}\.(?:crt|key)\.pem$/.test(name)) continue;
      const file = path.join(this.certificateDir, name);
      if (!keep.has(file)) await rm(file, { force: true });
    }
  }

  public async available(): Promise<boolean> {
    try { await execFileAsync(await caddyCommand(this.caddyEnv), ["version"], { timeout: 5000, env: this.caddyEnv }); return true; } catch { return false; }
  }

  /**
   * A call that changes no routes prunes certificate snapshots as read()
   * does, from the committed routes and without Caddy, unless a pending
   * journal may still need them.
   */
  private async pruneWithoutJournal(): Promise<void> {
    if (await unsupportedProxy(this.stateDir, this.options.build) || await this.readState(this.pendingPath)) return;
    await this.pruneCertificateSnapshots((await this.readState(this.statePath))?.routes ?? []).catch(() => undefined);
  }

  private async readState(file: string): Promise<ProxyState | undefined> {
    try {
      const state = JSON.parse(await readFile(file, "utf8")) as ProxyState;
      parsePersistedProxyRoutes(state);
      renderCaddyfile(state.routes);
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (error instanceof ProxyError) throw error;
      throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", `Unable to read proxy route state ${file}.`, { cause: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Read-only ownership check for an orchestrator replacement preflight. */
  public async assertRouteOwnershipAvailable(routes: readonly Omit<ProxyRoute, "updatedAt">[], instanceId: string): Promise<void> {
    if (routes.some((route) => route.instanceId !== instanceId)) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "One preflight must name routes for one instance.");
    await withRoutingLock(this.stateDir, async () => await withFileLock(this.lockPath, async () => {
      if (routes.length) await this.assertProxyShareable();
      if (routes.length) await this.settleMarkedJournal();
      const proposed = routes.map((route) => ({ ...route, updatedAt: "preflight" }));
      const states = await Promise.all([this.readState(this.statePath), this.readState(this.pendingPath)]);
      await Promise.all(states.map(async (state) => state && await survivingRoutes(state.routes.filter((route) => route.instanceId !== instanceId), proposed,
        "A selected proxy route ID is already owned by another instance.")));
    }));
  }

  /** Check Caddy's executable, configuration and physical listeners before a replacement is stopped. */
  public async assertActivationReady(routes: readonly Omit<ProxyRoute, "updatedAt">[], instanceId: string): Promise<void> {
    if (!routes.length) return;
    await withRoutingLock(this.stateDir, async () => await withFileLock(this.lockPath, async () => {
      if (!await this.available()) throw new ProxyError("DEVFN_PROXY_UNAVAILABLE", "Caddy is required for this profile but is unavailable.");
      await this.assertProxyShareable();
      await this.settleMarkedJournal();
      const committed = await this.readState(this.statePath);
      const pending = await this.readState(this.pendingPath);
      const { kept, selected } = await survivingRoutes((pending ?? committed)?.routes.filter((route) => route.instanceId !== instanceId) ?? [],
        routes.map((route) => ({ ...route, updatedAt: "preflight" })), "A selected proxy route ID is already owned by another instance.");
      const candidateRoutes = [...kept, ...selected];
      // Render exactly as activation does: activated siblings use their
      // private certificate snapshots, not sources that may since be gone.
      const effective = await effectiveProxySettings(this.stateDir, this.options.env);
      if (effective.running && effective.requested === undefined) requestedProxySettings(this.options.env);
      if (effective.running && effective.requested && !sameProxySettings(effective.settings, effective.requested)) throw proxySettingsConflict(effective.settings, effective.requested, effective.owner?.pid);
      const settings = effective.settings;
      const config = this.renderState({ version: 1, routes: candidateRoutes }, await ipv6LoopbackAvailable(), settings);
      let owner: ProxyOwner | null = null;
      try { owner = parseProxyOwner(await readFile(this.ownerPath, "utf8")); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", "Unable to verify the DevFn Caddy owner record.");
        }
      }
      const ownerStatus = owner ? await proxyOwnerStatus(owner) : "dead";
      if (ownerStatus === "unverified") {
        throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", "The recorded DevFn Caddy identity cannot be verified for activation.");
      }
      const adminResponds = await adminAnswers(settings.adminPort);
      const scan = await scanListenerState(false);
      // A reused PID proves nothing about the old Caddy: the admin port it recorded must be free too.
      const staleAdminPort = owner?.ports?.adminPort ?? defaultProxySettings().adminPort;
      const staleAdminHeld = ownerStatus === "identity-mismatch" && owner !== null && !await isPortAvailable(staleAdminPort, "tcp", "127.0.0.1");
      if (staleAdminHeld) {
        throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", `The recorded DevFn Caddy (pid ${owner?.pid}) is no longer running, but its admin port ${staleAdminPort} is held${describeHolder(scan.listeners, staleAdminPort)}. DevFn cannot tell whether that holder is its old Caddy. If it is not, remove ${this.ownerPath} and retry.`,
          { port: staleAdminPort });
      }
      if (ownerStatus === "active" ? !adminResponds : adminResponds || !await isPortAvailable(settings.adminPort, "tcp", "127.0.0.1")) {
        throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", `The Caddy admin listener on port ${settings.adminPort} is missing or owned by another process${describeHolder(scan.listeners, settings.adminPort)}. Set ${ADMIN_PORT_ENV} to a free port to give DevFn's Caddy its own admin endpoint.`,
          { port: settings.adminPort, setting: ADMIN_PORT_ENV });
      }
      const adminListeners = scan.listeners.filter((listener) => listener.protocol === "tcp" && listener.port === settings.adminPort);
      let ownerVerified = false;
      if (ownerStatus === "active") {
        if (adminListeners.some((listener) => listener.pid !== owner?.pid)) {
          throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", "The Caddy admin listener is not owned by the recorded process.");
        }
        // A non-dumpable owner (for example a setcap Caddy on Linux) hides its
        // sockets from same-user inspection. Its live admin configuration must
        // then be exactly the configuration DevFn committed.
        ownerVerified = (scan.inspection.tcp && adminListeners.some((listener) => listener.pid === owner?.pid)) || await this.ownerConfigMatches(settings);
        if (!ownerVerified) throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", "The Caddy admin listener is not owned by the recorded process.");
      }
      // The verified owner bound every listener of its committed configuration
      // when it started or reloaded; it still holds them while it runs.
      const ownedPorts = ownerVerified ? proxyListenerPortsFor(committed?.routes ?? [], settings) : [];
      const ipv6 = await ipv6LoopbackAvailable();
      for (const port of [settings.httpPort, settings.httpsPort, ...(candidateRoutes.some((route) => !isPublic(route) && route.tls !== "off") ? forwardPortFor(settings) : []), ...(candidateRoutes.some(isPublic) ? [PUBLIC_ORIGIN_PORT] : [])]) {
        const listeners = scan.listeners.filter((listener) => listener.protocol === "tcp" && listener.port === port);
        if (listeners.some((listener) => ownerStatus !== "active" || listener.pid !== owner?.pid)) {
          throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", `Caddy listener port ${port} is occupied by another process${describeHolder(scan.listeners, port)}. ${portSetting(settings, port)}`, { port });
        }
        // A successful bind proves absence for ordinary ports even when OS
        // inspection is unavailable. Privileged ports need inspected OS state.
        for (const host of ipv6 ? ["127.0.0.1", "::1"] : ["127.0.0.1"]) {
          const recordedHost = host === "::1" ? "[::1]" : host;
          if (listeners.some((listener) => listener.pid === owner?.pid &&
            [recordedHost, host, "*", "[::]", "::"].includes(listener.host))) continue;
          if (ownedPorts.includes(port) && await this.acceptsListener(port, host)) continue;
          if (!await isPortAvailable(port, "tcp", host) &&
            (port >= 1024 || !scan.inspection.tcp || !await connectionRefused(port, host))) {
            throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", `Caddy listener port ${port} is unavailable on ${host}${describeHolder(scan.listeners, port)}. ${portSetting(settings, port)}`, { port });
          }
        }
      }
      const candidate = `${this.configPath}.preflight.${process.pid}.${randomUUID()}`;
      try {
        await writeFile(candidate, config, { mode: 0o600, flag: "wx" });
        await execFileAsync(await caddyCommand(this.caddyEnv), ["validate", "--config", candidate, "--adapter", "caddyfile"], { timeout: 10_000, env: this.caddyEnv });
      } catch (error) {
        throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "Caddy rejected the proposed route configuration before replacement.",
          { cause: error instanceof Error ? error.message : String(error) });
      } finally { await rm(candidate, { force: true }); }
    }));
  }

  private async ownerConfigMatches(settings: ProxySettings): Promise<boolean> {
    const live = await readAdminConfig(settings.adminPort);
    if (live === undefined) return false;
    try {
      const adapted: unknown = JSON.parse((await execFileAsync(await caddyCommand(this.caddyEnv), ["adapt", "--config", this.configPath, "--adapter", "caddyfile"], { timeout: 10_000, env: this.caddyEnv })).stdout);
      return canonicalJson(live) === canonicalJson(adapted);
    } catch { return false; }
  }

  /**
   * Readiness evidence for one instance: its committed (and any pending)
   * routes equal the expected routes, and when it has routes the recorded
   * DevFn Caddy is alive, serves the configuration rendered from that route
   * state, and accepts on its listener ports. A sibling activation changes
   * the live configuration before its committed files, so this waits for
   * the proxy lock rather than mistaking that window for a dead lifecycle;
   * a lock timeout is an error, not evidence.
   */
  public async instanceRoutesLive(instanceId: string, expected: readonly ProxyRoute[]): Promise<boolean> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    return await withFileLock(this.lockPath, async () => await this.instanceRoutesLiveLocked(instanceId, expected), { timeoutMs: PROXY_LOCK_TIMEOUT_MS });
  }

  private async instanceRoutesLiveLocked(instanceId: string, expected: readonly ProxyRoute[]): Promise<boolean> {
    const comparable = (routes: readonly ProxyRoute[]) => canonicalJson([...routes]
      .map(({ updatedAt: _updated, certificateDigest: _digest, ...route }) => route)
      .sort((a, b) => compareText(a.id, b.id)));
    try {
      const committed = await this.readState(this.statePath);
      const pending = await this.readState(this.pendingPath);
      const wanted = comparable(expected);
      for (const state of [committed ?? { version: 1 as const, routes: [] }, ...(pending ? [pending] : [])]) {
        if (comparable(state.routes.filter((route) => route.instanceId === instanceId)) !== wanted) return false;
      }
      if (!expected.length) return true;
      const owner = parseProxyOwner(await readFile(this.ownerPath, "utf8"));
      if (await proxyOwnerStatus(owner) !== "active") return false;
      // Accepting sockets alone could belong to another process after the
      // owner's sites were changed through its admin API. The owner must run
      // the configuration DevFn rendered from the committed (or, during a
      // journaled transition, pending) route state.
      const ipv6 = await ipv6LoopbackAvailable();
      const config = await readFile(this.configPath, "utf8");
      const settings = owner.ports ?? defaultProxySettings();
      if (![committed, pending].some((state) => state && this.renderState(state, ipv6, settings) === config)) return false;
      if (!await (this.liveConfigProbe ?? (() => this.ownerConfigMatches(settings)))()) return false;
      const hosts = ipv6 ? ["127.0.0.1", "::1"] : ["127.0.0.1"];
      for (const port of proxyListenerPortsFor(committed?.routes ?? [], settings)) {
        for (const host of hosts) if (!await this.acceptsListener(port, host)) return false;
      }
      return true;
    } catch { return false; }
  }

  /** Lock-free: whether committed or pending route state names this instance. */
  public async hasInstanceRoutes(instanceId: string): Promise<boolean> {
    for (const file of [this.statePath, this.pendingPath]) {
      if ((await this.readState(file))?.routes.some((route) => route.instanceId === instanceId)) return true;
    }
    return false;
  }

  /** Lock-free: this instance's routes in the committed and, when present, pending state. */
  public async instanceRouteState(instanceId: string): Promise<{ committed: ProxyRoute[]; pending?: ProxyRoute[] }> {
    const [committed, pending] = await Promise.all([this.readState(this.statePath), this.readState(this.pendingPath)]);
    const own = (state: ProxyState | undefined) => state?.routes.filter((route) => route.instanceId === instanceId) ?? [];
    return { committed: own(committed), ...(pending ? { pending: own(pending) } : {}) };
  }

  /**
   * Lock-free: this instance's route state and the snapshot material behind
   * its committed certificate routes, for restoreInstanceRoutes. Material
   * that is missing or no longer matches its digest is an error here, before
   * anything depends on restoring it.
   */
  public async captureInstanceRoutes(instanceId: string): Promise<ProxyRouteSnapshot> {
    const state = await this.instanceRouteState(instanceId);
    const certificates: ProxyRouteSnapshot["certificates"] = {};
    for (const route of state.committed) {
      const digest = route.certificateDigest;
      if (!digest || certificates[digest]) continue;
      const files = this.certificatePaths(digest);
      const [certificate, key] = await Promise.all([readFile(files.certificateFile), readFile(files.keyFile)])
        .catch(() => { throw new DomainError("DEVFN_DOMAIN_CERT_INVALID", `The certificate snapshot serving ${route.hostname} is unavailable.`); });
      if (certificateDigestOf(certificate, key) !== digest) throw new DomainError("DEVFN_DOMAIN_CERT_INVALID", `The certificate snapshot serving ${route.hostname} was modified.`);
      certificates[digest] = { certificate, key };
    }
    return { ...state, certificates };
  }

  /**
   * Roll this instance back to captured committed routes. They were already
   * activated, so they are restored as they were: certificate routes keep
   * their digests and are served from the captured material, never
   * revalidated against source files that may since have changed or gone.
   * Other instances' routes are left as they are.
   */
  public async restoreInstanceRoutes(instanceId: string, snapshot: ProxyRouteSnapshot): Promise<void> {
    if (snapshot.committed.some((route) => route.instanceId !== instanceId)) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "One restore must name routes for one instance.");
    for (const route of snapshot.committed) {
      const material = route.certificateDigest ? snapshot.certificates[route.certificateDigest] : undefined;
      if (route.certificateDigest && (!material || certificateDigestOf(material.certificate, material.key) !== route.certificateDigest)) {
        throw new DomainError("DEVFN_DOMAIN_CERT_INVALID", `No captured certificate snapshot can restore ${route.hostname}.`);
      }
    }
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await withRoutingLock(this.stateDir, async () => await withFileLock(this.lockPath, async () => {
      await this.assertProxyShareable();
      const state = await this.read();
      const { kept, selected } = await survivingRoutes(state.routes.filter((route) => route.instanceId !== instanceId),
        snapshot.committed.map((route) => ({ ...route })), "A restored route ID is now owned by another instance.");
      const restored = [...kept, ...selected];
      for (const [digest, material] of Object.entries(snapshot.certificates)) {
        if (restored.some((route) => route.certificateDigest === digest)) await this.writeCertificateSnapshot(digest, material.certificate, material.key);
      }
      // Every restored route counts as unchanged, so apply re-renders and
      // activates it without fresh registration, DNS or certificate checks.
      await this.apply({ version: 1, routes: restored }, false, restored);
    }, { timeoutMs: PROXY_LOCK_TIMEOUT_MS }));
  }

  /** Lock-free: every route of other instances that serves one of these hostnames, in committed or pending route state (pending wins per route ID). */
  public async hostnameHolders(hostnames: readonly string[], instanceId: string): Promise<ProxyRoute[]> {
    const wanted = new Set(hostnames.map((hostname) => hostname.toLowerCase()));
    const holders = new Map<string, ProxyRoute>();
    for (const file of [this.statePath, this.pendingPath]) {
      for (const route of (await this.readState(file))?.routes ?? []) {
        if (route.instanceId !== instanceId && wanted.has(route.hostname.toLowerCase())) holders.set(route.id, route);
      }
    }
    return [...holders.values()];
  }

  /** Lock-free: every instance named by committed or pending route state. */
  public async routedInstanceIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const file of [this.statePath, this.pendingPath]) {
      for (const route of (await this.readState(file))?.routes ?? []) ids.add(route.instanceId);
    }
    return [...ids].sort(compareText);
  }

  private async read(): Promise<ProxyState> {
    const pending = await this.readState(this.pendingPath);
    if (pending) {
      // An activation marked before its reload began has an uncertain
      // outcome, and may already have failed for its caller: it is rolled
      // back, never replayed.
      if (await this.marked()) return await this.rollBack();
      const previous = await this.readState(this.statePath);
      try {
        // Without dead service routes the recovered state is not the
        // journal, which stays as evidence of what Caddy may serve until
        // Caddy confirms the recovered state.
        const live = await withoutExitedServices(pending.routes);
        const next = live.length === pending.routes.length ? pending : { version: 1 as const, routes: live };
        await this.apply(next, true, previous?.routes ?? [], { commitDirectly: next !== pending });
        return next;
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        // A crashed activation must not hold every other owner hostage when
        // its DNS or certificate has since become invalid. Restore the last
        // committed configuration before accepting further updates.
        return await this.rollBack();
      }
    }
    const committed = await this.readState(this.statePath) ?? { version: 1, routes: [] };
    await this.pruneCertificateSnapshots(committed.routes).catch(() => undefined);
    return committed;
  }

  /**
   * Whether the journal is marked uncertain. Only a marker path that does not
   * exist leaves it unmarked: an unreadable marker, or a link at its path
   * even if dangling, may mark an activation that already failed.
   */
  private async marked(): Promise<boolean> {
    return await lstat(this.uncertainPath).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
  }

  /**
   * A route preflight checks the state the next routing command starts from.
   * That command rolls a marked journal back, never replays it, so the
   * preflight settles it the same way first, and fails as that command would
   * while Caddy cannot reload the committed routes.
   */
  private async settleMarkedJournal(): Promise<void> {
    if (await this.readState(this.pendingPath) && await this.marked()) await this.rollBack();
  }

  /**
   * Reload the committed route state, without routes of services verified
   * gone, through the same apply path, and discard the journal it replaces.
   * Only its success confirms which routes Caddy serves: the reloaded routes
   * are then committed. A failure keeps the journal, as possibly live, and
   * the committed state unchanged.
   */
  private async rollBack(): Promise<ProxyState> {
    const committed = await this.readState(this.statePath) ?? { version: 1 as const, routes: [] };
    const live = await withoutExitedServices(committed.routes);
    const next = live.length === committed.routes.length ? committed : { version: 1 as const, routes: live };
    await this.apply(next, true, committed.routes, { rollback: true, commitDirectly: next !== committed });
    return next;
  }

  /**
   * A failed reload, including a timeout, does not prove Caddy kept its
   * previous configuration: it may already serve the candidate. The journal
   * stays, marked uncertain before that reload began, so every reader of
   * pending route state still counts its routes as possibly live, until a
   * reload of the committed state confirms what Caddy serves. A rejected
   * configuration therefore blocks other owners only while Caddy cannot
   * reload the committed one.
   */
  private async settleUncertainReload(failure: ProxyError, rollBack: boolean): Promise<never> {
    if (!rollBack) throw failure;
    try { await this.rollBack(); }
    catch (error) {
      throw new ProxyError("DEVFN_PROXY_RELOAD_FAILED", `${failure.message} Caddy may already serve its routes, and reloading the committed routes also failed, so the activation journal is kept as possibly live.`,
        { ...failure.details, rollback: error instanceof Error ? error.message : String(error) });
    }
    throw failure;
  }

  private async writeRouteState(file: string, state: ProxyState): Promise<void> {
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temp, file);
  }

  /**
   * Validate, activate and commit route state. A recovery (`recovering`)
   * applies the existing journal rather than writing one. A `rollback` is
   * never itself rolled back and discards the journal rather than committing
   * it. `commitDirectly` commits `next`, which the journal does not hold,
   * after Caddy confirms it; until then the journal stays.
   */
  private async apply(next: ProxyState, recovering = false, previous: readonly ProxyRoute[] = [],
    { rollback = false, commitDirectly = false }: { rollback?: boolean; commitDirectly?: boolean } = {}): Promise<void> {
    validateRouteState(next.routes);
    const changed = next.routes.filter((route) => {
      const saved = previous.find((item) => item.id === route.id);
      return !saved || JSON.stringify({ ...saved, updatedAt: undefined }) !== JSON.stringify({ ...route, updatedAt: undefined });
    });
    const registrations = changed.some((route) => route.registeredDomain) ? await readRegisteredDomains(this.stateDir) : [];
    await Promise.all(changed.map(async (route) => {
      if (!route.registeredDomain) return;
      const registration = registrations.find((item) => item.domain === route.registeredDomain);
      if (!registration || !domainContains(registration.domain, route.hostname) || registration.projectId !== route.projectId ||
        registration.repositoryIdentity !== route.repositoryIdentity || registration.tls !== route.tls) {
        throw new DomainError("DEVFN_DOMAIN_UNREGISTERED", `Route ${route.hostname} has no matching machine domain registration.`);
      }
      await verifyLocalDns(route.hostname, this.resolveDns, this.dnsTimeoutMs);
      if (registration.tls === "certificate") {
        if (registration.certificateFile !== route.certificateFile || registration.keyFile !== route.keyFile) throw new DomainError("DEVFN_DOMAIN_CERT_INVALID", `Certificate registration changed for ${route.hostname}.`);
        await verifyCertificate(route.hostname, route.certificateFile, route.keyFile);
      }
    }));
    if (!await this.available()) throw new ProxyError("DEVFN_PROXY_UNAVAILABLE", "Caddy is required for this profile but is unavailable.");
    // One binary validates, reloads and runs this configuration.
    let caddy: string;
    try { caddy = await caddyCommand(this.caddyEnv); }
    catch { throw new ProxyError("DEVFN_PROXY_UNAVAILABLE", "Caddy is required for this profile but is unavailable."); }
    for (const route of next.routes) {
      if (route.tls !== "certificate" || route.certificateDigest) continue;
      route.certificateDigest = await this.snapshotCertificate(route, changed.includes(route));
    }
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const candidate = `${this.configPath}.candidate`;
    // A running DevFn Caddy keeps the ports it started with; only a start uses the requested ones.
    const effective = await effectiveProxySettings(this.stateDir, this.options.env);
    const settings = !effective.running && this.restartSettings ? this.restartSettings : effective.settings;
    await writeFile(candidate, this.renderState(next, await ipv6LoopbackAvailable(), settings), { encoding: "utf8", mode: 0o600 });
    try { await execFileAsync(caddy, ["validate", "--config", candidate, "--adapter", "caddyfile"], { timeout: 10_000, env: this.caddyEnv }); }
    catch (error) { await rm(candidate, { force: true }); throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "Caddy rejected the generated route configuration.", { cause: error instanceof Error ? error.message : String(error) }); }
    let owner: ProxyOwner | null;
    try { owner = parseProxyOwner(await readFile(this.ownerPath, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") owner = null;
      else { await rm(candidate, { force: true }); throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "Unable to read the DevFn Caddy owner record.", { cause: error instanceof Error ? error.message : String(error) }); }
    }
    if (owner) {
      const status = await proxyOwnerStatus(owner);
      if (status === "dead") { await rm(this.ownerPath, { force: true }); owner = null; }
      else if (status === "identity-mismatch") {
        // A reused PID cannot own this Caddy. The admin listener is the
        // independent proof that its old Caddy has also stopped.
        const oldAdmin = owner.ports?.adminPort ?? defaultProxySettings().adminPort;
        if (!await isPortAvailable(settings.adminPort, "tcp", "127.0.0.1") || !await isPortAvailable(oldAdmin, "tcp", "127.0.0.1")) {
          await rm(candidate, { force: true });
          throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", `The recorded DevFn Caddy PID belongs to a different live process and a Caddy admin port (${oldAdmin} recorded, ${settings.adminPort} requested) is occupied.`);
        }
        await rm(this.ownerPath, { force: true });
        owner = null;
      } else if (status === "unverified") {
        await rm(candidate, { force: true });
        throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", "The recorded DevFn Caddy process identity cannot be verified.");
      }
    }
    if (!owner) {
      const externalAdmin = await adminAnswers(settings.adminPort);
      if (externalAdmin) {
        await rm(candidate, { force: true });
        const holder = describeHolder((await scanListenerState(false)).listeners, settings.adminPort);
        throw new ProxyError("DEVFN_PROXY_OWNERSHIP_CONFLICT", `A non-DevFn Caddy admin endpoint is already running on port ${settings.adminPort}${holder}; refusing to replace its configuration. Set ${ADMIN_PORT_ENV} to a free port to give DevFn's Caddy its own admin endpoint.`,
          { port: settings.adminPort, setting: ADMIN_PORT_ENV });
      }
    }
    // Caddy may serve the candidate once its reload or start begins, and a
    // failure reported then must not depend on a later write succeeding.
    // The journal is therefore marked uncertain before it is published or
    // reloaded, so an interrupted activation is rolled back too; only an
    // unmarked journal, which no reload of this release started, is replayed.
    try { await writeFile(this.uncertainPath, "", { encoding: "utf8", mode: 0o600 }); }
    catch (error) {
      await rm(candidate, { force: true });
      throw new ProxyError("DEVFN_PROXY_RELOAD_FAILED", "Unable to mark the route activation journal before reloading Caddy.", { cause: error instanceof Error ? error.message : String(error) });
    }
    // An activation that Caddy never served discards its journal, and only
    // then its marker, which must not outlive it to roll back a later journal.
    const discardJournal = async (): Promise<void> => {
      if (recovering) return;
      await rm(this.pendingPath, { force: true });
      await rm(this.uncertainPath, { force: true });
    };
    if (!recovering) {
      try { await this.writeRouteState(this.pendingPath, next); }
      catch (error) { await rm(candidate, { force: true }); await discardJournal(); throw error; }
    }
    if (owner) {
      try { await execFileAsync(caddy, ["reload", "--config", candidate, "--adapter", "caddyfile"], { timeout: 10_000, env: this.caddyEnv }); }
      catch (error) {
        await rm(candidate, { force: true });
        // A rollback that fails is not rolled back again.
        await this.settleUncertainReload(new ProxyError("DEVFN_PROXY_RELOAD_FAILED", "Unable to reload the DevFn-owned Caddy proxy.",
          { cause: error instanceof Error ? error.message : String(error) }), !rollback);
      }
    } else {
      // Caddy's admin endpoint answers before its sites bind their listeners.
      // `--pingback` echoes our nonce only after the whole configuration,
      // including every HTTP/HTTPS listener, started successfully.
      const nonce = randomBytes(32);
      const pingback = net.createServer();
      const pingbackSockets = new Set<net.Socket>();
      const confirmed = new Promise<boolean>((resolve) => {
        pingback.on("connection", (socket) => {
          pingbackSockets.add(socket);
          // Caddy 2.10 keeps the connection open after echoing the nonce, so
          // the nonce is checked as it arrives rather than waiting for EOF.
          // The buffer never grows past the nonce: a mismatch or overflow drops the connection.
          let received = Buffer.alloc(0);
          socket.on("data", (chunk: Buffer) => {
            received = Buffer.concat([received, chunk]);
            if (received.length > nonce.length || !nonce.subarray(0, received.length).equals(received)) { socket.destroy(); return; }
            if (received.length === nonce.length) resolve(true);
          });
          socket.once("error", () => undefined);
        });
      });
      try { await new Promise<void>((resolve, reject) => { pingback.once("error", reject); pingback.listen(0, "127.0.0.1", resolve); }); }
      catch (error) {
        await rm(candidate, { force: true });
        await discardJournal();
        throw new ProxyError("DEVFN_PROXY_RELOAD_FAILED", "Unable to prepare DevFn Caddy startup confirmation.", { cause: error instanceof Error ? error.message : String(error) });
      }
      const closePingback = async (): Promise<void> => {
        for (const socket of pingbackSockets) socket.destroy();
        if (pingback.listening) await new Promise<void>((resolve) => pingback.close(() => resolve()));
      };
      // Every exit from here, including a failed owner record, closes the
      // confirmation listener and any connection Caddy opened to it.
      try {
        const pingbackAddress = pingback.address();
        // Caddy's own output, including why it shut down, goes to the state directory's log.
        const log = await openCaddyLog(this.stateDir).catch(() => undefined);
        let child: ChildProcess;
        try {
          child = spawn(caddy, ["run", "--config", candidate, "--adapter", "caddyfile", "--pingback", `127.0.0.1:${typeof pingbackAddress === "object" && pingbackAddress ? pingbackAddress.port : 0}`],
            { detached: process.platform !== "win32", stdio: ["pipe", log ?? "ignore", log ?? "ignore"], windowsHide: true, env: this.caddyEnv });
        } finally { if (log !== undefined) closeSync(log); }
        this.options.onCaddySpawned?.(child);
        child.stdin?.once("error", () => undefined);
        child.stdin?.end(nonce);
        const childExited = new Promise<true>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve(true);
          child.once("exit", () => resolve(true));
          child.once("error", () => { if (!child.pid) resolve(true); });
        });
        const spawnFailure = new Promise<Error | null>((resolve) => {
          child.once("error", resolve);
          child.once("exit", (code) => resolve(new Error(`Caddy exited with ${code ?? "unknown"}.`)));
        });
        const deadline = Date.now() + 10_000;
        let ready = false;
        let birthSignature: string | undefined;
        for (let attempt = 0; child.pid && attempt < 10 && !birthSignature; attempt += 1) {
          birthSignature = await processBirthSignature(child.pid);
          if (!birthSignature) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // A failed start returns only after this Caddy exited, so no listener
        // it may still hold (including HTTP/3 UDP) outlives the claim that the
        // caller releases next. Exit is observed on the child itself.
        const stopSpawnedChild = async (): Promise<boolean> => {
          if (!child.pid) return true;
          for (const [signal, waitMs] of [["SIGTERM", 5_000], ["SIGKILL", 2_000]] as const) {
            try {
              if (child.exitCode !== null || child.signalCode !== null) return true;
              if (birthSignature && await matchesProcessIdentity(child.pid, birthSignature)) process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
              else child.kill(signal);
            } catch { /* already exited */ }
            let timer: NodeJS.Timeout | undefined;
            const exited = await Promise.race([childExited, new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); })]);
            clearTimeout(timer);
            if (exited) return true;
          }
          return false;
        };
        // An unconfirmed exit keeps the owner record, so claim evidence keeps
        // treating that Caddy as a possible listener owner.
        const unstoppable = (): ProxyError => new ProxyError("DEVFN_PROXY_RELOAD_FAILED",
          `A Caddy process DevFn started (PID ${child.pid}) did not exit after a failed start; stop it before retrying.`, { pid: child.pid });
        if (child.pid && birthSignature) {
          const build = this.options.build ?? currentProxyBuild();
          try { await writeFile(this.ownerPath, `${JSON.stringify({ pid: child.pid, birthSignature, startedAt: new Date().toISOString(), ports: settings, protocol: build.protocol, ...(build.version ? { version: build.version } : {}) })}\n`, { mode: 0o600 }); }
          catch (error) {
            const stopped = await stopSpawnedChild();
            await rm(candidate, { force: true });
            // A Caddy that did not exit may serve the candidate.
            if (!stopped) await this.settleUncertainReload(unstoppable(), false);
            await discardJournal();
            throw new ProxyError("DEVFN_PROXY_RELOAD_FAILED", "Unable to persist the DevFn Caddy owner record.", { cause: error instanceof Error ? error.message : String(error) });
          }
        }
        let started = false;
        void confirmed.then(() => { started = true; });
        while (Date.now() < deadline) {
          if (await Promise.race([spawnFailure, confirmed.then(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), 100))])) break;
          if (!child.pid || !birthSignature || !await matchesProcessIdentity(child.pid, birthSignature)) break;
          if (!started) continue;
          ready = await readAdminConfig(settings.adminPort) !== undefined;
          for (const port of ready ? proxyListenerPortsFor(next.routes, settings) : []) {
            for (const host of await ipv6LoopbackAvailable() ? ["127.0.0.1", "::1"] : ["127.0.0.1"]) ready &&= await this.acceptsListener(port, host);
          }
          // A listener check after confirmation also proves Caddy survived it.
          if (ready && !await matchesProcessIdentity(child.pid, birthSignature)) ready = false;
          break;
        }
        if (!ready || !child.pid || !birthSignature) {
          const stopped = await stopSpawnedChild();
          if (stopped) await rm(this.ownerPath, { force: true });
          await rm(candidate, { force: true });
          if (!stopped) await this.settleUncertainReload(unstoppable(), false);
          await discardJournal();
          const privileged = proxyListenerPortsFor(next.routes, settings).filter((port) => port < 1024);
          throw new ProxyError("DEVFN_PROXY_RELOAD_FAILED", `Unable to start the DevFn-owned Caddy proxy and confirm its listeners.${process.platform === "linux" && privileged.length
            ? ` Binding ports ${privileged.join(" and ")} needs net.ipv4.ip_unprivileged_port_start at or below ${Math.min(...privileged)} or cap_net_bind_service on the Caddy binary; devfn setup can give it to DevFn's own copy.`
            : process.platform === "darwin" && privileged.length
              ? ` macOS does not let an unprivileged process bind loopback ports ${privileged.join(" and ")}; choose ports of 1024 or above with ${HTTP_PORT_ENV} and ${HTTPS_PORT_ENV}.` : ""}`);
        }
        child.unref();
      } finally { await closePingback(); }
    }
    await rename(candidate, this.configPath);
    // A rejected activation is a rollback, not a replay. Its pending journal
    // must never replace the last committed route state after Caddy recovers.
    if (commitDirectly) await this.writeRouteState(this.statePath, next);
    if (rollback || commitDirectly) await rm(this.pendingPath, { force: true });
    else await rename(this.pendingPath, this.statePath);
    await rm(this.uncertainPath, { force: true });
    await this.pruneCertificateSnapshots(next.routes).catch(() => undefined);
    // Supervision is best effort: a supervisor that cannot start leaves the routes served, and status shows it not running.
    if (next.routes.length && (this.options.supervise ?? supervisionEnabled(this.caddyEnv))) {
      await ensureProxySupervisor(this.stateDir, this.options.supervisorCommand, this.caddyEnv).catch(() => undefined);
    }
  }

  /** Run an action under the routing and proxy locks every route change takes. */
  public async whileRoutingLocked<T>(action: () => Promise<T>): Promise<T> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    return await withRoutingLock(this.stateDir, async () => await withFileLock(this.lockPath, action, { timeoutMs: PROXY_LOCK_TIMEOUT_MS }));
  }

  /**
   * The supervisor's restart: start Caddy again from the committed routes,
   * without routes of services verified gone, when no live DevFn Caddy is
   * recorded. It starts on the ports the stopped Caddy recorded, else
   * `ports` (the last ones the supervisor saw running). `proceed` is asked
   * under the locks before anything can start Caddy.
   */
  public async restartIfStopped({ ports, proceed, onNoRoutes }: { ports?: ProxySettings; proceed?: () => Promise<boolean>; onNoRoutes?: () => Promise<void> } = {}): Promise<ProxyRestartOutcome> {
    return await this.whileRoutingLocked(async () => {
      const ownerPid = async (): Promise<number | undefined> => {
        try {
          const owner = parseProxyOwner(await readFile(this.ownerPath, "utf8"));
          const status = await proxyOwnerStatus(owner);
          return status === "active" || status === "unverified" ? owner.pid : undefined;
        } catch { return undefined; }
      };
      const running = await ownerPid();
      if (running !== undefined) return { outcome: "running", pid: running };
      await this.assertProxyShareable();
      // Nothing is started for routes whose services have all exited, not even by journal recovery,
      // which replays an unmarked journal and rolls a marked one back to the committed routes.
      const pending = await this.readState(this.pendingPath);
      const recorded = pending && !await this.marked() ? pending : await this.readState(this.statePath);
      const noRoutes = async (): Promise<ProxyRestartOutcome> => { await onNoRoutes?.(); return { outcome: "no-routes" }; };
      if (!(await withoutExitedServices(recorded?.routes ?? [])).length) return await noRoutes();
      if (proceed && !await proceed()) return { outcome: "cancelled" };
      const stopped = await readFile(this.ownerPath, "utf8").then(parseProxyOwner, () => undefined);
      this.restartSettings = stopped?.ports ?? ports;
      try {
        // A pending journal is settled first; recovering it already starts Caddy.
        const state = await this.read();
        const recovered = await ownerPid();
        if (recovered !== undefined) return { outcome: "started", pid: recovered };
        const live = await withoutExitedServices(state.routes);
        if (!live.length) return await noRoutes();
        await this.apply({ version: 1, routes: live }, false, state.routes);
        const started = await ownerPid();
        if (started === undefined) throw new ProxyError("DEVFN_PROXY_RELOAD_FAILED", "Caddy started but no live DevFn Caddy is recorded.");
        return { outcome: "started", pid: started };
      } finally { this.restartSettings = undefined; }
    });
  }

  public async upsert(routes: readonly Omit<ProxyRoute, "updatedAt">[], instanceId?: string): Promise<ProxyRoute[]> {
    const selectedOwner = instanceId ?? routes[0]?.instanceId;
    if (!selectedOwner || routes.some((route) => route.instanceId !== selectedOwner)) {
      throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "One update must name routes for one instance.");
    }
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    return await withRoutingLock(this.stateDir, async () => await withFileLock(this.lockPath, async () => {
      if (routes.length === 0 && !await this.hasInstanceRoutes(selectedOwner)) { await this.pruneWithoutJournal(); return []; }
      await this.assertProxyShareable();
      if (routes.length) {
        // New routes would reconfigure a Caddy that is running with other ports.
        const effective = await effectiveProxySettings(this.stateDir, this.options.env);
        if (effective.running && effective.requested === undefined) requestedProxySettings(this.options.env);
        if (effective.running && effective.requested && !sameProxySettings(effective.settings, effective.requested)) throw proxySettingsConflict(effective.settings, effective.requested, effective.owner?.pid);
      }
      const state = await this.read();
      const ids = new Set(routes.map((route) => route.id));
      if (ids.size !== routes.length) throw new ProxyError("DEVFN_PROXY_CONFIG_INVALID", "Duplicate route IDs in one update.");
      const others = state.routes.filter((route) => route.instanceId !== selectedOwner);
      if (routes.length === 0 && others.length === state.routes.length) return [];
      const now = new Date().toISOString();
      const fresh = routes.map(({ certificateDigest: _ignored, ...route }) => ({ ...route, updatedAt: now }));
      // A route of a service verified gone owns no ID or hostname, and a
      // selected one is not activated again.
      const { kept, selected } = await survivingRoutes(others, fresh, "A route ID is already owned by another instance.");
      const nextRoutes = [...kept, ...selected];
      // Every explicitly selected route is activated again. Only routes from
      // other instances are exempt from fresh DNS and certificate checks.
      await this.apply({ version: 1, routes: nextRoutes }, false, kept);
      return selected;
    }, { timeoutMs: PROXY_LOCK_TIMEOUT_MS }));
  }

  /**
   * An owner that neither committed nor pending route state names changes no
   * routes: it returns without recovering another owner's journal or touching
   * Caddy, as an empty upsert does, so a route-less lifecycle never depends
   * on Caddy. Every call that changes routes, and routes(), first recovers or
   * rolls back a pending journal, and fails while Caddy cannot confirm it.
   */
  public async removeInstance(instanceId: string): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await withRoutingLock(this.stateDir, async () => await withFileLock(this.lockPath, async () => {
      if (!await this.hasInstanceRoutes(instanceId)) { await this.pruneWithoutJournal(); return; }
      await this.assertProxyShareable();
      const state = await this.read();
      const remaining = state.routes.filter((route) => route.instanceId !== instanceId);
      if (remaining.length === state.routes.length) return;
      await this.apply({ version: 1, routes: await withoutExitedServices(remaining) }, false, state.routes);
    }, { timeoutMs: PROXY_LOCK_TIMEOUT_MS }));
  }

  public async routes(): Promise<ProxyRoute[]> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    return await withRoutingLock(this.stateDir, async () => await withFileLock(this.lockPath, async () => {
      await this.assertProxyShareable();
      return (await this.read()).routes;
    }, { timeoutMs: PROXY_LOCK_TIMEOUT_MS }));
  }
}
