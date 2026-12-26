import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import { CADDY_VERSION, type CaddyPin } from "../src/bundled/provision.js";
import { cleanups, tempDir } from "./attach-fixture.js";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** A home directory of its own: nothing here reads or writes the developer's. */
export async function createHome(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = tempDir("devfn-bundled-home-");
  return { home, env: { HOME: home, PATH: path.join(home, "bin"), DEVFN_FORWARD_ANCHOR_FILE: path.join(home, "pf-anchor") } };
}

/** A release server with one archive of a harmless fake Caddy, and the digests that match it. */
export async function createReleaseServer(): Promise<{ releaseUrl: string; pin: CaddyPin; binary: Buffer; requests: string[]; respond: (status: number, body?: Uint8Array) => void }> {
  const root = tempDir("devfn-bundled-release-");
  const binary = Buffer.from("#!/bin/sh\nexit 0\n");
  await Promise.all([writeFile(path.join(root, "caddy"), binary, { mode: 0o755 }), writeFile(path.join(root, "LICENSE"), "test license\n")]);
  await promisify(execFile)("tar", ["-czf", "release.tar.gz", "LICENSE", "caddy"], { cwd: root, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const archive = await readFile(path.join(root, "release.tar.gz"));
  const requests: string[] = [];
  let answer: { status: number; body: Uint8Array } = { status: 200, body: archive };
  const server = http.createServer((request, response) => { requests.push(request.url!); response.writeHead(answer.status); response.end(answer.body); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  return {
    releaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    pin: { asset: "test", archiveSha256: sha256(archive), binarySha256: sha256(binary) },
    binary, requests,
    respond: (status, body = Buffer.alloc(0)) => { answer = { status, body }; },
  };
}

export const RELEASE_PATH = `/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_test.tar.gz`;

/** A Caddy on this home's PATH. */
export async function installSystemCaddy(home: string): Promise<string> {
  await mkdir(path.join(home, "bin"), { recursive: true });
  const file = path.join(home, "bin", "caddy");
  await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return file;
}
