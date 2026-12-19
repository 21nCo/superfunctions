import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import net from "node:net";
import { afterAll } from "vitest";

import { closeListener, loopback, loopbackOccupied, tryListen } from "./proxy-test-listeners.mjs";

const firstPort = 22000;
const blockCount = 1500;

async function httpsDatagramOccupied(port, family, host) {
  const socket = createSocket(family);
  return await new Promise((resolve) => {
    socket.once("error", (error) => {
      socket.close();
      resolve(error.code !== "EADDRNOTAVAIL" && error.code !== "EAFNOSUPPORT");
    });
    socket.bind(port, host, () => socket.close(() => resolve(false)));
  });
}

async function assignProxyPorts() {
  // These blocks are below the usual ephemeral range. Hold each block's first
  // port for the whole test file so no other DevFn test worker chooses it.
  const firstBlock = randomInt(blockCount);
  for (let offset = 0; offset < blockCount; offset += 1) {
    const leasePort = firstPort + ((firstBlock + offset) % blockCount) * 4;
    const lease = net.createServer((socket) => socket.destroy());
    if (!await tryListen(lease, leasePort)) continue;
    lease.unref();
    let assigned = false;
    try {
      const [adminPort, httpPort, httpsPort] = [leasePort + 1, leasePort + 2, leasePort + 3];
      const occupied = await Promise.all([
        ...[adminPort, httpPort, httpsPort].flatMap((port) => [loopbackOccupied(port), loopbackOccupied(port, "::1")]),
        httpsDatagramOccupied(httpsPort, "udp4", loopback),
        httpsDatagramOccupied(httpsPort, "udp6", "::1"),
      ]);
      if (occupied.some(Boolean)) continue;
      Object.assign(process.env, {
        DEVFN_PROXY_ADMIN_PORT: String(adminPort),
        DEVFN_PROXY_HTTP_PORT: String(httpPort),
        DEVFN_PROXY_HTTPS_PORT: String(httpsPort),
      });
      afterAll(async () => await closeListener(lease));
      assigned = true;
      return;
    } finally {
      if (!assigned) await closeListener(lease);
    }
  }
  throw new Error("No free DevFn test proxy port block is available.");
}

await assignProxyPorts();
