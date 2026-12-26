import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { requestedProxySettings, type ProxySettings } from "@devfn/ports";
import { processBirthSignature } from "@devfn/processes";

export const CADDY_STUB = "#!/bin/sh\ncase \"$1\" in version|validate|reload) exit 0;; esac\nexit 1\n";
export const SERVER = "import { createServer } from 'node:http'; createServer((_request, response) => response.end('ready')).listen(Number(process.env.DEVFN_PORT_APP), '127.0.0.1');\n";

/** Create the Caddy stand-in and its live owner record in a private fixture directory. */
export async function createProxyStub(prefix: string, ports: ProxySettings = requestedProxySettings()) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const stateDir = path.join(root, "state");
  const toolsDir = path.join(root, "tools");
  const caddy = path.join(toolsDir, "caddy");
  const ownerFile = path.join(stateDir, "proxy-owner.json");
  let birthSignature: string | undefined;
  try {
    await Promise.all([mkdir(stateDir), mkdir(toolsDir)]);
    await writeFile(path.join(root, "server.mjs"), SERVER);
    await writeFile(caddy, CADDY_STUB, { mode: 0o700 });
    birthSignature = await processBirthSignature(process.pid);
    if (!birthSignature) throw new Error("Fixture process has no birth signature.");
    await writeFile(ownerFile, JSON.stringify({ pid: process.pid, birthSignature, ports }));
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  return { root, stateDir, toolsDir, caddy, ownerFile, birthSignature };
}

/** Put the Caddy stand-in on PATH for tests that use the unmodified controller. */
export async function stubbedProxy(prefix: string, ports: ProxySettings = requestedProxySettings()) {
  const stub = await createProxyStub(prefix, ports);
  const originalPath = process.env.PATH;
  process.env.PATH = `${stub.toolsDir}${path.delimiter}${originalPath ?? ""}`;
  const restore = () => { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; };
  return { ...stub, originalPath, restore };
}

/** Point DevFn's proxy port variables at ports; the returned function puts the previous values back. */
export function useProxyPorts(ports: ProxySettings): () => void {
  const names = { DEVFN_PROXY_ADMIN_PORT: ports.adminPort, DEVFN_PROXY_HTTP_PORT: ports.httpPort, DEVFN_PROXY_HTTPS_PORT: ports.httpsPort };
  const previous = Object.fromEntries(Object.keys(names).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(names)) process.env[key] = String(value);
  return () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}
