import net from "node:net";
import { expect, it } from "vitest";

import { closeListener, tryListen } from "../../test-support/proxy-test-listeners.mjs";

it("leaves an existing wildcard listener in place when guarding a loopback port", async () => {
  const existing = net.createServer((socket) => socket.destroy());
  const stub = net.createServer();
  await new Promise<void>((resolve, reject) => {
    existing.once("error", reject);
    existing.listen(0, "0.0.0.0", resolve);
  });
  try {
    const { port } = existing.address() as net.AddressInfo;
    expect(await tryListen(stub, port)).toBe(false);
  } finally {
    if (stub.listening) await closeListener(stub);
    await closeListener(existing);
  }
});
