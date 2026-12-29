import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { createSshConnection } from "../dist/connection.mjs";
import { openSshForward } from "../dist/forward.mjs";

const run = promisify(execFile);

async function localPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function command(connection, argv) {
  return new Promise((resolve, reject) => {
    const child = connection.open(argv, AbortSignal.timeout(8_000));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

async function daemonPath() {
  for (const path of ["/usr/sbin/sshd", "/usr/local/sbin/sshd"]) {
    try { await access(path); return path; } catch { /* Try the other install path. */ }
  }
}

test("accepts only the supplied host key and checks it again on reconnect", { timeout: 35_000 }, async (t) => {
  const sshd = process.platform === "linux" && await daemonPath();
  if (!sshd) {
    assert.notEqual(process.env.RUNFN_REQUIRE_SSHD, "1", "The check runner needs OpenSSH server");
    return t.skip("No Linux sshd is available");
  }
  const dir = await mkdtemp(join(tmpdir(), "runfn-sshd-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyNames = ["host", "other-host", "client"];
  for (const name of keyNames) await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, name)]);
  const host = "127.0.0.1";
  const port = await localPort();
  const user = userInfo().username;
  const config = join(dir, "sshd_config");
  const authorized = join(dir, "client.pub");
  const identity = { file: join(dir, "client") };
  let daemon;
  const stop = async () => {
    if (!daemon?.pid || daemon.exitCode !== null || daemon.signalCode !== null) return;
    const exit = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGTERM");
    await exit;
  };
  t.after(stop);
  const start = async (key) => {
    await writeFile(config, [
      `Port ${port}`,
      `ListenAddress ${host}`,
      `HostKey ${join(dir, key)}`,
      `PidFile ${join(dir, "sshd.pid")}`,
      `AuthorizedKeysFile ${authorized}`,
      "StrictModes no",
      "UsePAM no",
      "PermitRootLogin prohibit-password",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PermitEmptyPasswords no",
      "",
    ].join("\n"));
    daemon = spawn(sshd, ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"] });
    let log = "";
    daemon.stderr.setEncoding("utf8").on("data", (text) => { log = (log + text).slice(-4000); });
    for (let i = 0; i < 50; i++) {
      if (log.includes("Server listening on")) return;
      if (daemon.exitCode !== null) break;
      await pause(50);
    }
    assert.fail("The disposable OpenSSH server did not start: " + log);
  };
  const pins = async (keyName) => {
    const key = (await readFile(join(dir, keyName + ".pub"), "utf8")).trim();
    return `[${host}]:${port} ${key}\n`;
  };
  const correct = await createSshConnection({ host, user, port, identity, hostKey: await pins("host") });
  const wrong = await createSshConnection({ host, user, port, identity, hostKey: await pins("other-host") });
  t.after(() => Promise.all([correct.close(), wrong.close()]));
  await start("host");
  const publicFingerprint = async (name) => {
    const { stdout } = await run("ssh-keygen", ["-l", "-E", "sha256", "-f", join(dir, name + ".pub")]);
    return stdout.split(/\s+/)[1];
  };
  const byFingerprint = await createSshConnection({ host, user, port, identity, hostKey: [await publicFingerprint("host")] });
  t.after(() => byFingerprint.close());
  await assert.rejects(createSshConnection({ host, user, port, identity, hostKey: [await publicFingerprint("other-host")] }),
    { code: "HOST_KEY_MISMATCH" });
  const literal = "space ' quote $HOME";
  const successful = await command(correct, ["printf", "%s", literal]);
  assert.equal(successful.code, 0, successful.stderr);
  assert.equal(successful.stdout, literal);
  assert.equal((await command(byFingerprint, ["printf", "%s", literal])).stdout, literal);
  const pooled = await createSshConnection({ host, user, port, identity, hostKey: await pins("host"), keepConnection: true });
  t.after(() => pooled.close());
  const firstChannel = await command(pooled, ["printenv", "SSH_CONNECTION"]);
  const nextChannel = await command(pooled, ["printenv", "SSH_CONNECTION"]);
  assert.equal(firstChannel.code, 0, firstChannel.stderr);
  assert.equal(nextChannel.stdout, firstChannel.stdout);
  assert.notEqual((await command(correct, ["printenv", "SSH_CONNECTION"])).stdout, firstChannel.stdout);
  await t.test("forwards both half-closes over the shared SSH connection", { timeout: 7_000 }, async (subtest) => {
    const endpoint = join(dir, "service.sock");
    const reply = Buffer.alloc(256 * 1024, "a");
    const service = createServer({ allowHalfOpen: true });
    const deadline = AbortSignal.timeout(4_000);
    const accepted = once(service, "connection", { signal: deadline });
    void accepted.catch(() => {});
    service.listen(endpoint);
    subtest.after(() => new Promise((resolve) => service.close(resolve)));
    await once(service, "listening");
    const forward = await openSshForward(pooled, endpoint);
    const client = connect({ port: forward.port, host: forward.host, allowHalfOpen: true, signal: deadline });
    const chunks = [];
    client.on("data", (chunk) => chunks.push(chunk));
    const end = once(client, "end");
    void end.catch(() => {});
    try {
      const [upstream] = await accepted;
      const received = text(upstream);
      void received.catch(() => {});
      try {
        upstream.end(reply);
        await end;
        assert.deepEqual(Buffer.concat(chunks), reply);
        assert.equal(client.writableEnded, false);
        client.end("test request after EOF");
        assert.equal(await received, "test request after EOF");
        assert.equal((await command(pooled, ["printenv", "SSH_CONNECTION"])).stdout, firstChannel.stdout);
      } finally {
        upstream.destroy();
      }
    } finally {
      client.destroy();
      await forward.close();
    }
  });
  await pooled.close();
  assert.throws(() => pooled.open(["true"]), { code: "PROVIDER_UNAVAILABLE" });
  const refused = await command(wrong, ["printf", "%s", "must not run"]);
  assert.equal(refused.code, 255);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /Host key verification failed/);
  await stop();
  await start("other-host");
  const reconnected = await command(correct, ["printf", "%s", "must not run"]);
  assert.equal(reconnected.code, 255);
  assert.equal(reconnected.stdout, "");
  assert.match(reconnected.stderr, /Host key verification failed/);
});

test("refuses targets that can be parsed as SSH options", async () => {
  await assert.rejects(createSshConnection({
    host: "-Ftest-config", user: "test-user", hostKey: "test-key", identity: { file: "/test-identity" },
  }), TypeError);
});

test("reports an unavailable or old SSH client before asking the server for a key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "runfn-old-ssh-"));
  const original = process.env.PATH;
  t.after(async () => {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    await rm(directory, { recursive: true, force: true });
  });
  process.env.PATH = directory;
  const target = { host: "localhost", user: "test-user", hostKey: "test-host-key", identity: { file: "/test-identity" } };
  await assert.rejects(createSshConnection(target), { code: "UNSUPPORTED" });
  await writeFile(join(directory, "ssh"), "#!/bin/sh\nprintf 'OpenSSH_7.9\\n' >&2\n", { mode: 0o700 });
  await assert.rejects(createSshConnection(target), { code: "UNSUPPORTED" });
});
