import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { openSshForward } from "../dist/forward.mjs";

const relay = `
  process.on("SIGTERM", () => process.exit(255));
  process.stdout.write("connected");
  setInterval(() => {}, 1000);
`;

test("classifies a caller's abort while opening the local forward", { timeout: 5_000 }, async () => {
  const abort = new AbortController();
  const opening = openSshForward({ open() { assert.fail("unexpected relay"); } }, "/private/test-service.sock", abort.signal);
  abort.abort();
  await assert.rejects(opening, { code: "ABORTED" });
});

test("returns a reply after the client half-closes, like the supervisor relay", { timeout: 5_000 }, async () => {
  let finished;
  const forward = await openSshForward({
    open() {
      const child = spawn(process.execPath, ["-e", `
        process.stdin.resume();
        process.stdin.once("end", () => process.stdout.end("test reply"));
      `]);
      finished = once(child, "close");
      return child;
    },
  }, "/private/test-service.sock");
  try {
    const socket = connect(forward.port, forward.host);
    const response = text(socket);
    socket.end("test request");
    assert.equal(await response, "test reply");
  } finally {
    await forward.close();
    await finished;
  }
});

test("accepts the client's remaining input after the service ends its output", { timeout: 5_000 }, async () => {
  const folder = await mkdtemp("/tmp/runfn-forward-");
  const endpoint = join(folder, "service.sock");
  const server = createServer({ allowHalfOpen: true });
  const received = once(server, "connection").then(([socket]) => {
    socket.setTimeout(2_000, () => socket.destroy(new Error("service did not receive EOF")));
    socket.end("test reply");
    return text(socket);
  });
  void received.catch(() => {});
  server.listen(endpoint);
  await once(server, "listening");
  let childClosed;
  const forward = await openSshForward({ open(args) {
    const child = spawn(process.execPath, args.slice(1));
    childClosed = once(child, "close");
    return child;
  } }, endpoint);
  const client = connect({ port: forward.port, host: forward.host, allowHalfOpen: true, signal: AbortSignal.timeout(2_000) });
  try {
    const response = [];
    client.on("data", chunk => response.push(chunk));
    await once(client, "end");
    assert.equal(Buffer.concat(response).toString(), "test reply");
    assert.equal(client.writableEnded, false);
    client.end("test request");
    assert.equal(await received, "test request");
  } finally {
    client.destroy();
    await forward.close();
    await childClosed;
    await new Promise(resolve => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  }
});

test("local cancellation leaves other forwarded requests open, but unexpected SSH termination closes the forward", { timeout: 5_000 }, async () => {
  const children = [];
  const forward = await openSshForward({
    open() {
      const child = spawn(process.execPath, ["-e", relay]);
      children.push(child);
      return child;
    },
  }, "/private/test-service.sock");
  try {
    const socket = connect(forward.port, forward.host);
    assert.equal(String((await once(socket, "data"))[0]), "connected");

    const cancelled = once(children[0], "close");
    socket.resetAndDestroy();
    assert.deepEqual(await cancelled, [255, null]);

    const next = connect(forward.port, forward.host);
    assert.equal(String((await once(next, "data"))[0]), "connected");
    const upstreamClosed = once(next, "close");
    children[1].kill("SIGTERM");
    await forward.closed;
    await upstreamClosed;
  } finally {
    await forward.close();
  }
});

test("a relay reset closes just its own forwarded connection", { timeout: 5_000 }, async () => {
  const children = [];
  const exits = [];
  const sockets = [];
  const forward = await openSshForward({
    open() {
      const program = children.length === 1 ? relay.replace("process.exit(255)", "process.exit(3)") : relay;
      const child = spawn(process.execPath, ["-e", program]);
      children.push(child);
      exits.push(once(child, "close"));
      return child;
    },
  }, "/private/test-service.sock");
  const connectForward = async () => {
    const socket = connect(forward.port, forward.host);
    sockets.push(socket);
    assert.equal(String((await once(socket, "data"))[0]), "connected");
    return socket;
  };
  try {
    const survivor = await connectForward();
    const broken = await connectForward();
    const closed = once(broken, "close");
    children[1].kill("SIGTERM");
    await closed;
    assert.equal(survivor.destroyed, false);
    await connectForward();
  } finally {
    for (const socket of sockets) socket.destroy();
    await forward.close();
    await Promise.all(exits);
  }
});
