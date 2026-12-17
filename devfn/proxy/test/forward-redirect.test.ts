import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import type { ProxyRoute } from "../src/index.js";
import { renderCaddyfile } from "../src/index.js";

const ENV = "DEVFN_FORWARD_ANCHOR_FILE";
const original = process.env[ENV];
let dir: string | undefined;
afterEach(async () => {
  if (original === undefined) delete process.env[ENV]; else process.env[ENV] = original;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const route = { id: "i:web", instanceId: "i", hostname: "web.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "internal", updatedAt: "now" } as ProxyRoute;
const ports = { httpPort: 8080, httpsPort: 8443 };

it("redirects HTTP to the port clients can reach: 443 while the forward is installed, the listener port otherwise", async () => {
  expect(renderCaddyfile([route], false, ports)).toContain("redir https://{host}:8443{uri} 308");
  dir = await mkdtemp(path.join(tmpdir(), "devfn-forward-redirect-"));
  const anchor = path.join(dir, "anchor");
  await writeFile(anchor, "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8443\n");
  process.env[ENV] = anchor;
  const forwarded = renderCaddyfile([route], false, ports);
  expect(forwarded).toContain("redir https://{host}{uri} 308");
  expect(forwarded).toContain("https_port 8443");
});
