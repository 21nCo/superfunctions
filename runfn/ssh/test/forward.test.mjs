import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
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
