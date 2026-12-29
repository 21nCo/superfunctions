import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer, text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { packFolder, unpackFolder } from "@runfn/core/archive";
import { manifestDigest } from "@runfn/core";
import { encodeFile } from "../dist/file-transfer.mjs";

async function hostFixture(t) {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "runfn-host-lifecycle-")));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const agent = fileURLToPath(new URL("../dist/host-agent.mjs", import.meta.url));
  const units = join(fixture, ".config", "systemd", "user");
  let testPath;
  let preload = [];

  async function fakeSystemctl(script) {
    testPath = join(fixture, "bin");
    await mkdir(testPath, { recursive: true });
    await mkdir(units, { recursive: true });
    await writeFile(join(testPath, "systemctl"), "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
    // Keep the temporary commands on PATH when the host sets its production PATH.
    const source = `process.env = new Proxy(process.env, { set(env, key, value) {
      return Reflect.set(env, key, key === "PATH" ? ${JSON.stringify(testPath + ":")} + value : value);
    } });`;
    preload = ["--import", "data:text/javascript," + encodeURIComponent(source)];
    return testPath;
  }

  function start(action, args = [], env = {}, openFiles) {
    const argv = [...preload, agent, action, ...args];
    const command = openFiles === undefined ? [process.execPath, ...argv] : [
      "/bin/sh", "-c", 'ulimit -n "$1" && shift && exec "$@"', "sh", String(openFiles), process.execPath, ...argv,
    ];
    return spawn(command[0], command.slice(1), {
      env: { ...process.env, ...(testPath && { PATH: `${testPath}:${process.env.PATH}` }), ...env, HOME: fixture },
      signal: AbortSignal.timeout(12_000),
      stdio: ["pipe", "pipe", "inherit"],
    });
  }

  async function request(action, input, args = [], env = {}, openFiles) {
    const child = start(action, args, env, openFiles);
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    const [output, [exitCode]] = await Promise.all([text(child.stdout), once(child, "close")]);
    assert.equal(exitCode, 0);
    return JSON.parse(output);
  }
  async function activeAllocation(operationId, timing = {}) {
    const id = createHash("sha256").update(operationId).digest("hex").slice(0, 32);
    const root = join(fixture, ".runfn");
    await mkdir(join(root, "records"), { recursive: true, mode: 0o700 });
    const run = join(root, id, "run");
    const source = join(root, id, "src");
    await mkdir(source, { recursive: true, mode: 0o700 });
    await mkdir(run, { mode: 0o700 });
    await writeFile(join(root, "records", id + ".json"), JSON.stringify({
      id, request: {}, expiresAt: Date.now() + 120_000, port: 8080, state: "active", ...timing,
    }));
    return { id, run, source };
  }

  return { fixture, request, start, activeAllocation, fakeSystemctl, units };
}

test("SSH workspace apply accepts an envelope above the ordinary request limit", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, start } = await hostFixture(t);
  const { id } = await activeAllocation("test-workspace-envelope");
  const digest = manifestDigest([]);
  const child = start("workspaceApply", ["locked"]);
  const output = text(child.stdout);
  const closed = once(child, "close");
  const input = JSON.stringify({ id, options: { operationId: "test-apply", baseDigest: digest, digest, updates: [], deletes: [] } });
  const chunk = Buffer.alloc(1024 * 1024, " ");
  const sending = pipeline(Readable.from([...Array(91).fill(chunk), input]), child.stdin);
  const [reply, [exitCode]] = await Promise.all([output, closed, sending.catch(() => undefined)]);
  assert.equal(exitCode, 0);
  assert.equal(JSON.parse(reply).ok, true);
});

test("SSH stop settles an absent create operation and rejects a delayed create", { skip: process.platform !== "linux" }, async (t) => {
  const { fixture, request, fakeSystemctl } = await hostFixture(t);
  await fakeSystemctl('if [ "$2" = show ]; then printf "LoadState=not-found\n"; fi');
  const operationId = "test-delayed-create";

  assert.deepEqual(await request("list", {}), { ok: true, value: [] });
  assert.deepEqual(await request("stop", { operationId }), { ok: true });
  assert.deepEqual(await request("create", { idempotencyKey: operationId, maxLifeMs: 60_000 }), {
    ok: false, code: "NOT_FOUND", mayHaveRun: false,
  });
  assert.deepEqual(await request("stop", { operationId }), { ok: true });
  assert.deepEqual(await readdir(join(fixture, ".runfn")), [".lock", "records"]);
});

test("SSH stop persists the terminal record before removing its timer", { skip: process.platform !== "linux" }, async (t) => {
  const { fixture, request, activeAllocation, fakeSystemctl, units } = await hostFixture(t);
  const { id } = await activeAllocation("test-stop-guard", { unitStopped: true });
  const record = join(fixture, ".runfn", "records", id + ".json");
  const timer = `runfn-expire-${id}.timer`;
  await fakeSystemctl(`if [ "$2" = stop ] && [ "$3" = "${timer}" ]; then
    grep -q '"state":"stopped"' "$HOME/.runfn/records/${id}.json" || exit 1
    if [ ! -f "$HOME/test-guard-interrupted" ]; then touch "$HOME/test-guard-interrupted"; exit 1; fi
  fi`);
  await writeFile(join(units, timer), "test timer");
  assert.equal((await request("stop", { id }, ["locked"])).ok, false);
  assert.equal(JSON.parse(await readFile(record, "utf8")).state, "stopped");
  assert.deepEqual(await request("stop", { id }, ["locked"]), { ok: true });
  await assert.rejects(stat(join(units, timer)), { code: "ENOENT" });
});

test("SSH stop keeps a different allocation directory after supervisor shutdown", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fakeSystemctl, fixture, request } = await hostFixture(t);
  const { id, source } = await activeAllocation("test-allocation-changed-during-stop");
  await writeFile(join(source, "test-original"), "test original");
  await mkdir(join(fixture, "replacement"), { mode: 0o700 });
  await writeFile(join(fixture, "replacement", "test-other"), "test other");
  await fakeSystemctl(`case "$2:$3" in
    stop:runfn-${id}.service) mv "$HOME/.runfn/${id}" "$HOME/original"; mv "$HOME/replacement" "$HOME/.runfn/${id}";;
    show:runfn-${id}.service) printf 'LoadState=not-found\\n';;
  esac`);
  assert.deepEqual(await request("stop", { id }), {
    ok: false, code: "STOP_FAILED", mayHaveRun: false, providerCode: "DIRECTORY_CHANGED",
  });
  assert.equal(await readFile(join(fixture, "original", "src", "test-original"), "utf8"), "test original");
  assert.equal(await readFile(join(fixture, ".runfn", id, "test-other"), "utf8"), "test other");
  assert.equal((await request("stop", { id })).code, "STOP_FAILED");
});

test("SSH stop leaves the record in a different host root untouched", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fakeSystemctl, fixture, request } = await hostFixture(t);
  const { id } = await activeAllocation("test-stop-root-change");
  const other = join(fixture, "other-root", "records");
  const existing = "test record in another root";
  await mkdir(other, { recursive: true, mode: 0o700 });
  await writeFile(join(other, id + ".json"), existing);
  await fakeSystemctl(`case "$2:$3" in
    stop:runfn-${id}.service) mv "$HOME/.runfn" "$HOME/original"; mv "$HOME/other-root" "$HOME/.runfn";;
    show:runfn-${id}.service) printf 'LoadState=not-found\\n';;
  esac`);
  const reply = await request("stop", { id });
  assert.equal(reply.providerCode, "DIRECTORY_CHANGED");
  assert.equal(await readFile(join(fixture, ".runfn", "records", id + ".json"), "utf8"), existing);
});

test("SSH checks allocation and cleanup identities against the opened directories", { skip: process.platform !== "linux" }, async (t) => {
  for (const action of ["read", "stop"]) await t.test(action, async (subtest) => {
    const { request, start, activeAllocation, fakeSystemctl } = await hostFixture(subtest);
    await fakeSystemctl("exit 0");
    const { id, source } = await activeAllocation("test-changed-directory", { unitStopped: true });
    await writeFile(join(source, "test-file"), "ordinary file");
    const hook = `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const open = fs.open;
      fs.open = async (path, ...args) => {
        const handle = await open(path, ...args);
        if (String(path).endsWith(${JSON.stringify('/' + id)})) {
          const stat = handle.stat.bind(handle);
          handle.stat = async () => { const value = await stat(); value.ino++; return value; };
        }
        return handle;
      };
      syncBuiltinESMExports();`;
    const env = { NODE_OPTIONS: "--import data:text/javascript," + encodeURIComponent(hook) };
    if (action === "stop") assert.equal((await request("stop", { id }, ["locked"], env)).ok, false);
    else {
      const child = start("transfer", [id, "read", "test-file"], env);
      child.stdin.end();
      const [bytes, [code]] = await Promise.all([buffer(child.stdout), once(child, "close")]);
      assert.equal(code, 1);
      assert.equal(bytes.length, 0);
    }
    assert.equal(await readFile(join(source, "test-file"), "utf8"), "ordinary file");
  });
});

test("SSH confirms a collected command has ended and keeps the allocation", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fixture, request } = await hostFixture(t);
  const { id, run, source } = await activeAllocation("test-command-finished");
  const bin = join(fixture, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "systemctl"), "#!/bin/sh\n[ \"$2\" = show ] || exit 1\nprintf 'LoadState=not-found\\n'\n",
    { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const answer = await request("cancelCommand", undefined, [id, "0".repeat(24)], env);
  assert.deepEqual(answer, { ok: true, value: { stopped: true } });
  assert.deepEqual(await readdir(source), []);
  assert.equal((await request("get", { id })).value.id, id);

  await t.test("a cancelled nonce cannot start through either command entry point", async () => {
    const nonce = "0".repeat(24);
    const input = { id, nonce, command: ["touch", "test-command-ran"], timeoutMs: 1_000 };
    await writeFile(join(bin, "systemd-run"), '#!/bin/sh\nprintf \'{"type":"start"}\\n\'\n', { mode: 0o700 });
    const stopped = { type: "exit", code: 143 };
    assert.deepEqual(await request("exec", input, [], env), stopped);
    await writeFile(join(run, `command-${nonce}.json`), JSON.stringify(input));
    assert.deepEqual(await request("execChild", undefined, [id, nonce], env), stopped);
    assert.deepEqual(await readdir(source), []);
  });

  await t.test("confirms an absent command after the allocation run folder is removed", async () => {
    await rm(run, { recursive: true });
    assert.deepEqual(await request("cancelCommand", undefined, [id, "1".repeat(24)], env), {
      ok: true, value: { stopped: true },
    });
  });
});

test("SSH reports persistent lifetime from the allocation record and preserves confirmed extensions", async (t) => {
  const { request, activeAllocation } = await hostFixture(t);
  const later = Date.now() + 90_000;
  const { id, run } = await activeAllocation("test-explicit-persistent", {
    expiresAt: later - 20_000, request: { lifetime: "persistent" },
  });
  const fixed = await activeAllocation("test-fixed-end");
  await writeFile(join(run, "supervisor.json"), JSON.stringify({ deadline: { expiresAt: later } }));
  const get = async (id) => (await request("get", { id }, ["locked"])).value;
  assert.equal((await get(id)).persistent, true);
  assert.equal((await get(fixed.id)).persistent, undefined);
  const list = (await request("list", {}, ["locked"])).value;
  assert.equal(list.find(machine => machine.id === id).persistent, true);
  assert.equal((await request("extend", { id, operationId: "test-short-extension", maxLifeMs: 1000 }, ["locked"])).value, later);
  assert.deepEqual(await request("extend", {
    id: fixed.id, operationId: "test-fixed-extension", maxLifeMs: 1000,
  }, ["locked"]), { ok: false, code: "INVALID_INPUT", mayHaveRun: false });
});

test("SSH removes expiry units from an interrupted create and finishes a partial stop", async (t) => {
  const { fixture, request, activeAllocation } = await hostFixture(t);
  const units = join(fixture, ".config", "systemd", "user");
  const created = await activeAllocation("test-stop-partway", { state: "stopping", unitStopped: true });
  const operation = "test-before-create-record";
  const absentId = createHash("sha256").update(operation).digest("hex").slice(0, 32);
  await mkdir(units, { recursive: true });
  const remaining = [created.id, absentId].map(id => join(units, `runfn-expire-${id}.service`));
  for (const path of remaining) await writeFile(path, "[Service]\n");
  await writeFile(join(fixture, "systemctl"), '#!/bin/sh\ncase "$2" in show) printf "LoadState=not-found\\n";; stop|clean) exit 1;; esac\n', { mode: 0o700 });
  const env = { PATH: `${fixture}:${process.env.PATH}` };
  for (const target of [{ operationId: operation }, { id: created.id }]) {
    assert.deepEqual(await request("stop", target, ["locked"], env), { ok: true });
    assert.deepEqual(await request("stop", target, ["locked"], env), { ok: true });
  }
  for (const path of remaining) await assert.rejects(stat(path), { code: "ENOENT" });
  await assert.rejects(stat(created.source), { code: "ENOENT" });
});

test("SSH keeps the command timeout when its supervisor confirms a later lease", { timeout: 10_000 }, async (t) => {
  const { activeAllocation, fixture, start, request } = await hostFixture(t);
  const leaseExpiresAt = Date.now() + 10_000;
  const expiresAt = leaseExpiresAt + 50_000;
  const { id, run } = await activeAllocation("test-command-renewed", { expiresAt, leaseExpiresAt, leaseMs: 10_000 });
  const runner = join(fixture, "systemd-run");
  const launched = join(run, "test-launched");
  const journal = join(run, "supervisor.json");
  await writeFile(runner, `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(process.env.RUNFN_TEST_LAUNCHED, "");
const timer = setInterval(() => {
  if (!fs.existsSync(process.env.RUNFN_TEST_JOURNAL)) return;
  clearInterval(timer);
  console.log(JSON.stringify(process.argv.slice(2)));
}, 10);
`, { mode: 0o700 });
  const child = start("exec", [], {
    PATH: `${fixture}:${process.env.PATH}`, RUNFN_TEST_LAUNCHED: launched, RUNFN_TEST_JOURNAL: journal,
  });
  const finished = Promise.all([text(child.stdout), once(child, "close")]);
  child.stdin.end(JSON.stringify({ id, nonce: "0".repeat(24), command: "test-command", timeoutMs: 20_000 }));
  const wait = AbortSignal.timeout(4_000);
  try {
    while (!(await readdir(run)).includes("test-launched")) await delay(10, undefined, { signal: wait });
    const deadline = { expiresAt, leaseExpiresAt: leaseExpiresAt + 5_000 };
    await writeFile(journal + ".tmp", JSON.stringify({ deadline }));
    await rename(journal + ".tmp", journal);
    assert.equal((await request("get", { id }, ["locked"])).value.leaseExpiresAt, deadline.leaseExpiresAt);
    const [output, [code]] = await finished;
    assert.equal(code, 0);
    const args = JSON.parse(output);
    // Transfers reread the deadline while a command delegates expiry to the bound supervisor.
    assert.ok(args.includes(`--property=BindsTo=runfn-${id}.service`));
    assert.ok(args.includes("--property=RuntimeMaxSec=20000ms"), output);
  } finally {
    await writeFile(journal, "{}");
    await finished;
  }
});

test("SSH stop removes a read-only cache tree without changing a linked directory", {
  skip: process.platform !== "linux" || process.getuid?.() === 0,
}, async (t) => {
  const { activeAllocation, fixture, request } = await hostFixture(t);
  const { id, source } = await activeAllocation("test-read-only-cache", { unitStopped: true });
  const cache = join(source, "cache");
  const module = join(cache, "module");
  const outside = join(fixture, "outside");
  await mkdir(module, { recursive: true });
  await mkdir(outside);
  await writeFile(join(module, "test-file"), "test module");
  await writeFile(join(outside, "test-file"), "test external file");
  await symlink(outside, join(cache, "link"));
  const restricted = [];
  for (const mode of [0o000, 0o300, 0o400]) {
    const folder = join(cache, mode.toString(8));
    await mkdir(folder);
    await writeFile(join(folder, "test-file"), "test restricted file");
    await symlink(outside, join(folder, "link"));
    await chmod(folder, mode);
    restricted.push(folder);
  }
  await Promise.all([cache, module, outside].map((folder) => chmod(folder, 0o555)));
  const bin = join(fixture, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  try {
    // Explicit stop and expiry share this allocation cleanup.
    assert.deepEqual(await request("stop", { id }, ["locked"], { PATH: `${bin}:${process.env.PATH}` }), { ok: true });
    await assert.rejects(stat(source), { code: "ENOENT" });
    assert.equal((await stat(outside)).mode & 0o777, 0o555);
    assert.equal(await readFile(join(outside, "test-file"), "utf8"), "test external file");
  } finally {
    for (const folder of [cache, module, outside, ...restricted]) {
      await chmod(folder, 0o700).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
  }
});

test("SSH stop keeps files moved out of the allocation during cleanup", {
  skip: process.platform !== "linux" || process.getuid?.() === 0,
}, async (t) => {
  for (const moved of ["outer/inner", "outer"]) await t.test(moved, async (subtest) => {
    const { activeAllocation, fakeSystemctl, fixture, request } = await hostFixture(subtest);
    await fakeSystemctl("exit 0");
    const { id, source } = await activeAllocation("test-moved-folder", { unitStopped: true });
    const inner = join(source, "outer", "inner");
    const saved = join(fixture, "saved");
    await mkdir(inner, { recursive: true });
    await writeFile(join(inner, "test-file"), "test saved file");
    // A read-only directory sends the cleanup to its descriptor-based path.
    await chmod(inner, 0o555);
    const hook = `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const real = fs.readdir;
      fs.readdir = async (path, ...args) => {
        const entries = await real(path, ...args);
        if (String(path).startsWith("/proc/self/fd/") && entries.some(entry => entry.name.toString() === "test-file")) {
          await fs.rename(${JSON.stringify(join(source, moved))}, ${JSON.stringify(saved)});
        }
        return entries;
      };
      syncBuiltinESMExports();`;
    assert.deepEqual(await request("stop", { id }, ["locked"], {
      NODE_OPTIONS: "--import data:text/javascript," + encodeURIComponent(hook),
    }), { ok: true });
    await assert.rejects(stat(source), { code: "ENOENT" });
    assert.equal(await readFile(join(saved, moved === "outer" ? "inner" : "", "test-file"), "utf8"), "test saved file");
  });
});

test("SSH stop removes files and directories with non-UTF-8 names", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fakeSystemctl, request } = await hostFixture(t);
  await fakeSystemctl("exit 0");
  const { id, source } = await activeAllocation("test-ordinary-byte-names", { unitStopped: true });
  const folder = Buffer.concat([Buffer.from(source + "/folder-"), Buffer.from([255])]);
  await mkdir(folder);
  await writeFile(Buffer.concat([folder, Buffer.from([47, 254])]), "test file");
  assert.deepEqual(await request("stop", { id }, ["locked"]), { ok: true });
  await assert.rejects(stat(source), { code: "ENOENT" });
});

test("SSH stop removes a tree several hundred levels deep", {
  skip: process.platform !== "linux" || process.getuid?.() === 0,
}, async (t) => {
  const { activeAllocation, fakeSystemctl, request } = await hostFixture(t);
  await fakeSystemctl("exit 0");
  const { id, source } = await activeAllocation("test-deep-tree", { unitStopped: true });
  const leaf = join(source, ...Array(300).fill("dir"));
  await mkdir(leaf, { recursive: true });
  await writeFile(join(leaf, "test-file"), "test nested file");
  // A read-only directory sends the cleanup to its descriptor-based path.
  await chmod(leaf, 0o555);
  assert.deepEqual(await request("stop", { id }, ["locked"]), { ok: true });
  await assert.rejects(stat(source), { code: "ENOENT" });
});

test("SSH stop removes a deep tree under a low file descriptor limit", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fakeSystemctl, request } = await hostFixture(t);
  await fakeSystemctl("exit 0");
  const { id, source } = await activeAllocation("test-deep-tree-low-limit", { unitStopped: true });
  const leaf = join(source, ...Array(128).fill("dir"));
  await mkdir(leaf, { recursive: true });
  await writeFile(join(leaf, "test-file"), "test nested file");
  // Stop changes the directory's mode and then removes its child before reopening it.
  await chmod(leaf, 0o555);
  assert.deepEqual(await request("stop", { id }, [], {}, 64), { ok: true });
  await assert.rejects(stat(source), { code: "ENOENT" });
});

test("SSH stop retries cleanup of a replacement folder inside the allocation", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fakeSystemctl, fixture, request } = await hostFixture(t);
  await fakeSystemctl("exit 0");
  const { id, source } = await activeAllocation("test-replacement-folder", { unitStopped: true });
  const entry = join(source, "test-entry");
  const saved = join(fixture, "saved");
  await writeFile(entry, "test saved file");
  const hook = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const readdir = fs.readdir;
    fs.readdir = async (...args) => {
      const entries = await readdir(...args);
      if (entries.some(entry => entry.name?.toString() === "test-entry")) {
        await fs.rename(${JSON.stringify(entry)}, ${JSON.stringify(saved)});
        await fs.mkdir(${JSON.stringify(entry)});
      }
      return entries;
    };
    syncBuiltinESMExports();`;
  const first = await request("stop", { id }, [], { NODE_OPTIONS: "--import data:text/javascript," + encodeURIComponent(hook) });
  assert.deepEqual(first, { ok: false, code: "STOP_FAILED", mayHaveRun: false });
  assert.ok((await stat(entry)).isDirectory());
  assert.deepEqual(await request("stop", { id }), { ok: true });
  await assert.rejects(stat(source), { code: "ENOENT" });
  assert.equal(await readFile(saved, "utf8"), "test saved file");
});

test("SSH generates an allocation supervisor with uncapped restart attempts like the expiry unit", async (t) => {
  const { activeAllocation, fixture, request } = await hostFixture(t);
  await activeAllocation("test-existing-unit");
  await writeFile(join(fixture, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const created = await request("create", { idempotencyKey: "test-restart-limit", maxLifeMs: 60_000 }, ["locked"], {
    PATH: `${fixture}:${process.env.PATH}`,
  });
  assert.equal(created.ok, true);
  const unit = await readFile(join(fixture, ".config", "systemd", "user", `runfn-${created.value.id}.service`), "utf8");
  assert.match(unit, /^\[Unit\][^[]*\nStartLimitIntervalSec=0\n\[Service\]/);
});

test("SSH arms expiry before recording an allocation whose supervisor cannot start", {
  skip: process.platform !== "linux", timeout: 10_000,
}, async (t) => {
  const { fixture, request, start } = await hostFixture(t);
  const operationId = "test-interrupted-create";
  const id = createHash("sha256").update(operationId).digest("hex").slice(0, 32);
  const root = join(fixture, ".runfn");
  const stateFile = join(root, "records", id + ".json");
  const units = join(fixture, ".config", "systemd", "user");
  const guard = `runfn-expire-${id}`;
  const supervisor = `runfn-${id}.service`;
  await mkdir(join(root, "records"), { recursive: true, mode: 0o700 });
  await writeFile(join(fixture, "systemctl"), [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "$HOME/test-systemctl"',
    'case "$2:$3" in',
    `  restart:${guard}.timer) [ ! -e '${stateFile}' ] || exit 1;;`,
    `  enable:--now) exit 1;;`,
    '  show:*) printf "LoadState=not-found\\n";;',
    'esac',
    '',
  ].join("\n"), { mode: 0o700 });
  const env = { PATH: `${fixture}:${process.env.PATH}` };
  const created = await request("create", { idempotencyKey: operationId, maxLifeMs: 60_000 }, ["locked"], env);
  assert.equal(created.code, "RESULT_UNKNOWN");
  assert.match(await readFile(join(units, guard + ".service"), "utf8"), /Restart=on-failure[\s\S]*WantedBy=default.target/);
  assert.match(await readFile(join(units, guard + ".timer"), "utf8"), /\[Timer\][\s\S]*WantedBy=timers.target/);
  const calls = (await readFile(join(fixture, "test-systemctl"), "utf8")).trim().split("\n");
  const armed = calls.indexOf(`--user restart ${guard}.timer`);
  assert.ok(armed >= 0 && armed < calls.indexOf(`--user enable --now ${supervisor}`), calls.join("\n"));
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.state, "creating");
  await writeFile(stateFile, JSON.stringify({ ...state, expiresAt: 1 }));
  const expiry = start("expire", [id], env);
  expiry.stdin.end();
  const [output, [code]] = await Promise.all([text(expiry.stdout), once(expiry, "close")]);
  assert.equal(code, 0, output);
  for (const path of [join(root, id), join(units, supervisor), join(units, guard + ".timer"), join(units, guard + ".service")]) {
    await assert.rejects(stat(path), { code: "ENOENT" });
  }
});

test("SSH expiry retries an unclear journal and rearms for a confirmed renewal", {
  skip: process.platform !== "linux", timeout: 10_000,
}, async (t) => {
  const { fixture, start, activeAllocation } = await hostFixture(t);
  const expiresAt = Date.now() + 120_000;
  const { id, run, source } = await activeAllocation("test-guard-renewed", { expiresAt, leaseExpiresAt: 1, leaseMs: 60_000 });
  const units = join(fixture, ".config", "systemd", "user");
  const guard = `runfn-expire-${id}.timer`;
  await mkdir(units, { recursive: true });
  await writeFile(join(fixture, "systemctl"), [
    "#!/bin/sh",
    'if [ "$2" = show ]; then printf "ActiveState=inactive\\nMainPID=0\\nControlPID=0\\n"; fi',
    '',
  ].join("\n"), { mode: 0o700 });
  const journal = join(run, "supervisor.json");
  const expire = async () => {
    const child = start("expire", [id], { PATH: `${fixture}:${process.env.PATH}` });
    child.stdin.end();
    const [output, [code]] = await Promise.all([text(child.stdout), once(child, "close")]);
    return { code, output };
  };
  await writeFile(journal, JSON.stringify({ deadline: { expiresAt } }));
  const ambiguous = await expire();
  assert.equal(ambiguous.code, 1, ambiguous.output);
  assert.deepEqual(await readdir(source), []);
  const leaseExpiresAt = Date.now() + 60_000;
  await writeFile(journal, JSON.stringify({ deadline: { expiresAt, leaseExpiresAt } }));
  const renewed = await expire();
  assert.equal(renewed.code, 0, renewed.output);
  const when = new Date(leaseExpiresAt).toISOString().replace("T", " ").replace("Z", " UTC");
  assert.ok((await readFile(join(units, guard), "utf8")).includes(`OnCalendar=${when}\n`));
  assert.deepEqual(await readdir(source), []);
});

test("SSH stop tolerates a vanished child and retries a transient directory open failure", {
  skip: process.platform !== "linux",
}, async (t) => {
  for (const reason of ["gone", "busy"]) await t.test(reason, async (subtest) => {
    const { activeAllocation, fakeSystemctl, fixture, request } = await hostFixture(subtest);
    await fakeSystemctl("exit 0");
    const { id, source } = await activeAllocation("test-cleanup-retry", { unitStopped: true });
    const saved = join(fixture, "saved");
    await mkdir(join(source, "test-child"));
    await writeFile(join(source, "test-child", "file"), "test saved content");
    const hook = `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const open = fs.open;
      fs.open = async (path, ...args) => {
        if (String(path).endsWith("/test-child")) {
          ${reason === "gone" ? `await fs.rename(path, ${JSON.stringify(saved)});`
            : 'throw Object.assign(new Error("test open busy"), { code: "EMFILE" });'}
        }
        return open(path, ...args);
      };
      syncBuiltinESMExports();`;
    const first = await request("stop", { id }, ["locked"], {
      NODE_OPTIONS: "--import data:text/javascript," + encodeURIComponent(hook),
    });
    assert.equal(first.ok, reason === "gone");
    if (reason === "gone") assert.equal(await readFile(join(saved, "file"), "utf8"), "test saved content");
    assert.deepEqual(await request("stop", { id }, ["locked"]), { ok: true });
    await assert.rejects(stat(source), { code: "ENOENT" });
  });
});

test("SSH expiry disarms after refused cleanup and stop can settle an absent allocation", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { activeAllocation, fakeSystemctl, fixture, start, request, units } = await hostFixture(t);
  await fakeSystemctl("exit 0");
  const { id, source } = await activeAllocation("test-refused-cleanup", {
    state: "stopping", unitStopped: true, cleanupRefused: true,
  });
  const stateFile = join(fixture, ".runfn", "records", id + ".json");
  const { cleanupRefused, ...state } = JSON.parse(await readFile(stateFile, "utf8"));
  state.request = { metadata: { note: "" } };
  state.request.metadata.note = "a".repeat(8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(state)));
  await writeFile(stateFile, JSON.stringify({ ...state, cleanupRefused }));
  const timer = join(units, `runfn-expire-${id}.timer`);
  await writeFile(timer, "test timer");
  await writeFile(join(source, "file"), "test retained content");
  const expiry = start("expire", [id]);
  expiry.stdin.end();
  const [output, [code]] = await Promise.all([text(expiry.stdout), once(expiry, "close")]);
  assert.equal(code, 0, output);
  await assert.rejects(stat(timer), { code: "ENOENT" });
  assert.equal((await request("stop", { id })).code, "STOP_FAILED");
  await assert.rejects(stat(timer), { code: "ENOENT" });
  assert.equal(await readFile(join(source, "file"), "utf8"), "test retained content");
  await rename(join(source, ".."), join(fixture, "saved"));
  assert.deepEqual(await request("stop", { id }), { ok: true });
  assert.equal(await readFile(join(fixture, "saved", "src", "file"), "utf8"), "test retained content");
  assert.deepEqual((await request("list", {})).value, []);
});

test("SSH keep-files stop can settle after the runtime is manually removed", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fakeSystemctl, request } = await hostFixture(t);
  await fakeSystemctl("exit 0");
  const operationId = "test-repaired-keep-files";
  const { run, source } = await activeAllocation(operationId, { request: { idempotencyKey: operationId }, unitStopped: true });
  await writeFile(join(source, "test-file"), "test retained content");
  const hook = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const open = fs.open;
    fs.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (String(path).endsWith("/run")) {
        const stat = handle.stat.bind(handle);
        handle.stat = async () => { const value = await stat(); value.ino++; return value; };
      }
      return handle;
    };
    syncBuiltinESMExports();`;
  const target = { operationId, keepFiles: true };
  assert.equal((await request("stop", target, [], {
    NODE_OPTIONS: "--import data:text/javascript," + encodeURIComponent(hook),
  })).code, "STOP_FAILED");
  assert.equal((await request("stop", target)).code, "STOP_FAILED");
  await rm(run, { recursive: true });
  assert.deepEqual(await request("stop", target), { ok: true, value: join(source, "..") });
  assert.deepEqual(await request("stop", target), { ok: true, value: join(source, "..") });
  assert.equal(await readFile(join(source, "test-file"), "utf8"), "test retained content");
});

test("SSH keep-files stop only returns the retained directory across helper runs", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation, fakeSystemctl, fixture, request } = await hostFixture(t);
  await fakeSystemctl("exit 0");
  const operationId = "test-finished-keep-files";
  const { id, source } = await activeAllocation(operationId, { request: { idempotencyKey: operationId }, unitStopped: true });
  const folder = join(source, "..");
  const target = { operationId, keepFiles: true };
  const retained = { ok: true, value: folder };
  assert.deepEqual(await request("stop", target), retained);
  assert.deepEqual(await request("stop", target), retained);
  const record = join(fixture, ".runfn", "records", id + ".json");
  const finished = await readFile(record, "utf8");
  const { retained: _identity, ...legacy } = JSON.parse(finished);
  await writeFile(record, JSON.stringify(legacy));
  assert.deepEqual(await request("stop", { id }), { ok: true });
  assert.equal((await request("stop", target)).providerCode, "DIRECTORY_CHANGED");
  await writeFile(record, finished);
  await rename(folder, join(fixture, "saved"));
  await mkdir(folder, { mode: 0o700 });
  assert.deepEqual(await request("stop", target), {
    ok: false, code: "STOP_FAILED", mayHaveRun: false, providerCode: "DIRECTORY_CHANGED",
  });
});

test("SSH enforces a fixed or leased hard end with an unreadable journal", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { fixture, start, activeAllocation } = await hostFixture(t);
  await writeFile(join(fixture, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  for (const [lifetime, timing] of [
    ["fixed", {}], ["lease", { leaseMs: 1000, leaseExpiresAt: 1 }], ["persistent", { request: { lifetime: "persistent" } }],
  ]) {
    const { id, run } = await activeAllocation(`test-unreadable-${lifetime}`, {
      expiresAt: 2, unitStopped: true, ...timing,
    });
    await writeFile(join(run, "supervisor.json"), "test unreadable journal");
    const child = start("expire", [id], { PATH: `${fixture}:${process.env.PATH}` });
    child.stdin.end();
    const [output, [code]] = await Promise.all([text(child.stdout), once(child, "close")]);
    if (lifetime === "persistent") {
      assert.equal(code, 1, output);
      assert.ok((await stat(run)).isDirectory());
    } else {
      assert.equal(code, 0, output);
      await assert.rejects(stat(run), { code: "ENOENT" });
    }
  }
});

test("SSH stop releases its allocation's stalled transfer before taking the allocation lock", {
  skip: process.platform !== "linux", timeout: 10_000,
}, async (t) => {
  const { request, start, activeAllocation, fakeSystemctl } = await hostFixture(t);
  await fakeSystemctl('if [ "$2" = show ]; then printf "LoadState=not-found\n"; fi');
  const { id, source } = await activeAllocation("test-stop-transfer");
  const upload = start("transfer", [id, "write", "sample.txt"]);
  const finished = once(upload, "close");
  const readyBy = AbortSignal.timeout(4_000);
  const timeout = new AbortController();
  let stop;
  try {
    upload.stdin.write(Buffer.from([0, 0, 0, 1, 65]));
    while (!(await readdir(source)).some((file) => file.startsWith(".runfn-write-"))) {
      await delay(10, undefined, { signal: readyBy });
    }
    stop = request("stop", { id });
    await Promise.race([
      finished,
      delay(4_000, undefined, { signal: timeout.signal }).then(() => assert.fail("stop left the transfer open")),
    ]);
    assert.equal((await finished)[0], 1);
    assert.notEqual((await stop).code, "PROVIDER_BUSY");
  } finally {
    timeout.abort();
    if (!upload.stdin.destroyed) upload.stdin.end();
    await finished;
    await stop;
  }
});

test("SSH does not confirm an extension without the supervisor's deadline", async (t) => {
  const { request, activeAllocation } = await hostFixture(t);
  const originalEnd = Date.now() + 30_000;
  const { id, run } = await activeAllocation("test-extension-without-supervisor", {
    expiresAt: originalEnd, request: { lifetime: "persistent" },
  });
  await writeFile(join(run, "supervisor.json"), JSON.stringify({ deadline: { expiresAt: originalEnd } }));
  const extended = await request("extend", { id, operationId: "test-extension", maxLifeMs: 60_000 }, ["locked"]);
  assert.deepEqual(extended, { ok: false, code: "RESULT_UNKNOWN", mayHaveRun: true });
  assert.equal((await request("get", { id }, ["locked"])).value.expiresAt, originalEnd);
  const deadline = JSON.parse(await readFile(join(run, "deadline.json"), "utf8"));
  await writeFile(join(run, "supervisor.json"), JSON.stringify({ deadline }));
  assert.equal((await request("get", { id }, ["locked"])).value.expiresAt, deadline.expiresAt);
});

test("SSH discovers a partial create and lets the guard finish a busy stop with its files kept", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { request, start, activeAllocation, fakeSystemctl, units, fixture } = await hostFixture(t);
  const bin = await fakeSystemctl('if [ "$2" = show ]; then printf "LoadState=not-found\n"; fi');
  const operationId = "test-stopping-visible";
  const { id, source, run } = await activeAllocation(operationId, {
    state: "creating", request: { idempotencyKey: operationId, lifetime: "persistent" },
  });
  const timer = join(units, `runfn-expire-${id}.timer`);
  const assertVisible = async () => {
    assert.equal((await request("get", { id })).value.id, id);
    assert.deepEqual((await request("list", {})).value.map(machine => machine.id), [id]);
    assert.equal((await request("status", { id })).code, "NOT_FOUND");
  };
  await assertVisible();
  await writeFile(join(source, "edited.txt"), "keep this");
  await writeFile(join(bin, "flock"), [
    "#!/bin/sh",
    'case "$(readlink /proc/self/fd/3)" in */records/*.lifecycle.lock) ;; */records/*.lock) exit 1;; esac',
    'exec /usr/bin/flock "$@"',
  ].join("\n"), { mode: 0o700 });
  const began = Date.now();
  assert.equal((await request("stop", { operationId, keepFiles: true })).code, "PROVIDER_BUSY");
  const calendar = /^OnCalendar=(.+)$/m.exec(await readFile(timer, "utf8"))[1];
  const deadline = Date.parse(calendar);
  assert.ok(deadline >= began + 10_000 && deadline <= Date.now() + 10_000, calendar);
  await assertVisible();
  await unlink(join(bin, "flock"));
  const expiry = start("expire", [id]);
  expiry.stdin.end();
  const [output, [code]] = await Promise.all([text(expiry.stdout), once(expiry, "close")]);
  assert.equal(code, 0, output);
  assert.deepEqual((await request("list", {})).value, []);
  assert.equal(await readFile(join(source, "edited.txt"), "utf8"), "keep this");
  await Promise.all([run, timer].map(path => assert.rejects(stat(path), { code: "ENOENT" })));
  assert.equal(JSON.parse(await readFile(join(fixture, ".runfn", "records", id + ".json"), "utf8")).state, "stopped");
});

test("SSH uses a later proposal with no journal and caps a proposed lease at the hard end", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { request, start, activeAllocation, fakeSystemctl, units } = await hostFixture(t);
  await fakeSystemctl('if [ "$2" = show ]; then printf "LoadState=not-found\n"; fi');
  const end = Date.now() + 60_000;
  for (const leased of [false, true]) {
    const { id, run } = await activeAllocation(`test-missing-journal-${leased}`, leased
      ? { expiresAt: end, leaseMs: 90_000, leaseExpiresAt: 1 }
      : { expiresAt: 1, request: { lifetime: "persistent" } });
    await writeFile(join(run, "deadline.json"), JSON.stringify(leased
      ? { expiresAt: end, leaseExpiresAt: end + 30_000 }
      : { expiresAt: end }));
    const { value } = await request("get", { id });
    assert.equal(value.expiresAt, end);
    if (leased) assert.equal(value.leaseExpiresAt, end);
    const expiry = start("expire", [id]);
    expiry.stdin.end();
    const [output, [code]] = await Promise.all([text(expiry.stdout), once(expiry, "close")]);
    assert.equal(code, 0, output);
    const calendar = new Date(end).toISOString().replace("T", " ").replace("Z", " UTC");
    assert.ok((await readFile(join(units, `runfn-expire-${id}.timer`), "utf8")).includes(`OnCalendar=${calendar}\n`));
  }
});

test("SSH checks the supervisor before settling either kind of stop without a record", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { request, activeAllocation, fakeSystemctl, fixture, units } = await hostFixture(t);
  await fakeSystemctl([
    'case "$2:$3" in',
    '  stop:runfn-*.service) [ "$RUNFN_TEST_BUSY" = 1 ] || rm -f -- "$HOME/test-active";;',
    '  show:runfn-*.service) if [ -e "$HOME/test-active" ]; then printf "ActiveState=active\\nMainPID=42\\nControlPID=0\\n";',
    '    else printf "ActiveState=inactive\\nMainPID=0\\nControlPID=0\\n"; fi;;',
    'esac',
  ].join("\n"));
  for (const byOperation of [false, true]) {
    const operationId = `test-missing-record-${byOperation}`;
    const { id, source } = await activeAllocation(operationId);
    const target = byOperation ? { operationId } : { id };
    const active = join(fixture, "test-active");
    const guard = join(units, `runfn-expire-${id}.service`);
    await unlink(join(fixture, ".runfn", "records", id + ".json"));
    await writeFile(active, "test active");
    await writeFile(guard, "[Service]\n");
    await writeFile(join(source, "edited.txt"), "keep this");
    assert.equal((await request("stop", target, [], { RUNFN_TEST_BUSY: "1" })).code, "STOP_FAILED");
    assert.equal(await readFile(guard, "utf8"), "[Service]\n");
    assert.deepEqual(await request("stop", target), { ok: true });
    await Promise.all([active, guard].map(path => assert.rejects(stat(path), { code: "ENOENT" })));
    assert.equal(await readFile(join(source, "edited.txt"), "utf8"), "keep this");
  }
});

test("SSH rejects an oversized allocation record before creating it", async (t) => {
  const { request, activeAllocation, fixture } = await hostFixture(t);
  await activeAllocation("test-existing");
  const root = join(fixture, ".runfn");
  const files = await readdir(root);
  const bin = join(fixture, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const reply = await request("create", {
    idempotencyKey: "test-oversized-record", maxLifeMs: 60_000, metadata: { fixture: "a".repeat(8 * 1024 * 1024) },
  }, ["locked"], env);
  assert.deepEqual(reply, { ok: false, code: "INVALID_INPUT", mayHaveRun: false });
  assert.deepEqual(await readdir(root), files);
  assert.equal((await request("list", {}, ["locked"])).value.length, 1);
});

test("SSH enforces the file byte limit during a read of a growing file", { skip: process.platform !== "linux" }, async (t) => {
  const { activeAllocation } = await hostFixture(t);
  const { source } = await activeAllocation("test-growing-file");
  const file = join(source, "sample.bin");
  const max = 64 * 1024 * 1024;
  await writeFile(file, "");
  await truncate(file, max / 2);
  const module = new URL("../dist/file-transfer.mjs", import.meta.url);
  const transfer = spawn(process.execPath, ["--input-type=module", "-e",
    `import { transferFile } from ${JSON.stringify(module.href)}; await transferFile(process.argv[1], "read", "sample.bin", {});`,
    source], { stdio: ["ignore", "pipe", "ignore"], signal: AbortSignal.timeout(8_000) });
  const closed = once(transfer, "close");
  try {
    await once(transfer.stdout, "readable");
    await truncate(file, max + 8192);
    let bytes = 0;
    for await (const part of transfer.stdout) bytes += part.length;
    assert.ok(bytes <= max, `received ${bytes} bytes after the file grew`);
    assert.equal((await closed)[0], 1);
  } finally {
    transfer.stdout.destroy();
    await closed;
  }
});

test("SSH refuses a file upload above the host limit without replacing the file", {
  skip: process.platform !== "linux", timeout: 12_000,
}, async (t) => {
  const { start, activeAllocation } = await hostFixture(t);
  const { source, id } = await activeAllocation("test-large-upload");
  const destination = join(source, "upload.bin");
  await writeFile(destination, "existing file");
  const upload = start("transfer", [id, "write", "upload.bin"]);
  const frameSize = 64 * 1024;
  const frame = Buffer.alloc(frameSize + 4);
  frame.writeUInt32BE(frameSize);
  const oversized = Buffer.from([0, 0, 0, 1, 65]);
  const finished = once(upload, "close");
  const sent = pipeline(Readable.from([...Array(1024).fill(frame), oversized, Buffer.alloc(4)]), upload.stdin);
  const [[code]] = await Promise.all([finished, sent.catch(() => undefined)]);
  assert.equal(code, 1);
  assert.equal(await readFile(destination, "utf8"), "existing file");
  assert.deepEqual(await readdir(source), ["upload.bin"]);
});

test("SSH transfers keep using the opened parent when a workspace folder is replaced", {
  skip: process.platform !== "linux",
}, async (t) => {
  for (const verb of ["read", "write", "archiveDownload", "archiveUpload"]) await t.test(verb, async (subtest) => {
    const { fixture, activeAllocation } = await hostFixture(subtest);
    const { source } = await activeAllocation("test-parent-replaced");
    const parent = join(source, "parent");
    const moved = join(source, "moved");
    const sibling = join(fixture, "sibling");
    const archive = verb.startsWith("archive");
    const leaf = archive ? "folder" : "file";
    await mkdir(parent);
    await mkdir(sibling);
    let input;
    if (archive) {
      const archiveSource = verb === "archiveDownload" ? join(parent, leaf) : join(fixture, "archive");
      await mkdir(archiveSource);
      await writeFile(join(archiveSource, "file"), "inside");
      if (verb === "archiveUpload") input = await buffer(encodeFile(await packFolder(archiveSource), AbortSignal.timeout(5000)));
    } else {
      await writeFile(join(parent, leaf), "inside");
      await writeFile(join(sibling, leaf), "other");
      if (verb === "write") input = Buffer.from([0, 0, 0, 1, 65, 0, 0, 0, 0]);
    }
    const module = new URL("../dist/file-transfer.mjs", import.meta.url);
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs/promises";
      import { basename } from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      import { transferFile } from ${JSON.stringify(module.href)};
      let swapped = false;
      for (const method of ["open", "lstat"]) {
        const real = fs[method];
        fs[method] = async (path, ...args) => {
          const checked = await real(path, ...args);
          if (!swapped && basename(path) === "parent") {
            swapped = true;
            await fs.rename(${JSON.stringify(parent)}, ${JSON.stringify(moved)});
            await fs.symlink(${JSON.stringify(sibling)}, ${JSON.stringify(parent)});
          }
          return checked;
        };
      }
      syncBuiltinESMExports();
      await transferFile(${JSON.stringify(source)}, ${JSON.stringify(verb)}, "parent/${leaf}", {});
      if (!swapped) throw new Error("The test did not replace the parent");
    `], { stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(8_000) });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const [output, errors, [code]] = await Promise.all([buffer(child.stdout), text(child.stderr), once(child, "close")]);
    assert.equal(code, 0, errors);
    if (verb === "read") assert.equal(output.toString(), "inside");
    if (verb === "write") assert.equal(await readFile(join(moved, leaf), "utf8"), "A");
    if (verb === "archiveUpload") assert.equal(await readFile(join(moved, leaf, "file"), "utf8"), "inside");
    if (verb === "archiveDownload") {
      const dest = join(fixture, "download");
      await unpackFolder(new Blob([output]).stream(), dest);
      assert.equal(await readFile(join(dest, "file"), "utf8"), "inside");
    }
    if (archive) assert.deepEqual(await readdir(sibling), []);
    else assert.equal(await readFile(join(sibling, leaf), "utf8"), "other");
  });
});

test("SSH transfers and stops allocations with deeply nested paths", {
  skip: process.platform !== "linux",
}, async (t) => {
  const paths = [
    ["descriptor limit", [...Array(63).fill("dir"), "file"].join("/")],
    ["absolute path limit", [...Array(20).fill("x".repeat(200)), "file"].join("/")],
  ];
  for (const [reason, path] of paths) await t.test(reason, async (subtest) => {
    const { request, start, activeAllocation, fakeSystemctl } = await hostFixture(subtest);
    await fakeSystemctl("exit 0");
    const { id, source } = await activeAllocation("test-deep-transfer", { unitStopped: true });
    if (reason === "absolute path limit") assert.ok(Buffer.byteLength(join(source, path)) >= 4096);
    const upload = start("transfer", [id, "write", path], {}, 64);
    upload.stdin.end(Buffer.from([0, 0, 0, 1, 65, 0, 0, 0, 0]));
    assert.equal((await once(upload, "close"))[0], 0);
    assert.deepEqual(await request("stop", { id }, ["locked"]), { ok: true });
    await assert.rejects(stat(source), { code: "ENOENT" });
  });
});

test("a stalled SSH transfer lets a lease renew while serializing writes to its allocation", {
  skip: process.platform !== "linux", timeout: 10_000,
}, async (t) => {
  const { request, start, activeAllocation } = await hostFixture(t);
  const leaseExpiresAt = Date.now() + 60_000;
  const { id, run, source } = await activeAllocation("test-transfer", { leaseExpiresAt, leaseMs: 90_000 });
  const upload = start("transfer", [id, "write", "sample.txt"]);
  const finished = once(upload, "close");
  const wait = AbortSignal.timeout(4_000);
  try {
    upload.stdin.write(Buffer.from([0, 0, 0, 1, 65]));
    while (!(await readdir(source)).some((file) => file.startsWith(".runfn-write-"))) {
      await delay(10, undefined, { signal: wait });
    }
    const deadline = leaseExpiresAt + 5_000;
    const renewal = request("renew", { id, deadline });
    const proposal = join(run, "deadline.json");
    let observed;
    while (!observed) {
      observed = await readFile(proposal, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!observed) await delay(10, undefined, { signal: wait });
    }
    const journal = join(run, "supervisor.json");
    await writeFile(journal + ".tmp", JSON.stringify({ deadline: JSON.parse(observed) }));
    await rename(journal + ".tmp", journal);
    assert.deepEqual(await renewal, { ok: true, value: deadline });
    const competing = start("transfer", [id, "write", "sample.txt"]);
    const otherFinished = once(competing, "close");
    competing.stdin.end(Buffer.from([0, 0, 0, 1, 66, 0, 0, 0, 0]));
    upload.stdin.end(Buffer.alloc(4));
    assert.equal((await finished)[0], 0);
    assert.equal((await otherFinished)[0], 0);
    assert.equal(await readFile(join(source, "sample.txt"), "utf8"), "B");
  } finally {
    if (!upload.stdin.writableEnded) upload.stdin.end();
    await finished;
  }
});

for (const confirmed of [false, true]) {
  test(`a stalled SSH transfer ends at its ${confirmed ? "supervisor-confirmed extension" : "lease deadline"}`, {
    skip: process.platform !== "linux", timeout: 8_000,
  }, async (t) => {
    const { activeAllocation, start, request } = await hostFixture(t);
    const now = Date.now();
    const expiresAt = now + 15_000;
    const leaseExpiresAt = now + 1_500;
    const { id, run, source } = await activeAllocation("test-transfer-expiry", { expiresAt, leaseExpiresAt, leaseMs: 3_000 });
    const upload = start("transfer", [id, "write", "sample.txt"]);
    const finished = once(upload, "close");
    const watchdog = new AbortController();
    const readyBy = AbortSignal.timeout(1_200);
    try {
      upload.stdin.write(Buffer.from([0, 0, 0, 1, 65]));
      while (!(await readdir(source)).some((file) => file.startsWith(".runfn-write-"))) {
        await delay(10, undefined, { signal: readyBy });
      }
      const deadline = confirmed ? leaseExpiresAt + 1_500 : leaseExpiresAt;
      if (confirmed) {
        const journal = join(run, "supervisor.json");
        await writeFile(journal + ".tmp", JSON.stringify({ deadline: { expiresAt, leaseExpiresAt: deadline } }));
        await rename(journal + ".tmp", journal);
        await delay(Math.max(0, leaseExpiresAt - Date.now() + 150));
        assert.equal(upload.exitCode, null);
        assert.equal((await request("get", { id })).value.leaseExpiresAt, deadline);
      }
      const [code] = await Promise.race([
        finished,
        delay(Math.max(0, deadline - Date.now()) + 1_000, undefined, { signal: watchdog.signal })
          .then(() => assert.fail("lease expiry left the transfer open")),
      ]);
      assert.equal(code, 1);
      assert.deepEqual(await readdir(source), []);
      assert.equal((await request("get", { id })).code, "NOT_FOUND");
    } finally {
      watchdog.abort();
      if (!upload.stdin.destroyed) upload.stdin.end();
      await finished;
    }
  });
}

test("SSH apply preserves the accepted service plan when a replacement is invalid", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { request, activeAllocation } = await hostFixture(t);
  const { id, run } = await activeAllocation("test-service");
  const plan = {
    operationId: "test-service-first", generation: 1, argv: ["test-service"], cwd: ".", env: {}, port: 8080,
  };
  const apply = (options) => request("apply", { id, options });
  assert.equal((await apply(plan)).value.generation, 1);
  const previous = await readFile(join(run, "service.json"), "utf8");
  const replacement = { ...plan, generation: 2, operationId: "test-service-next" };
  for (const invalid of [
    { ...replacement, env: { "not a variable": "fixture" } },
    { ...replacement, cwd: "missing" },
    { ...replacement, argv: ["test-service", "x".repeat(64 * 1024)] },
    { ...replacement, operationId: plan.operationId },
  ]) {
    assert.deepEqual(await apply(invalid), { ok: false, code: "INVALID_INPUT", mayHaveRun: false });
    assert.equal(await readFile(join(run, "service.json"), "utf8"), previous);
  }
  assert.equal((await apply(replacement)).value.generation, 2);
});

test("busy SSH expiry reports a retryable failure and later removes the allocation", {
  skip: process.platform !== "linux", timeout: 10_000,
}, async (t) => {
  const { fixture, start, request, activeAllocation } = await hostFixture(t);
  const { id, source } = await activeAllocation("test-expiry", { expiresAt: 1, unitStopped: true });
  const bin = join(fixture, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "systemctl"), '#!/bin/sh\ntest "$2" = disable || test "$2" = daemon-reload\n', { mode: 0o700 });
  await writeFile(join(bin, "flock"), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const busy = start("expire", [id], env);
  busy.stdin.end();
  const [reply, [code]] = await Promise.all([text(busy.stdout), once(busy, "close")]);
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(reply), { ok: false, code: "PROVIDER_BUSY", mayHaveRun: false });
  assert.deepEqual(await readdir(source), []);
  await rm(join(bin, "flock"));

  const retry = start("expire", [id], env);
  retry.stdin.end();
  const [output, [retried]] = await Promise.all([text(retry.stdout), once(retry, "close")]);
  assert.equal(retried, 0, output);
  await assert.rejects(readdir(source), { code: "ENOENT" });
  assert.deepEqual(await request("list", {}), { ok: true, value: [] });
});

test("SSH can renew a second machine while expired machine cleanup waits for systemd", {
  skip: process.platform !== "linux", timeout: 12_000,
}, async (t) => {
  const { fixture, start, request, activeAllocation } = await hostFixture(t);
  const { id } = await activeAllocation("test-slow-expiry", { expiresAt: 1 });
  const leaseExpiresAt = Date.now() + 30_000;
  const next = await activeAllocation("test-renew-during-expiry", { leaseMs: 60_000, leaseExpiresAt });
  const marker = join(fixture, "test-systemd-stop");
  await writeFile(join(fixture, "systemctl"), [
    "#!/bin/sh",
    'case "$2" in',
    '  stop) touch "$HOME/test-systemd-stop"; while [ -e "$HOME/test-systemd-stop" ]; do sleep 0.05; done;;',
    '  show) printf "ActiveState=inactive\\nMainPID=0\\nControlPID=0\\n";;',
    '  disable|daemon-reload) exit 0;;',
    '  *) exit 1;;',
    'esac',
    '',
  ].join("\n"), { mode: 0o700 });
  const expiry = start("expire", [id], { PATH: `${fixture}:${process.env.PATH}` });
  expiry.stdin.end();
  const finished = once(expiry, "close");
  let renewal;
  try {
    const readyBy = AbortSignal.timeout(4_000);
    while (!(await readdir(fixture)).includes("test-systemd-stop")) await delay(10, undefined, { signal: readyBy });
    const deadline = leaseExpiresAt + 5_000;
    renewal = request("renew", { id: next.id, deadline });
    const until = AbortSignal.timeout(2_000);
    while (!(await readdir(next.run)).includes("deadline.json")) await delay(10, undefined, { signal: until });
    const proposal = JSON.parse(await readFile(join(next.run, "deadline.json"), "utf8"));
    await writeFile(join(next.run, "supervisor.json"), JSON.stringify({ deadline: proposal }));
    assert.deepEqual(await renewal, { ok: true, value: deadline });
    assert.equal(expiry.exitCode, null);
  } finally {
    await rm(marker, { force: true });
    assert.equal((await finished)[0], 0);
    await renewal;
  }
});

test("SSH recovery stops the program and retains edited project files through retries and expiry", async (t) => {
  const { fixture, request } = await hostFixture(t);
  const operationId = "test-recover-create";
  const id = createHash("sha256").update(operationId).digest("hex").slice(0, 32);
  const root = join(fixture, ".runfn");
  const allocation = join(root, id);
  const units = join(fixture, ".config", "systemd", "user");
  const bin = join(fixture, "bin");
  await mkdir(root, { mode: 0o700 });
  await Promise.all([join(root, "records"), join(allocation, "run"), join(allocation, "src"), units, bin]
    .map((dir) => mkdir(dir, { recursive: true })));
  const unit = join(units, `runfn-${id}.service`);
  const edited = join(allocation, "src", "main.js");
  const active = join(fixture, "test-program-active");
  await Promise.all([
    writeFile(edited, "test edit saved on the other machine\n"),
    writeFile(unit, "test generated unit"),
    writeFile(active, "test program is running"),
    writeFile(join(allocation, "run", "command.json"), "test runtime state"),
    writeFile(join(root, "records", id + ".json"), JSON.stringify({
      id, request: { idempotencyKey: operationId }, expiresAt: 1, port: 8080, state: "active",
    })),
    writeFile(join(bin, "systemctl"), [
      "#!/bin/sh",
      'case "$2" in',
      '  stop) rm -- "$RUNFN_TEST_ACTIVE";;',
      '  show) test ! -e "$RUNFN_TEST_ACTIVE" && printf "ActiveState=inactive\\nMainPID=0\\nControlPID=0\\n";;',
      "  disable|daemon-reload) exit 0;;",
      "  *) exit 1;;",
      "esac",
      "",
    ].join("\n"), { mode: 0o700 }),
  ]);
  const env = { PATH: `${bin}:${process.env.PATH}`, RUNFN_TEST_ACTIVE: active };
  const expected = { ok: true, value: allocation };
  assert.deepEqual(await request("stop", { operationId, keepFiles: true }, ["locked"], env), expected);
  await Promise.all([active, unit, join(allocation, "run")].map((file) => assert.rejects(readFile(file), { code: "ENOENT" })));
  assert.deepEqual(await request("stop", { id }, ["locked"], env), expected);
  assert.deepEqual(await request("expireLocked", undefined, [id], env), expected);
  assert.equal(await readFile(edited, "utf8"), "test edit saved on the other machine\n");
});
