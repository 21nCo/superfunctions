import { createServer, type Socket } from "node:net";
import { RunFnError } from "@runfn/core";
import type { SshConnection } from "./connection.mts";

export interface SshForward {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

// The socket path is unique to the supervised launch and stays in a private directory.
// A later launch always gets a new endpoint, even if it reuses the same HTTP port.
const connectionReset = 3;
const relay = `
const net = require("node:net");
const upstream = net.connect({ path: process.argv[1], allowHalfOpen: true });
let connected = false;
upstream.once("connect", () => { connected = true; });
upstream.once("error", (error) => {
  const endpointLost = !connected && (error.code === "ENOENT" || error.code === "ECONNREFUSED");
  process.exit(endpointLost ? 1 : ${connectionReset});
});
process.stdout.once("error", () => upstream.destroy());
upstream.pipe(process.stdout, { end: false });
upstream.once("end", () => { process.stdout.end(); process.stderr.end(); });
process.stdin.pipe(upstream);
`;

export async function openSshForward(
  connection: SshConnection,
  endpoint: string,
  signal?: AbortSignal,
): Promise<SshForward> {
  if (signal?.aborted) throw new RunFnError("ABORTED");
  if (!endpoint.startsWith("/") || endpoint.includes("\0")) {
    throw new TypeError("The supervisor must provide an absolute socket path");
  }
  const sockets = new Set<Socket>();
  let finish: () => void;
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let child;
    try {
      child = connection.open(["node", "-e", relay, endpoint]);
    } catch {
      void close();
      return;
    }
    child.stderr.resume();
    let cancelled = false;
    let upstreamEnded = false;
    child.stdout.once("end", () => { upstreamEnded = true; socket.end(); });
    child.once("error", () => { if (!cancelled) void close(); });
    child.once("close", (code) => {
      if (cancelled) return;
      if (code === connectionReset) socket.destroy();
      else if (code === 0) socket.end();
      else void close();
    });
    // A broken stdin pipe can precede the SSH exit. Let that exit report any loss.
    child.stdin.on("error", () => {});
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      child.stdin.end();
      if (!upstreamEnded && child.exitCode === null && child.signalCode === null) {
        // OpenSSH can report SIGTERM as exit 255. Ignore it only when we cancelled this request.
        cancelled = true;
        child.kill();
      }
    });
    socket.pipe(child.stdin);
    child.stdout.pipe(socket, { end: false });
  });
  let closing = false;
  const close = () => {
    if (closing) return closed;
    closing = true;
    signal?.removeEventListener("abort", abort);
    server.close(() => finish());
    for (const socket of sockets) socket.destroy();
    return closed;
  };
  const abort = () => { void close(); };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    server.on("error", abort);
    signal?.addEventListener("abort", abort, { once: true });
    signal?.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not bind the private forward");
    }
    return { host: "127.0.0.1", port: address.port, close, closed };
  } catch (error) {
    await close();
    if (signal?.aborted) throw new RunFnError("ABORTED");
    throw error;
  }
}
