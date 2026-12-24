import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";

import { effectiveProxySettings, scanListenerState, type ListenerScanResult } from "@devfn/ports";

import { ipv6LoopbackAvailable, loopback as isLoopbackAddress } from "./domains.js";

/** What a probe through the proxy observed. Only "healthy" counts as ready. */
export type RouteProbeState = "healthy" | "unexpected-status" | "redirect" | "connection-failed" | "timeout" | "tls-untrusted" | "tls-hostname";

export interface RouteProbeResult { ok: boolean; state: RouteProbeState; message: string; status?: number }

export interface RouteProbeInput {
  hostname: string;
  tls: "off" | "internal" | "certificate";
  /** The complete request path as the proxy serves it (the route's own path joined with the check path). */
  path: string;
  /** Exact HTTP status required; when omitted, any non-gateway-error HTTP status (not 502/503/504 and >= 100) counts as healthy. */
  expectedStatus?: number;
  /** Verify the TLS certificate against the client's trust store (defaults to `true`). */
  rejectUnauthorized?: boolean;
  timeoutMs: number;
  httpPort: number;
  httpsPort: number;
}

const LOOPBACK = "127.0.0.1";

const UNTRUSTED_CODES = new Set(["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_UNTRUSTED", "CERT_REVOKED", "HOSTNAME_MISMATCH"]);

const fail = (state: Exclude<RouteProbeState, "healthy">, message: string, status?: number): RouteProbeResult => ({ ok: false, state, message, ...(status === undefined ? {} : { status }) });

/**
 * One request to a route through DevFn's own proxy listener: it connects to the
 * loopback listener, names the route's host in the Host header and TLS server
 * name, verifies the certificate in the client's trust context (unless
 * `rejectUnauthorized: false` is requested, e.g. for DevFn's untrusted internal
 * CA), never follows a redirect, and reads no body. The upstream is never
 * contacted directly, so a healthy upstream behind a missing or failing route
 * is not healthy.
 */
export async function probeRoute(input: RouteProbeInput, options: { signal?: AbortSignal } = {}): Promise<RouteProbeResult> {
  const timeoutMs = Math.max(1, input.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const secure = input.tls !== "off";
  const port = secure ? input.httpsPort : input.httpPort;
  const defaultPort = secure ? 443 : 80;
  const rejectUnauthorized = input.rejectUnauthorized ?? true;
  return await new Promise<RouteProbeResult>((resolve) => {
    let settled = false;
    const finish = (result: RouteProbeResult) => { if (settled) return; settled = true; clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); request.destroy(); resolve(result); };
    const onAbort = () => finish(fail("timeout", "The check was cancelled."));
    const timer = setTimeout(() => finish(fail("timeout", `No response within ${timeoutMs} ms.`)), timeoutMs);
    const requestOptions = { host: LOOPBACK, port, method: "GET", path: input.path, agent: false as const,
      headers: { Host: port === defaultPort ? input.hostname : `${input.hostname}:${port}`, Accept: "*/*", Connection: "close" } };
    const onResponse = (response: http.IncomingMessage) => {
      response.resume();
      const status = response.statusCode ?? 0;
      // An answer that arrives after the deadline, ahead of the timer callback, is not in time.
      if (Date.now() > deadline) { finish(fail("timeout", `No response within ${timeoutMs} ms.`)); return; }
      if (input.expectedStatus === undefined) {
        if (status >= 100 && status !== 502 && status !== 503 && status !== 504) finish({ ok: true, state: "healthy", message: `HTTP ${status}`, status });
        else finish(fail("unexpected-status", `Proxy returned HTTP ${status} for ${input.hostname}.`, status));
        return;
      }
      if (status === input.expectedStatus) finish({ ok: true, state: "healthy", message: `HTTP ${status}`, status });
      else if (status >= 300 && status <= 399) finish(fail("redirect", `The route answered with redirect ${status}; redirects are not followed.`, status));
      else finish(fail("unexpected-status", `Expected HTTP ${input.expectedStatus} but the route answered ${status}.`, status));
    };
    const request = secure
      ? https.request({ ...requestOptions, servername: input.hostname, rejectUnauthorized }, onResponse)
      : http.request(requestOptions, onResponse);
    request.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ERR_TLS_CERT_ALTNAME_INVALID") finish(fail("tls-hostname", `The certificate does not name ${input.hostname}.`));
      else if (error.code && UNTRUSTED_CODES.has(error.code)) finish(fail("tls-untrusted", `The certificate is not trusted by this client (${error.code}).`));
      else finish(fail("connection-failed", `Could not reach the proxy listener on ${LOOPBACK}:${port} (${error.code ?? error.message}).`));
    });
    if (options.signal?.aborted) onAbort(); else options.signal?.addEventListener("abort", onAbort, { once: true });
    request.end();
  });
}

const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (ms <= 0 || signal?.aborted) { resolve(); return; }
  const onAbort = () => { clearTimeout(timer); resolve(); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
});

/** A probe that only ran out of time says nothing about the route, so it does not replace an earlier definite answer. */
const latestAnswer = (earlier: RouteProbeResult, later: RouteProbeResult) => later.state === "timeout" && earlier.state !== "timeout" ? earlier : later;

/** Probe primary and fallback HTTPS ports concurrently, returning as soon as either succeeds and cancelling the other. */
async function probeRouteWithFallback(
  input: RouteProbeInput,
  fallbackHttpsPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RouteProbeResult> {
  const primaryAbort = new AbortController();
  const fallbackAbort = new AbortController();
  const onParentAbort = () => { primaryAbort.abort(); fallbackAbort.abort(); };
  if (signal?.aborted) onParentAbort();
  else signal?.addEventListener("abort", onParentAbort, { once: true });

  return await new Promise<RouteProbeResult>((resolve) => {
    let settled = false;
    let remainingCount = 2;
    let lastFailure: RouteProbeResult = fail("timeout", "The route was not probed.");
    const finish = (result: RouteProbeResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onParentAbort);
      primaryAbort.abort();
      fallbackAbort.abort();
      resolve(result);
    };
    const onCandidate = (result: RouteProbeResult) => {
      if (result.ok) { finish(result); return; }
      lastFailure = latestAnswer(lastFailure, result);
      remainingCount -= 1;
      if (remainingCount === 0) finish(lastFailure);
    };
    void probeRoute({ ...input, timeoutMs }, { signal: primaryAbort.signal }).then(onCandidate);
    void probeRoute({ ...input, httpsPort: fallbackHttpsPort, timeoutMs }, { signal: fallbackAbort.signal }).then(onCandidate);
  });
}

/**
 * Probe until healthy or until the wait ends; the result is the last observation, except that a timeout does not replace a
 * definite answer. A cancelled wait returns the last observation too.
 */
export async function waitForRouteHealth(
  input: RouteProbeInput,
  options: { signal?: AbortSignal; intervalMs?: number; fallbackHttpsPort?: number } = {},
): Promise<RouteProbeResult> {
  const deadline = Date.now() + input.timeoutMs;
  let last: RouteProbeResult = fail("timeout", "The route was not probed.");
  const hasFallback = input.tls !== "off" && options.fallbackHttpsPort !== undefined && options.fallbackHttpsPort !== input.httpsPort;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || options.signal?.aborted) return last;
    const result = hasFallback
      ? await probeRouteWithFallback(input, options.fallbackHttpsPort!, remaining, options.signal)
      : await probeRoute({ ...input, timeoutMs: remaining }, { signal: options.signal });
    last = latestAnswer(last, result);
    if (last.ok || options.signal?.aborted) return last;
    await delay(Math.min(options.intervalMs ?? 250, Math.max(0, deadline - Date.now())), options.signal);
  }
}

export interface RouteDnsDiagnostic { state: "loopback" | "unresolved" | "mixed" | "non-loopback" | "unavailable"; addresses: string[]; message: string }

/** Read-only name resolution of a route host: all-loopback, unresolved, a mix of loopback and other addresses, or none loopback. */
export async function inspectRouteDns(hostname: string, resolve: typeof lookup = lookup, timeoutMs = 3_000): Promise<RouteDnsDiagnostic> {
  let timer: NodeJS.Timeout | undefined;
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await Promise.race([resolve(hostname, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("DNS lookup timed out."), { code: "ETIMEOUT" })), timeoutMs); })]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return { state: "unresolved", addresses: [], message: `${hostname} does not resolve.` };
    return { state: "unavailable", addresses: [], message: `${hostname} could not be resolved (${code ?? (error instanceof Error ? error.message : String(error))}).` };
  } finally { if (timer) clearTimeout(timer); }
  const addresses = answers.map((answer) => answer.address);
  const loopback = addresses.filter(isLoopbackAddress);
  if (!addresses.length) return { state: "unresolved", addresses, message: `${hostname} does not resolve.` };
  if (loopback.length === addresses.length) {
    if (addresses.some((address) => net.isIP(address) === 6) && !await ipv6LoopbackAvailable()) return { state: "mixed", addresses, message: `${hostname} resolves to an IPv6 loopback address that this machine's Caddy cannot bind.` };
    return { state: "loopback", addresses, message: `${hostname} resolves to loopback (${addresses.join(", ")}).` };
  }
  if (loopback.length) return { state: "mixed", addresses, message: `${hostname} resolves to both loopback and other addresses (${addresses.join(", ")}).` };
  return { state: "non-loopback", addresses, message: `${hostname} resolves only to non-loopback addresses (${addresses.join(", ")}).` };
}

export interface RouteCertificateDiagnostic { state: "valid" | "untrusted" | "hostname-mismatch" | "expired" | "unavailable"; message: string }

/**
 * Read-only certificate inspection: a TLS handshake with the proxy's HTTPS
 * listener, naming the route's host, reports hostname identity, validity and
 * whether this client trusts the chain. A route that is not active cannot be
 * inspected and is reported as unavailable with the reason.
 */
export async function inspectRouteCertificate(hostname: string, httpsPort: number, timeoutMs = 3_000): Promise<RouteCertificateDiagnostic> {
  return await new Promise<RouteCertificateDiagnostic>((resolve) => {
    let done = false;
    const finish = (result: RouteCertificateDiagnostic) => { if (done) return; done = true; socket.destroy(); resolve(result); };
    const socket = tls.connect({ host: LOOPBACK, port: httpsPort, servername: hostname, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const certificate = socket.getPeerCertificate();
      if (!certificate || !Object.keys(certificate).length) { finish({ state: "unavailable", message: `The proxy presented no certificate for ${hostname}.` }); return; }
      if (Date.parse(certificate.valid_to) <= Date.now() || Date.parse(certificate.valid_from) > Date.now()) { finish({ state: "expired", message: `The certificate for ${hostname} is not currently valid.` }); return; }
      if (tls.checkServerIdentity(hostname, certificate)) { finish({ state: "hostname-mismatch", message: `The certificate served for ${hostname} does not name it.` }); return; }
      if (!socket.authorized) { finish({ state: "untrusted", message: `The certificate for ${hostname} is not trusted by this client (${String(socket.authorizationError)}).` }); return; }
      finish({ state: "valid", message: `The certificate for ${hostname} is valid and trusted by this client.` });
    });
    socket.once("timeout", () => finish({ state: "unavailable", message: `No TLS handshake with ${LOOPBACK}:${httpsPort} within ${timeoutMs} ms.` }));
    socket.once("error", (error: NodeJS.ErrnoException) => finish({ state: "unavailable", message: `No TLS handshake with ${LOOPBACK}:${httpsPort} (${error.code ?? error.message}); the route is probably not active.` }));
  });
}

export interface ProxyListenerState { port: number; state: "owned" | "free" | "foreign" | "unverifiable"; pid?: number }

/** Who holds the proxy's HTTPS listener port, read-only: DevFn's own Caddy, nobody, another process, or a holder that inspection cannot identify. */
export async function proxyHttpsListenerState(stateDir: string, scan?: ListenerScanResult): Promise<ProxyListenerState> {
  const { settings, owner, running } = await effectiveProxySettings(stateDir);
  const result = scan ?? await scanListenerState(false);
  const holders = result.listeners.filter((listener) => listener.protocol === "tcp" && listener.port === settings.httpsPort);
  const port = settings.httpsPort;
  if (holders.length) {
    const foreign = holders.find((listener) => !running || listener.pid !== owner?.pid);
    return foreign ? { port, state: "foreign", ...(foreign.pid === undefined ? {} : { pid: foreign.pid }) } : { port, state: "owned", ...(owner ? { pid: owner.pid } : {}) };
  }
  // Passive evidence only: binding the port to test it could take it from a concurrent activation.
  return { port, state: result.inspection.tcp ? "free" : "unverifiable" };
}
