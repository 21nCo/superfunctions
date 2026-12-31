import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { endianness } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAllocationSupervisor, linuxListener, parseService } from "../dist/supervisor.mjs";

const startTime = 1_800_000_000_000;
const port = 8080;
const initialDeadline = { expiresAt: startTime + 60_000 };
const testOptions = { timeout: 5_000 };

test("verifies the IPv4 listener on a host without an IPv6 table", async () => {
  const address = endianness() === "LE" ? "0100007F" : "7F000001";
  const read = (code) => async (path) => {
    if (path.endsWith("tcp6")) throw Object.assign(new Error("test procfs error"), { code });
    return `0: ${address}:1F90 00000000:0000 0A 0 0 0 0 0 42\n`;
  };
  assert.equal(await linuxListener(port, read("ENOENT")), "42");
  await assert.rejects(linuxListener(port, read("EACCES")), { code: "EACCES" });
});

test("verifies the loopback listener beside another user's listener on a separate address", async () => {
  const littleEndian = endianness() === "LE";
  const loopback = littleEndian ? "0100007F" : "7F000001";
  const separateAddress = littleEndian ? "1500FEA9" : "A9FE0015";
  const allocationUid = process.getuid?.() ?? 0;
  const otherUid = allocationUid === 0 ? 1000 : 0;
  const row = (address, uid, inode) => `0: ${address}:1F90 00000000:0000 0A 0 0 0 ${uid} 0 ${inode}\n`;
  const unrelated = row(separateAddress, otherUid, 41);
  const application = row(loopback, allocationUid, 42);
  const read = (ipv4, ipv6 = "") => async (path) => path.endsWith("tcp6") ? ipv6 : ipv4;

  assert.equal(await linuxListener(port, read(unrelated)), undefined);
  assert.equal(await linuxListener(port, read(unrelated + application)), "42");
  assert.equal(await linuxListener(port, read(application + unrelated)), "42");
  await assert.rejects(linuxListener(port, read(application + row("00000000", otherUid, 43))));
  await assert.rejects(linuxListener(port, read(application + row(separateAddress, allocationUid, 43))));
  await assert.rejects(linuxListener(port, read(application + row(loopback, otherUid, 43))));
  await assert.rejects(linuxListener(port, read(application, row("0".repeat(32), otherUid, 43))));
});

const service = (generation, overrides = {}) => ({
  operationId: `test-operation-${generation}`,
  generation,
  argv: ["test-program", "a space", "&&", ""],
  cwd: ".",
  env: { GREETING: "test-value" },
  port,
  ...overrides,
});

test("uses the RunFn operation ID format for service plans", () => {
  assert.throws(() => parseService(service(1, { operationId: "test:operation" })));
  assert.equal(parseService(service(1, { operationId: "test.operation_1-2" })).operationId, "test.operation_1-2");
});

class FakeSocket extends EventEmitter {
  localAddress = "127.0.0.1";
  remoteAddress = "127.0.0.1";
  remotePort = port;
  readyState = "open";
  connecting = false;
  destroyed = false;
  pipes = [];

  pause() {}
  pipe(target) {
    assert.equal(this.destroyed, false);
    assert.equal(target.destroyed, false);
    this.pipes.push(target);
    return target;
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.readyState = "closed";
    this.emit("close");
  }
}

class FakeChild extends EventEmitter {
  exitCode = null;
  signalCode = null;
  stdout = new PassThrough();
  stderr = new PassThrough();

  constructor(pid) {
    super();
    this.pid = pid;
  }
  finish(code, signal = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

async function until(read, predicate = Boolean) {
  const expires = performance.now() + 2_000;
  while (performance.now() < expires) {
    const value = await read();
    if (predicate(value)) return value;
    await nextTurn();
  }
  assert.fail("The supervisor did not reach the expected state");
}

async function fixture(t) {
  const allocation = await mkdtemp(join(await realpath("/tmp"), "supervisor-test-"));
  const run = join(allocation, "run");
  const src = join(allocation, "src");
  await mkdir(run, { mode: 0o700 });
  await mkdir(src);
  const calls = [];
  const children = [];
  const connections = [];
  const relays = [];
  const timers = new Set();
  const supervisor = {};
  let elapsed = 0;
  let wallOffset = 0;
  let kernelBoot = "test-boot-1";
  let remainingUnitMembers = false;
  let externalListener;
  let proof = async () => true;
  let listenerRead;

  const selectedChild = () => children.find(({ exitCode, signalCode }) => exitCode === null && signalCode === null);
  const write = async (name, value) => {
    const pending = join(run, `${name}.pending`);
    await writeFile(pending, JSON.stringify(value), { mode: 0o600 });
    await rename(pending, join(run, name));
  };
  const read = async name => {
    try { return JSON.parse(await readFile(join(run, name), "utf8")); } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    }
  };
  const consume = createAllocationSupervisor({
    now: () => startTime + elapsed + wallOffset,
    monotonic: () => elapsed,
    timer(callback, ms) {
      const timer = { callback, at: elapsed + ms, ms };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    bootId: async () => kernelBoot,
    unitEmpty: async () => !selectedChild() && !remainingUnitMembers,
    listener: async candidate => {
      assert.equal(candidate, port);
      if (listenerRead) await listenerRead();
      const child = selectedChild();
      return externalListener ?? (child && String(child.pid));
    },
    spawn(argv, cwd, env) {
      calls.push({ type: "spawn", argv, cwd, env });
      const child = new FakeChild(children.length + 100);
      children.push(child);
      return child;
    },
    killGroup(pid) {
      calls.push({ type: "kill", pid });
      assert.equal(selectedChild()?.pid, pid);
      selectedChild().finish(null, "SIGKILL");
    },
    connect(candidate) {
      assert.equal(candidate, port);
      const socket = new FakeSocket();
      connections.push(socket);
      return socket;
    },
    relay(accept) {
      const server = new EventEmitter();
      server.accept = accept;
      server.listen = async path => {
        server.path = path;
        // The fake endpoint is only a file so chmod can exercise its normal path.
        await writeFile(path, "", { mode: 0o600, flag: "wx" });
        server.emit("listening");
      };
      server.close = done => {
        calls.push({ type: "closeRelay", path: server.path });
        void unlink(server.path).then(done, done);
      };
      relays.push(server);
      return server;
    },
  });

  const advance = ms => {
    elapsed += ms;
    for (const timer of [...timers]) {
      if (timer.at > elapsed || !timers.delete(timer)) continue;
      timer.callback();
    }
  };
  const step = async ({ mayFinish = false } = {}) => {
    await until(() => (mayFinish && supervisor.finished) || [...timers].some(timer => timer.ms === 100));
    if (!supervisor.finished) advance(100);
  };
  const begin = () => {
    const controller = new AbortController();
    supervisor.controller = controller;
    supervisor.finished = false;
    supervisor.done = consume(allocation, {
      signal: controller.signal,
      verifyPeer: socket => proof(socket),
    }).finally(() => { supervisor.finished = true; });
    void supervisor.done.catch(() => {});
    return supervisor.done;
  };
  const stop = async () => {
    supervisor.controller?.abort();
    await supervisor.done;
  };
  t.after(async () => {
    remainingUnitMembers = false;
    try { await stop(); } catch { /* A refusal may already have ended the supervisor. */ }
    await rm(allocation, { recursive: true, force: true });
  });
  await write("deadline.json", initialDeadline);
  return {
    allocation, run, src, children, connections, relays, calls,
    begin, stop, step, advance, write, read,
    status: predicate => until(() => read("status.json"), status => status && predicate(status)),
    proof: verify => { proof = verify; },
    boot: id => { kernelBoot = id; },
    members: present => { remainingUnitMembers = present; },
    hostListener: inode => { externalListener = inode; },
    listenerRead: promise => { listenerRead = promise; },
    wall: offset => { wallOffset = offset; },
  };
}

test("reads a complete deadline atomically replaced just after open", testOptions, async t => {
  const f = await fixture(t);
  const deadline = join(f.run, "deadline.json");
  const later = { expiresAt: initialDeadline.expiresAt + 10_000 };
  const open = fs.open;
  let replaced = false;
  const hook = t.mock.method(fs, "open", async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === deadline && !replaced) {
      replaced = true;
      await f.write("deadline.json", later);
      assert.equal((await handle.stat()).nlink, 0);
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    f.begin();
    await f.status(status => status.state === "idle");
    await f.step();
    await until(() => f.read("supervisor.json"), journal => journal?.deadline?.expiresAt === later.expiresAt);
    assert.ok(replaced);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("refuses expired startup and keeps a terminal expiry across restart", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  await f.write("deadline.json", { ...initialDeadline, leaseExpiresAt: startTime });
  await f.begin();
  assert.deepEqual(await f.read("status.json"), { bootId: "test-boot-1", state: "idle" });
  await f.write("deadline.json", { ...initialDeadline, leaseExpiresAt: startTime + 50_000 });
  await f.begin();
  assert.deepEqual(f.calls, []);
  assert.equal((await f.read("supervisor.json")).expired, true);
});

test("revokes a live launch at the sampled lease even if a later poll is stalled", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  await f.write("deadline.json", { ...initialDeadline, leaseExpiresAt: startTime + 500 });
  const done = f.begin();
  await f.status(status => status.state === "running");
  const client = new FakeSocket();
  f.relays[0].accept(client);
  await until(() => client.pipes.length);
  const upstream = client.pipes[0];
  let unblock;
  let readingListener = false;
  const blocked = new Promise(resolve => { unblock = resolve; });
  f.listenerRead(() => {
    readingListener = true;
    return blocked;
  });
  try {
    await f.step();
    await until(() => readingListener);
    f.wall(-1000);
    f.advance(400);
    assert.equal(client.destroyed, true);
    assert.equal(upstream.destroyed, true);
    assert.equal(f.children[0].signalCode, "SIGKILL");
  } finally {
    unblock();
  }
  await done;
  assert.equal((await f.read("status.json")).state, "idle");
});

test("uses direct argv and an explicit environment and refuses an escaping cwd", testOptions, async t => {
  const f = await fixture(t);
  await mkdir(join(f.src, "app"));
  await f.write("service.json", service(1, {
    cwd: "app",
    env: { GREETING: "test-value", HOME: "/outside", TMPDIR: "/outside", HOST: "0.0.0.0", PORT: "1234" },
  }));
  const done = f.begin();
  await f.status(status => status.state === "running");
  assert.deepEqual(f.calls[0], {
    type: "spawn", argv: service(1).argv, cwd: join(f.src, "app"),
    env: {
      GREETING: "test-value", PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: join(f.allocation, "home"), TMPDIR: join(f.allocation, "tmp"), HOST: "127.0.0.1", PORT: String(port),
    },
  });
  await symlink(f.run, join(f.src, "outside"));
  await f.write("service.json", service(2, { cwd: "outside" }));
  await f.step();
  await assert.rejects(done, /Unverifiable allocation state/);
  assert.equal(f.children.length, 1);
  const final = await f.read("status.json");
  assert.equal(final.state, "failed");
  assert.equal(final.socketPath, undefined);
});

test("pipes only the verified connection and revokes pending proof and streams on replacement", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  f.begin();
  const first = await f.status(status => status.state === "running");
  const client = new FakeSocket();
  let resolveProof;
  let verifiedSocket;
  f.proof(socket => {
    verifiedSocket = socket;
    return new Promise(resolve => { resolveProof = resolve; });
  });
  f.relays[0].accept(client);
  await until(() => verifiedSocket);
  assert.deepEqual(client.pipes, []);
  assert.deepEqual(verifiedSocket.pipes, []);
  resolveProof(true);
  await until(() => client.pipes.length);
  assert.deepEqual(client.pipes, [verifiedSocket]);
  assert.deepEqual(verifiedSocket.pipes, [client]);

  const foreign = new FakeSocket();
  f.proof(async () => false);
  f.relays[0].accept(foreign);
  await until(() => foreign.destroyed);
  assert.deepEqual(foreign.pipes, []);
  assert.deepEqual(f.connections.at(-1).pipes, []);

  const pending = new FakeSocket();
  resolveProof = undefined;
  f.proof(() => new Promise(resolve => { resolveProof = resolve; }));
  f.relays[0].accept(pending);
  await until(() => resolveProof);
  const lateProof = resolveProof;
  f.proof(async () => true);
  await f.write("service.json", service(2));
  await f.step();
  const second = await f.status(status => status.state === "running" && status.generation === 2);
  lateProof(true);
  assert.equal(pending.destroyed, true);
  assert.deepEqual(pending.pipes, []);
  assert.equal(client.destroyed, true);
  assert.equal(verifiedSocket.destroyed, true);
  assert.notEqual(second.socketPath, first.socketPath);
  assert.deepEqual(f.calls.map(call => call.type), ["spawn", "closeRelay", "kill", "spawn"]);
  await assert.rejects(readFile(first.socketPath), { code: "ENOENT" });
});

test("leaves the client's queued output to drain after clean upstream closure", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  f.begin();
  await f.status(status => status.state === "running");
  const client = new FakeSocket();
  f.relays[0].accept(client);
  const [upstream] = await until(() => client.pipes, pipes => pipes.length);
  upstream.readableEnded = true;
  upstream.writableFinished = true;
  upstream.destroy();
  assert.equal(client.destroyed, false);
  client.destroy();
});

test("rejects an occupied port before spawn and a surviving unit member before replacement", testOptions, async t => {
  const occupied = await fixture(t);
  occupied.hostListener("test-foreign-listener");
  await occupied.write("service.json", service(1));
  await assert.rejects(occupied.begin(), /Unverifiable allocation state/);
  assert.deepEqual(occupied.calls, []);

  const f = await fixture(t);
  await f.write("service.json", service(1));
  const done = f.begin();
  await f.status(status => status.state === "running");
  f.members(true);
  await f.write("service.json", service(2));
  await f.step();
  await until(() => f.children[0].signalCode);
  // The poll following the child exit waits for the remainder of the cgroup.
  await f.step();
  f.advance(2_000);
  // Final cleanup also checks the cgroup before it can claim idle.
  await f.step();
  f.advance(2_000);
  await assert.rejects(done, /Unverifiable allocation state/);
  assert.equal(f.children.length, 1);
  assert.equal((await f.read("status.json")).state, "failed");
});

test("collects complete lines by stream and retains truncation in the journal", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  f.begin();
  await f.status(status => status.state === "running");
  const { stdout, stderr } = f.children[0];
  const maxLength = 1_048_576;
  const longLine = "x".repeat(maxLength);
  stdout.write("test-");
  stderr.write(Buffer.from([0xe2]));
  await f.step();
  assert.equal(await f.read("logs.json"), undefined);
  stderr.write(Buffer.from([0x82, 0xac, 0x0a]));
  stdout.write("complete\n");
  stdout.write(longLine);
  stdout.end("test-overflow\n\nfinal");
  stderr.end("tail");
  await f.step();
  const expected = [
    ["stderr", "€\n", undefined], ["stdout", "test-complete\n", undefined],
    ["stdout", longLine, true], ["stdout", "\n", undefined],
    ["stdout", "final", undefined], ["stderr", "tail", undefined],
  ];
  const body = ({ records }) => records.map(({ stream, text, truncated }) => [stream, text, truncated]);
  const logs = await until(() => f.read("logs.json"), snapshot => snapshot?.records.length >= expected.length);
  assert.deepEqual(body(logs), expected);
  await f.stop();
  f.begin();
  await f.status(status => status.state === "running");
  f.children.at(-1).stdout.write("after restart\n");
  await f.step();
  const recovered = await until(() => f.read("logs.json"), snapshot => snapshot.nextSequence > logs.nextSequence);
  assert.deepEqual(body(recovered), [...expected, ["stdout", "after restart\n", undefined]]);
});

test("retains cursors, recovers the selected generation with a fresh relay, and refuses rollback", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  f.begin();
  await f.status(status => status.state === "running");
  const old = f.children[0];
  old.stdout.write(("x".repeat(1023) + "\n").repeat(130));
  old.stderr.write("test error\n");
  await f.step();
  const oldLogs = await until(() => f.read("logs.json"));
  assert.equal(oldLogs.records.length, 128);
  assert.equal(oldLogs.records[0].cursor, "v1:4");
  assert.equal(oldLogs.records.at(-1).stream, "stderr");

  await f.write("service.json", service(2));
  await f.step();
  const beforeRestart = await f.status(status => status.generation === 2 && status.state === "running");
  await f.stop();
  f.boot("test-boot-2");
  const resumed = f.begin();
  const recovered = await f.status(status => status.generation === 2 && status.state === "running");
  assert.equal(recovered.bootId, "test-boot-2");
  assert.notEqual(recovered.launchId, beforeRestart.launchId);
  f.children.at(-1).stdout.write("after restart\n");
  await f.step();
  const logs = await until(() => f.read("logs.json"), snapshot => snapshot.nextSequence > oldLogs.nextSequence);
  assert.equal(logs.records.at(-1).cursor, `v1:${oldLogs.nextSequence}`);
  assert.equal(logs.records.at(-1).text, "after restart\n");
  await f.write("service.json", service(1));
  await f.step({ mayFinish: true });
  await assert.rejects(resumed, /Unverifiable allocation state/);
  assert.equal((await f.read("status.json")).state, "failed");
});

test("records child failure and service removal without relaunching a retired generation", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  const done = f.begin();
  await f.status(status => status.state === "running");
  f.children[0].finish(1);
  await f.step();
  await f.status(status => status.state === "failed");
  await f.step();
  assert.equal(f.children.length, 1);
  await unlink(join(f.run, "service.json"));
  await f.step();
  await f.status(status => status.state === "idle");
  await f.write("service.json", service(1));
  await f.step({ mayFinish: true });
  await assert.rejects(done, /Unverifiable allocation state/);
  assert.equal(f.children.length, 1);
});

test("accepts equivalent replay and refuses a reused operation ID for a later generation", testOptions, async t => {
  const f = await fixture(t);
  const first = service(1, { env: { A: "test-a", B: "test-b" } });
  await f.write("service.json", first);
  const done = f.begin();
  const running = await f.status(status => status.state === "running");
  await f.write("service.json", { ...first, env: { B: "test-b", A: "test-a" } });
  await f.step();
  // A second scheduled poll proves the replay finished processing.
  await f.step();
  assert.equal((await f.read("status.json")).launchId, running.launchId);
  assert.equal(f.children.length, 1);

  await f.write("service.json", service(2, { operationId: first.operationId }));
  await f.step({ mayFinish: true });
  await assert.rejects(done, /Unverifiable allocation state/);
  assert.equal(f.children.length, 1);
});

test("closes the relay when a checked deadline becomes unreadable", testOptions, async t => {
  const f = await fixture(t);
  await f.write("service.json", service(1));
  const done = f.begin();
  await f.status(status => status.state === "running");
  await unlink(join(f.run, "deadline.json"));
  await f.step();
  await assert.rejects(done, /Unverifiable allocation state/);
  assert.equal(f.children[0].signalCode, "SIGKILL");
  assert.equal((await f.read("status.json")).socketPath, undefined);
});
