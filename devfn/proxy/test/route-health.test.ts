import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { inspectRouteCertificate, inspectRouteDns, probeRoute, waitForRouteHealth, type RouteProbeInput } from "../src/index.js";

const execFileAsync = promisify(execFile);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

/** A stand-in for DevFn's proxy listener; `handler` decides each answer. */
async function listener(handler: http.RequestListener): Promise<{ port: number; seen: Array<{ host?: string; url?: string; method?: string }> }> {
  const seen: Array<{ host?: string; url?: string; method?: string }> = [];
  const server = http.createServer((request, response) => { seen.push({ host: request.headers.host, url: request.url, method: request.method }); handler(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  return { port: (server.address() as net.AddressInfo).port, seen };
}

const input = (port: number, overrides: Partial<RouteProbeInput> = {}): RouteProbeInput =>
  ({ hostname: "app-test.localhost", tls: "off", path: "/ready", expectedStatus: 200, timeoutMs: 2_000, httpPort: port, httpsPort: 1, ...overrides });

describe("probeRoute", () => {
  it("requests the route's host and path through the listener and accepts only the expected status", async () => {
    const { port, seen } = await listener((_request, response) => { response.writeHead(200); response.end("ok"); });
    expect(await probeRoute(input(port))).toMatchObject({ ok: true, state: "healthy", status: 200 });
    expect(seen).toEqual([{ host: `app-test.localhost:${port}`, url: "/ready", method: "GET" }]);
    expect(await probeRoute(input(port, { expectedStatus: 204 }))).toMatchObject({ ok: false, state: "unexpected-status", status: 200 });
  });

  it("is unhealthy for a wrong status, a refused connection, a hanging endpoint and a redirect, and never follows the redirect", async () => {
    const wrong = await listener((_request, response) => { response.writeHead(404); response.end(); });
    expect(await probeRoute(input(wrong.port))).toMatchObject({ ok: false, state: "unexpected-status", status: 404 });

    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await probeRoute(input(closedPort))).toMatchObject({ ok: false, state: "connection-failed" });

    const hanging = await listener(() => undefined);
    const started = Date.now();
    expect(await probeRoute(input(hanging.port, { timeoutMs: 300 }))).toMatchObject({ ok: false, state: "timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);

    const target = await listener((_request, response) => { response.writeHead(200); response.end(); });
    const redirect = await listener((_request, response) => { response.writeHead(302, { location: `http://127.0.0.1:${target.port}/elsewhere` }); response.end(); });
    expect(await probeRoute(input(redirect.port))).toMatchObject({ ok: false, state: "redirect", status: 302 });
    // A caller that asks for exactly this redirect gets it, still unfollowed.
    expect(await probeRoute(input(redirect.port, { expectedStatus: 302 }))).toMatchObject({ ok: true, state: "healthy", status: 302 });
    expect(target.seen).toEqual([]);
    // Even a redirect to the route itself is no answer from the route.
    expect(await probeRoute(input(redirect.port, { expectedStatus: 200 }))).toMatchObject({ ok: false });
  });

  it("does not satisfy readiness with a healthy upstream: only the listener's answer counts, and the wait ends with the last observation", async () => {
    let installed = false;
    const { port } = await listener((_request, response) => { response.writeHead(installed ? 200 : 404); response.end(); });
    setTimeout(() => { installed = true; }, 400);
    const healthy = await waitForRouteHealth(input(port, { timeoutMs: 3_000 }), { intervalMs: 50 });
    expect(healthy.ok).toBe(true);
    expect(installed).toBe(true);
    installed = false;
    const never = await waitForRouteHealth(input(port, { timeoutMs: 400 }), { intervalMs: 50 });
    expect(never).toMatchObject({ ok: false, state: "unexpected-status", status: 404 });
    const controller = new AbortController();
    controller.abort();
    expect(await waitForRouteHealth(input(port), { signal: controller.signal })).toMatchObject({ ok: false });
  });

  it("keeps the route's last answer when a later probe only runs out of time", async () => {
    let answers = 1;
    const { port, seen } = await listener((_request, response) => { if (answers-- > 0) { response.writeHead(404); response.end(); } });
    const answered = await waitForRouteHealth(input(port, { timeoutMs: 1_000 }), { intervalMs: 50 });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(answered).toMatchObject({ ok: false, state: "unexpected-status", status: 404, message: "Expected HTTP 200 but the route answered 404." });
    // The same holds for the two HTTPS ports of one probe: the first drops the connection, and the second never answers.
    const tcpListener = async (onConnection: (socket: net.Socket) => void) => {
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => { sockets.add(socket); socket.on("error", () => undefined); onConnection(socket); });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      closers.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); });
      return (server.address() as net.AddressInfo).port;
    };
    const dropping = await tcpListener((socket) => socket.destroy());
    const hanging = await tcpListener(() => undefined);
    expect(await waitForRouteHealth(input(0, { tls: "internal", httpsPort: dropping, timeoutMs: 1_000 }), { fallbackHttpsPort: hanging })).toMatchObject({ ok: false, state: "connection-failed" });
    const silent = await listener(() => undefined);
    expect(await waitForRouteHealth(input(silent.port, { timeoutMs: 200 }), { intervalMs: 50 })).toMatchObject({ ok: false, state: "timeout" });
  });
});

/** A self-signed certificate made for the test run; nothing is committed. Undefined where openssl is unavailable. */
async function selfSigned(host: string): Promise<{ cert: string; key: string } | undefined> {
  const directory = await mkdtemp(path.join(tmpdir(), "devfn-route-cert-"));
  closers.push(async () => { await rm(directory, { recursive: true, force: true }); });
  try {
    await execFileAsync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${host}`,
      "-addext", `subjectAltName=DNS:${host}`, "-keyout", path.join(directory, "k.pem"), "-out", path.join(directory, "c.pem")], { timeout: 10_000 });
    return { cert: await readFile(path.join(directory, "c.pem"), "utf8"), key: await readFile(path.join(directory, "k.pem"), "utf8") };
  } catch { return undefined; }
}

async function tlsListener(material: { cert: string; key: string }): Promise<number> {
  const server = https.createServer(material, (_request, response) => { response.writeHead(200); response.end(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  return (server.address() as net.AddressInfo).port;
}

describe("TLS routes", () => {
  it("never reports healthy for a certificate this client does not trust, and inspects without trusting", async () => {
    const material = await selfSigned("app-test.localhost");
    if (!material) return;
    const port = await tlsListener(material);
    expect(await probeRoute(input(0, { tls: "internal", httpsPort: port }))).toMatchObject({ ok: false, state: "tls-untrusted" });
    expect(await inspectRouteCertificate("app-test.localhost", port)).toMatchObject({ state: "untrusted" });
    expect(await inspectRouteCertificate("other-test.localhost", port)).toMatchObject({ state: "hostname-mismatch" });
  });

  it("reports an inactive route's certificate as unavailable with the reason", async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await inspectRouteCertificate("app-test.localhost", port, 500)).toMatchObject({ state: "unavailable", message: expect.stringContaining("not active") });
  });
});

describe("inspectRouteDns", () => {
  const answering = (...addresses: string[]) => (async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))) as never;
  const failing = (code: string) => (async () => { throw Object.assign(new Error(code), { code }); }) as never;

  it("tells loopback, unresolved, mixed, non-loopback and unavailable answers apart", async () => {
    expect(await inspectRouteDns("a.test", answering("127.0.0.1"))).toMatchObject({ state: "loopback", addresses: ["127.0.0.1"] });
    expect(await inspectRouteDns("a.test", failing("ENOTFOUND"))).toMatchObject({ state: "unresolved" });
    expect(await inspectRouteDns("a.test", answering("127.0.0.1", "203.0.113.7"))).toMatchObject({ state: "mixed" });
    expect(await inspectRouteDns("a.test", answering("203.0.113.7"))).toMatchObject({ state: "non-loopback" });
    expect(await inspectRouteDns("a.test", failing("ESERVFAIL"))).toMatchObject({ state: "unavailable", message: expect.stringContaining("ESERVFAIL") });
    expect(await inspectRouteDns("a.test", (() => new Promise(() => undefined)) as never, 50)).toMatchObject({ state: "unavailable" });
  });
});
