import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach } from "vitest";

import { requestedProxySettings, type ProxySettings } from "@devfn/ports";
import { processBirthSignature } from "@devfn/processes";
import { spawnSleeper as spawnTestSleeper } from "../../test-support/child-processes.mjs";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import type { ProxyRoute } from "../src/index.js";

const execFileAsync = promisify(execFile);
export const tempDir = temporaryDirectories(afterEach);

export const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

export const spawnSleeper = () => spawnTestSleeper((cleanup) => cleanups.push(cleanup));

export async function generateSelfSignedCert(host: string, dir: string, authority = false): Promise<{ cert: string; key: string }> {
  const keyPath = path.join(dir, "fixture-key.pem");
  const certPath = path.join(dir, "fixture-cert.pem");
  await execFileAsync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`, ...(authority ? ["-addext", "basicConstraints=critical,CA:TRUE"] : []), "-keyout", keyPath, "-out", certPath],
    { timeout: 10_000 },
  );
  return { cert: await readFile(certPath, "utf8"), key: await readFile(keyPath, "utf8") };
}

export async function startUpstreamServer(body = "from-upstream", host: "127.0.0.1" | "::1" = "127.0.0.1"): Promise<{ port: number }> {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`${body}:${request.url ?? "/"}`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as net.AddressInfo).port };
}

/**
 * Reverse proxy fixture backed by `proxy-routes.json` and a fake Caddy stub on PATH.
 * Routes incoming HTTP/HTTPS requests by Host header to the recorded loopback upstream.
 */
export async function createProxyFixture(hostname = "demo.localhost") {
  const root = tempDir("devfn-attach-fixture-");
  const stateDir = path.join(root, "state");
  const toolsDir = path.join(root, "tools");
  await Promise.all([mkdir(stateDir, { recursive: true }), mkdir(toolsDir, { recursive: true })]);

  const forwardHandler: http.RequestListener = async (req, res) => {
    const rawHost = (req.headers.host ?? "").split(":")[0]!.toLowerCase();
    let routes: ProxyRoute[] = [];
    try {
      routes = (JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8")) as { routes?: ProxyRoute[] }).routes ?? [];
    } catch { /* no routes yet */ }
    const matched = routes.find((route) => route.hostname.toLowerCase() === rawHost);
    if (!matched) {
      res.writeHead(404);
      res.end("unknown host");
      return;
    }
    const upstreamReq = http.request(
      { host: matched.targetHost, port: matched.targetPort, method: req.method, path: req.url, headers: { ...req.headers, host: req.headers.host } },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end("bad gateway");
    });
    req.pipe(upstreamReq);
  };

  const httpServer = http.createServer(forwardHandler);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });
  const httpPort = (httpServer.address() as net.AddressInfo).port;

  const certMaterial = await generateSelfSignedCert(hostname, root);
  const httpsServer = https.createServer(certMaterial, forwardHandler);
  await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    httpsServer.closeAllConnections();
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
  });
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;

  const currentSettings = requestedProxySettings();
  const ports: ProxySettings = { adminPort: currentSettings.adminPort, httpPort, httpsPort };

  const birthSignature = await processBirthSignature(process.pid);
  if (!birthSignature) throw new Error("Fixture process has no birth signature.");
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature, ports }));
  await writeFile(path.join(toolsDir, "caddy"), '#!/bin/sh\ncase "$1" in version|validate|reload) exit 0;; esac\nexit 1\n', { mode: 0o700 });

  const originalPath = process.env.PATH;
  const originalHttp = process.env.DEVFN_PROXY_HTTP_PORT;
  const originalHttps = process.env.DEVFN_PROXY_HTTPS_PORT;
  process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
  process.env.DEVFN_PROXY_HTTP_PORT = String(httpPort);
  process.env.DEVFN_PROXY_HTTPS_PORT = String(httpsPort);
  cleanups.push(async () => {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalHttp === undefined) delete process.env.DEVFN_PROXY_HTTP_PORT; else process.env.DEVFN_PROXY_HTTP_PORT = originalHttp;
    if (originalHttps === undefined) delete process.env.DEVFN_PROXY_HTTPS_PORT; else process.env.DEVFN_PROXY_HTTPS_PORT = originalHttps;
  });

  return { root, stateDir, ports, cert: certMaterial.cert };
}

export async function requestThroughProxy(input: { port: number; host: string; path?: string; tls: boolean; ca?: string }): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const client = input.tls ? https : http;
    const req = client.request(
      {
        host: "127.0.0.1",
        port: input.port,
        path: input.path ?? "/",
        method: "GET",
        headers: { Host: input.host },
        ...(input.tls ? { servername: input.host, ...(input.ca ? { ca: input.ca } : { rejectUnauthorized: false }) } : {}),
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}
