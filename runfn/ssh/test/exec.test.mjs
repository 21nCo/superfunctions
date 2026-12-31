import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runfn } from "@runfn/core";
import { packFolder } from "@runfn/core/archive";
import { ssh } from "../dist/folder.mjs";

test("diagnoses SSH setup failures without exposing the remote reply", {
  skip: process.platform === "win32" && "The made-up SSH executable is a script",
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "runfn-prerequisite-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sshPath = join(directory, "ssh");
  const target = {
    mode: "folder", isolation: "none", host: "localhost", port: 4337, user: "test-user",
    hostKey: "test-known-hosts", identity: { file: "/test-identity" }, sshPath,
  };
  const probeFailures = [
    ["HOST_CGROUP_V2", "The SSH host requires cgroup v2."],
    ["HOST_LINGER", "The SSH login requires lingering to be enabled."],
    ["HOST_USER_MANAGER", "The SSH host's systemd user manager is not running or is unavailable."],
    ["HOST_FLOCK", "The SSH host requires flock on the SSH login's PATH."],
    ["test-unknown-remote-text", "The RunFn operation is not supported."],
  ].map(([diagnostic, message]) => ({ diagnostic, message, code: "UNSUPPORTED" }));
  const nodeMessage = "The SSH host requires Node.js 20.19 or later on the SSH login's PATH.";
  const uploadFailures = [
    { exit: 33, code: "UNSUPPORTED", message: nodeMessage },
    { exit: 127, code: "UNSUPPORTED", message: nodeMessage },
    { exit: 34, code: "UNSUPPORTED", message: "The SSH host requires a dedicated non-root Linux login with systemd-safe paths." },
    { exit: 1, code: "PROVIDER_UNAVAILABLE", message: "The SSH host could not prepare the RunFn helper." },
    { exit: 255, stderr: "ssh: connect to host localhost port 4337: Connection refused\n",
      code: "PROVIDER_UNAVAILABLE", message: "SSH at localhost:4337 refused the connection." },
    { exit: 255, stderr: "ssh: connect to host localhost port 4337: Connection timed out\n",
      code: "PROVIDER_UNAVAILABLE", message: "SSH at localhost:4337 did not answer in time." },
  ];
  for (const { code, message, diagnostic, exit, stderr = "" } of [...probeFailures, ...uploadFailures]) {
    await writeFile(sshPath, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const command = args.at(-1);
if (args[0] === "-V") process.stderr.write("OpenSSH_9.0");
else if (!args.includes("-O")) {
  fs.readFileSync(0);
  if (command.startsWith("'node' '-e' ")) {
    if (${JSON.stringify(exit)} !== undefined) {
      process.stderr.write(${JSON.stringify(stderr)} + "test raw remote output");
      process.exit(${JSON.stringify(exit)});
    }
    process.stdout.write("/test-home/.runfn-tools/" + command.match(/'([a-f0-9]{64})'$/)[1] + ".mjs");
  } else {
    process.stdout.write(JSON.stringify({
      ok: false, code: "UNSUPPORTED", mayHaveRun: false, providerCode: ${JSON.stringify(diagnostic)},
      message: "test raw remote output",
    }));
  }
}
`, { mode: 0o700 });
    await assert.rejects(ssh(target), { code, message });
  }
});

test("SSH reports a lost start as unknown and cancels only a confirmed command", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "runfn-command-test-"));
  const trace = join(directory, "command.json");
  const path = process.env.PATH;
  let adapter;
  t.after(async () => {
    await adapter?.close();
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, "ssh"), `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const command = argv.at(-1);
const trace = ${JSON.stringify(trace)};
const workspace = ${JSON.stringify(join(directory, "workspace.txt"))};
function publishMarker(path, contents = "") {
  // The test polls for the final path before aborting the SSH process.
  fs.writeFileSync(path + ".tmp", contents);
  fs.renameSync(path + ".tmp", path);
}
if (argv[0] === "-V") process.stderr.write("OpenSSH_9.0");
else if (argv.includes("-O")) process.exit(0);
else if (command.startsWith("'node' '-e' ")) {
  fs.readFileSync(0);
  process.stdout.write("/test-home/.runfn-tools/" + command.match(/'([a-f0-9]{64})'$/)[1] + ".mjs");
} else if (command.endsWith("'probe'")) {
  process.stdout.write(JSON.stringify({ ok: true, value: { ready: true, maxLifeMs: 60000 } }));
} else if (command.endsWith("'get'")) {
  const { id } = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify({ ok: true, value: { id, expiresAt: Date.now() + 60000 } }));
} else if (command.endsWith("'stop'")) {
  fs.unlinkSync(workspace);
  process.stdout.write('{"ok":true}');
} else if (command.endsWith("'workspaceApply'")) {
  const { options } = JSON.parse(fs.readFileSync(0, "utf8"));
  if (options.operationId === "test-disconnected") process.exit(255);
  if (options.operationId === "test-invalid-reply") {
    process.stdout.write('{"ok":"true","value":1}');
  } else if (options.operationId === "test-refusal") {
    process.stdout.write('{"ok":false,"code":"INVALID_INPUT","mayHaveRun":false}');
  } else if (options.operationId === "test-reply-before-abort") {
    process.on("SIGTERM", () => process.exit(0));
    process.stdout.write('{"ok":true,"value":1}', () => publishMarker(trace + ".answered"));
    setInterval(() => {}, 1000);
  } else setInterval(() => {}, 1000);
} else if (command.endsWith("'status'")) {
  const { id } = JSON.parse(fs.readFileSync(0, "utf8"));
  if (id === "test-live-forward") process.stdout.write(JSON.stringify({ ok: true, value: {
    state: "running", port: 8080, socketPath: "/test-home/.runfn/" + id + "/run/s-" + "a".repeat(22),
  } }));
  else setInterval(() => {}, 1000);
} else if (command.endsWith("'logs'")) {
  const { id } = JSON.parse(fs.readFileSync(0, "utf8"));
  if (id === "test-pending-logs") setInterval(() => {}, 1000);
  else process.stdout.write(JSON.stringify({ ok: true, value: {
    records: [{ cursor: "v1:0", text: "test log", timestamp: 1, stream: "stdout" }],
  } }));
} else if (command.endsWith("'exec'")) {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  if (input.command === "test-lost") process.exit(255);
  publishMarker(trace, JSON.stringify(input));
  if (input.command !== "test-before-start") process.stdout.write('{"type":"start"}\\n');
  setInterval(() => {}, 1000);
} else if (command.includes("'cancelCommand'")) {
  const input = JSON.parse(fs.readFileSync(trace, "utf8"));
  const nonce = input.nonce;
  if (!/^[a-f0-9]{24}$/.test(nonce) || !command.endsWith("'" + input.id + "' '" + nonce + "'")) process.exit(1);
  const stopped = ["test-stop", "test-slow-stop", "test-before-start"].includes(input.command);
  const reply = () => process.stdout.write(JSON.stringify({ ok: true, value: { stopped } }));
  // The command ignores TERM for 750 ms plus 300 ms for each leg of the connection.
  if (input.command === "test-slow-stop") setTimeout(reply, 1350);
  else reply();
} else if (command.includes("'archiveUpload'")) {
  if (command.includes("'test-lost-upload'")) {
    fs.readFileSync(0);
    process.exit(255);
  }
  process.stdin.once("data", () => { process.stdin.pause(); publishMarker(trace + ".upload"); });
  setInterval(() => {}, 1000);
} else if (command.includes("'transfer'")) {
  if (command.includes("'test-busy'")) {
    process.stderr.write("RUNFN_FILE_ERROR PROVIDER_BUSY\\n");
    process.exitCode = 1;
  } else if (command.includes("'test-lost-upload'")) {
    fs.readFileSync(0);
    process.exit(255);
  } else process.stdin.once("data", () => setTimeout(() => process.exit(255), 100));
} else process.exit(1);
`, { mode: 0o700 });
  process.env.PATH = `${directory}:${path}`;
  adapter = await ssh({
    mode: "folder", isolation: "none", host: "localhost", user: "test-user",
    hostKey: "test-known-hosts", identity: { file: "/test-identity" },
  });
  const id = "test-machine";
  await assert.rejects(adapter.exec(id, {
    command: "test-lost", timeoutMs: 1000, signal: new AbortController().signal,
  }), { code: "RESULT_UNKNOWN", mayHaveRun: true });
  await assert.rejects(adapter.exec(id, {
    command: "test-stop", timeoutMs: 1000, signal: AbortSignal.abort(),
  }), { code: "ABORTED", mayHaveRun: false });
  const execute = (command) => {
    const abort = new AbortController();
    return adapter.exec(id, { command, timeoutMs: 1000, signal: abort.signal, onStart: () => abort.abort() });
  };
  assert.deepEqual(await execute("test-stop"), { exitCode: 143 });
  await assert.rejects(execute("test-unconfirmed"), { code: "ABORTED", mayHaveRun: true });

  await t.test("keeps workspace files when command cancellation needs a forced stop and slow round trip", async () => {
    const workspace = join(directory, "workspace.txt");
    await writeFile(workspace, "test workspace edit");
    const { machines } = runfn({ providers: [adapter] });
    const machine = await machines.attach({ provider: adapter.name, id });
    const abort = new AbortController();
    const result = await machine.exec("test-slow-stop", {
      timeoutMs: 5000, signal: abort.signal, onStart: () => abort.abort(),
    });
    assert.equal(result.reason, "aborted");
    assert.equal(await readFile(workspace, "utf8"), "test workspace edit");
  });

  await t.test("keeps workspace files when a dispatched command is cancelled before its start frame", async () => {
    const workspace = join(directory, "workspace.txt");
    await writeFile(workspace, "test workspace edit");
    await rm(trace);
    const { machines } = runfn({ providers: [adapter] });
    const machine = await machines.attach({ provider: adapter.name, id });
    const abort = new AbortController();
    const result = machine.exec("test-before-start", { timeoutMs: 5_000, signal: abort.signal });
    try {
      const wait = AbortSignal.timeout(4_000);
      while (!(await readdir(directory)).includes("command.json")) await delay(10, undefined, { signal: wait });
    } finally {
      abort.abort();
    }
    assert.equal((await result).reason, "aborted");
    assert.equal(await readFile(workspace, "utf8"), "test workspace edit");
  });

  for (const during of ["request", "sleep"]) {
    await t.test(`ends followed logs when the caller aborts during the ${during}`, async () => {
      const abort = new AbortController();
      const logs = adapter.serviceLogs(during === "request" ? "test-pending-logs" : id, { follow: true, signal: abort.signal });
      if (during === "sleep") assert.equal((await logs.next()).value.text, "test log");
      const next = logs.next();
      abort.abort();
      assert.equal((await next).done, true);
    });
  }

  await t.test("classifies caller aborts during reads, forward setup and writes", async () => {
    const abort = new AbortController();
    const logs = adapter.serviceLogs("test-pending-logs", { follow: false, signal: abort.signal });
    const reading = assert.rejects(logs.next(), { code: "ABORTED" });
    const forwarding = assert.rejects(adapter.forward(id, { port: 8080, signal: abort.signal }), { code: "ABORTED" });
    const writing = assert.rejects(adapter.applyWorkspace(id, { updates: [], signal: abort.signal }), {
      code: "RESULT_UNKNOWN", mayHaveRun: true,
    });
    abort.abort();
    await Promise.all([reading, forwarding, writing]);
  });

  await t.test("keeps a complete, successful reply when the caller aborts before close", async () => {
    const abort = new AbortController();
    const answer = adapter.applyWorkspace(id, { operationId: "test-reply-before-abort", updates: [], signal: abort.signal });
    for (let attempts = 0; attempts < 100 && !(await readdir(directory)).includes("command.json.answered"); attempts++) {
      await delay(10);
    }
    assert.ok((await readdir(directory)).includes("command.json.answered"));
    abort.abort();
    assert.equal(await answer, 1);
  });

  await t.test("distinguishes a refusal from failed transport and an invalid reply", async () => {
    const apply = operationId => adapter.applyWorkspace(id, { operationId, updates: [] });
    await assert.rejects(apply("test-refusal"), { code: "INVALID_INPUT", mayHaveRun: false });
    for (const operation of ["test-disconnected", "test-invalid-reply"]) {
      await assert.rejects(apply(operation), { code: "RESULT_UNKNOWN", mayHaveRun: true });
    }
  });

  await t.test("reports caller-aborted copyIn as ABORTED like copyOut", async () => {
    const local = join(directory, "upload");
    await mkdir(local);
    await writeFile(join(local, "test-file"), Buffer.alloc(1024 * 1024));
    const { machines } = runfn({ providers: [adapter] });
    const machine = await machines.attach({ provider: adapter.name, id });
    const abort = new AbortController();
    const result = assert.rejects(machine.files.copyIn(local, "target", { signal: abort.signal }), { code: "ABORTED" });
    try {
      const wait = AbortSignal.timeout(4000);
      while (!(await readdir(directory)).includes("command.json.upload")) await delay(10, undefined, { signal: wait });
    } finally {
      abort.abort();
      await result;
    }
  });

  await t.test("passes through transfer lock contention on upload", async () => {
    const source = new ReadableStream({ start(controller) { controller.close(); } });
    await assert.rejects(adapter.upload(id, "test-busy", source), { code: "PROVIDER_BUSY" });
  });
  await t.test("passes through transfer lock contention on download", async () => {
    const source = await adapter.download(id, "test-busy");
    await assert.rejects(new Response(source).arrayBuffer(), { code: "PROVIDER_BUSY" });
  });

  for (const verb of ["upload", "archiveUpload"]) {
    await t.test("reports uncertainty after a complete " + verb + " loses its acknowledgement", async () => {
      const source = verb === "archiveUpload" ? await packFolder(join(directory, "upload")) : new ReadableStream({ start(controller) {
        controller.enqueue(Uint8Array.of(65));
        controller.close();
      } });
      await assert.rejects(adapter[verb](id, "test-lost-upload", source), { code: "RESULT_UNKNOWN", mayHaveRun: true });
    });
  }

  let cancelled = false;
  const stalled = new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(65)); },
    pull: () => new Promise(() => {}),
    cancel() { cancelled = true; },
  });
  const deadline = new AbortController();
  try {
    await Promise.race([
      assert.rejects(adapter.upload(id, "test-file", stalled), { code: "TRANSFER_FAILED" }),
      delay(2_000, undefined, { signal: deadline.signal })
        .then(() => assert.fail("upload did not settle after the transport closed")),
    ]);
    assert.equal(cancelled, true);
    assert.equal(stalled.locked, false);
  } finally {
    deadline.abort();
  }

  await t.test("closes idle and in-flight forwards with the adapter", async () => {
    const forward = await adapter.forward("test-live-forward", { port: 8080 });
    const abort = new AbortController();
    const opening = assert.rejects(adapter.forward(id, { port: 8080, signal: abort.signal }), { code: "ABORTED" });
    const deadline = AbortSignal.timeout(2_000);
    try {
      await Promise.race([Promise.all([adapter.close(), opening, forward.closed]), delay(3_000, undefined, { signal: deadline })]);
      const socket = connect(forward.port, forward.host);
      await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
    } finally {
      abort.abort();
      await Promise.all([opening, forward.close()]);
    }
  });
});
