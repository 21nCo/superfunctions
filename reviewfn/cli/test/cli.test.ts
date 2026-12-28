import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256, DEFAULT_CONFIG, DEFAULT_POLICY, FileArtifactStore, PanelCoordinator, ReviewCoordinator, type Evidence } from "@superfunctions/reviewfn-core";
import { FakeHarnessAdapter, FakePanelHarness, FakeSourceControlAdapter, slotOutput } from "@superfunctions/reviewfn-testing";
import { reproductionVerified } from "../../core/src/validator.js";
import { initializeConfiguration, loadConfig } from "../src/config.js";
import { LocalIsolatedExecutionAdapter, runProcess } from "../src/execution.js";
import { isolatedFixture, overlappingCredentialOutput, stdoutEnd } from "./fixtures/rev37-isolated.mjs";
const exec = promisify(execFile);
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "reviewfn-cli-test-")); roots.push(root);
  await exec("git", ["init", "-q", "--template=", root]);
  await writeFile(path.join(root, "README.md"), "fixture\n");
  await writeFile(path.join(root, ".gitattributes"), "README.md export-ignore\n");
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["-c", "user.name=ReviewFn", "-c", "user.email=reviewfn@example.invalid", "commit", "-qm", "fixture"], { cwd: root });
  const head = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  return { root, head, store: new FileArtifactStore(path.join(root, "artifacts")) };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }))); delete process.env.REVIEWFN_TEST_SECRET; });
it("initializes defaults without overwriting", async () => {
  const { root } = await fixture();
  expect(await initializeConfiguration(root)).toHaveLength(2);
  expect((await loadConfig(path.join(root, ".reviewfn/config.json"))).version).toBe(1);
  await expect(initializeConfiguration(root)).rejects.toThrow(/overwrite/);
});

it.each(["single review", "panel"] as const)("%s masks named run credentials in both stored test streams", async kind => {
  const { root, head } = await fixture();
  const harness = { adapter: "fake", version: "1" };
  const environment = { FIXTURE_RUN_CREDENTIAL: "test-run-credential", FIXTURE_SLOT_CREDENTIAL: "test-slot-credential" };
  const inference = { provider: "fake", model: "fixture", auth: "none", credentialEnv: "FIXTURE_RUN_CREDENTIAL" };
  const argv = ["fixture-check"];
  const values = kind === "panel" ? Object.values(environment) : [environment.FIXTURE_RUN_CREDENTIAL];
  const diagnostic = `Failure before ${values.join(", ")} after\n`;
  const { host, store, retained } = isolatedFixture({
    setup: { start: { stdout: diagnostic, stderr: "reviewfn:archive:ready\n" + diagnostic } },
  });
  const execution = new LocalIsolatedExecutionAdapter(store, host);
  const dependencies = { sourceControl: new FakeSourceControlAdapter({ baseCommit: head, headCommit: head, changedPaths: [] }), contexts: [], execution, artifacts: store };
  const config = { ...DEFAULT_CONFIG, harness, inference, context: [], execution: { ...DEFAULT_CONFIG.execution, tests: [argv] } };
  const request = { root, base: head, head, config, policy: DEFAULT_POLICY };
  if (kind === "panel") {
    await new PanelCoordinator({ ...dependencies, harnesses: [new FakePanelHarness()], environment }).run({
      ...request,
      panelPolicy: {
        version: 1, quorum: { stage1: 1, stage2: 0 }, requirementsSlot: null, incremental: "full",
        slots: [{ id: "fixture", stage: 1, harness, inference: { ...inference, credentialEnv: "FIXTURE_SLOT_CREDENTIAL" }, lens: "general", budget: { timeoutMs: 5_000, maxOutputBytes: 10_000 } }],
      },
    });
  } else {
    vi.stubEnv("FIXTURE_RUN_CREDENTIAL", environment.FIXTURE_RUN_CREDENTIAL);
    try {
      await new ReviewCoordinator({ ...dependencies, harness: new FakeHarnessAdapter(slotOutput()) }).run(request);
    } finally {
      vi.unstubAllEnvs();
    }
  }
  const expected = `Failure before ${values.map(() => "[REDACTED]").join(", ")} after\n`;
  for (const stream of ["stdout", "stderr"]) {
    const logs = [...retained].filter(([id]) => id.startsWith(`test-${stream}-`));
    expect(logs.map(([, bytes]) => bytes.toString())).toEqual([expected]);
  }
});

it("retains gate evidence through the CLI execution adapter and file artifact store", async () => {
  const { root, head, store } = await fixture();
  const { request, host } = isolatedFixture({
    execution: {
      stdout: overlappingCredentialOutput,
      stderr: `reviewfn:exec:1\n${overlappingCredentialOutput}\nreviewfn:exit:0\n`,
    },
  });
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate({ ...request, root, commit: head });
  expect(receipt.terminal).toEqual({ status: "completed", exitCode: 0 });
  expect(receipt.commit).toBe(head);
  if (!("stdout" in receipt)) throw new Error("Gate log reference is missing.");
  const redacted = "token [REDACTED] [REDACTED]";
  for (const [kind, reference, expected] of [
    ["test-stdout", receipt.stdout, redacted],
    ["test-stderr", receipt.stderr, `${redacted}\n`],
  ] as const) {
    expect(await store.get(reference.id)).toEqual(Buffer.from(expected));
    const digest = sha256(expected);
    expect(reference).toEqual({ id: `${kind}-${digest}`, digest });
  }
});
it.each([
  { name: "short archive", failAt: 0, outcomes: [false] },
  { name: "command exit", failAt: -1, outcomes: [true] },
  { name: "short archive after a completed command", failAt: 1, outcomes: [true, false] },
  { name: "missing archive after a completed command", failAt: 1, outcomes: [true, false], missing: "archive" },
  { name: "attach spawn failure after a completed command", failAt: 1, outcomes: [true, false], missing: "docker" },
])("distinguishes legacy reproduction evidence for $name with exit 125", async ({ failAt, outcomes, missing }) => {
  let attached = 0;
  const { request, host, calls } = isolatedFixture({
    execution: { exitCode: 125 },
    setup: { start: () => !missing && attached++ === failAt ? { stdout: "", stderr: "" } : {} },
  });
  const { root, head, store } = await fixture();
  const argv = ["node", "-e", "process.exit(125)"];
  const commands = failAt === -1 ? [argv] : [...outcomes.map(() => argv), argv];
  const runWithMissingDocker: typeof runProcess = async (...parameters) => {
    const [, args, cwd, timeout, budget, signal, capture] = parameters;
    if (args[0] !== "start" || attached++ !== failAt) return host.runProcess(...parameters);
    const descriptor = await open(path.join(root, "README.md"), "r");
    try {
      return await runProcess(path.join(root, "missing-docker"), args, cwd, timeout, budget, signal, { ...capture, stdin: descriptor.fd });
    } finally {
      await descriptor.close();
    }
  };
  // A real open failure must stop the attach before this command can run.
  let opened = 0;
  const openWithMissingArchive = (file: string, flags: "r") => opened++ === failAt ? open(path.join(root, "missing.tar"), flags) : host.open(file, flags);
  const adapter = new LocalIsolatedExecutionAdapter(store, missing === "docker" ? { ...host, runProcess: runWithMissingDocker }
    : missing === "archive" ? { ...host, open: openWithMissingArchive } : host);
  const receipts = await adapter.run(root, head, commands, request.policy);
  expect(receipts.map(receipt => receipt.exitCode)).toEqual(outcomes.map(reproduced => reproduced ? 125 : null));
  expect(calls.filter(call => call.step === "rm")).toHaveLength(outcomes.length);
  if (missing === "archive") expect(calls.filter(call => call.step === "start")).toHaveLength(failAt);
  for (const [index, receipt] of receipts.entries()) {
    if (!outcomes[index]) {
      expect(receipt).toMatchObject({ stdoutArtifact: undefined, stderrArtifact: undefined });
      expect(receipt.limitations).toContain("Isolated test setup failed before archive delivery was confirmed.");
    }
    const evidence: Evidence = { id: "fixture-test", kind: "test", description: "Fixture command", receiptId: receipt.id };
    expect(await reproductionVerified([evidence.id], new Map([[evidence.id, evidence]]), receipts, head, store)).toBe(outcomes[index]);
  }
});
it.each(["create", "open", "start", "close", "synchronous close"] as const)("keeps earlier legacy receipts when command 2 rejects at %s", async step => {
  const { request, host, store, calls, descriptors } = isolatedFixture();
  const rejection = new Error(`fixture ${step} rejection`);
  const seen = { create: 0, open: 0, start: 0, close: 0 };
  const closing = step === "close" || step === "synchronous close";
  const adapter = new LocalIsolatedExecutionAdapter(store, {
    ...host,
    runProcess: (...parameters: Parameters<typeof runProcess>) => {
      const action = parameters[1][0];
      if ((action === "create" || action === "start") && action === step && seen[action]++ === 1) return Promise.reject(rejection);
      return host.runProcess(...parameters);
    },
    open: async (file: string, flags: "r") => {
      if (step === "open" && seen.open++ === 1) throw rejection;
      const handle = await host.open(file, flags);
      if (!closing || seen.close++ !== 1) return handle;
      if (step === "synchronous close") return { fd: handle.fd, close: () => { void handle.close(); throw rejection; } };
      return { fd: handle.fd, close: async () => { await handle.close(); throw rejection; } };
    },
  });
  const argv = ["node", "-e", "process.exit(0)"];
  const receipts = await adapter.run(request.root, request.commit, [argv, argv, argv], request.policy);
  expect(receipts).toHaveLength(2);
  const [first, second] = receipts;
  expect(first.exitCode).toBe(0);
  expect(first.stdoutArtifact).toBeDefined();
  expect(first.stderrArtifact).toBeDefined();
  expect(second).toMatchObject({ exitCode: null, canceled: false });
  if (closing) {
    // The resolved capture is kept, but a descriptor cleanup failure cannot support an exit code.
    expect(second.stdoutArtifact).toBeDefined();
    expect(second.limitations).toContain("Isolated test archive descriptor could not be closed.");
    expect(second.limitations).not.toContain("Isolated test setup failed before archive delivery was confirmed.");
  } else {
    expect(second).toMatchObject({ stdoutArtifact: undefined, stderrArtifact: undefined });
    expect(second.limitations).toContain("Isolated test setup failed before archive delivery was confirmed.");
  }
  // Each created container is removed, including the one whose step rejected.
  expect(calls.filter(call => call.step === "rm")).toHaveLength(2);
  expect(descriptors.every(descriptor => descriptor.closed)).toBe(true);
});
it("reports a gate archive descriptor close rejection as cleanup without proof", async () => {
  const { request, host, store, retained } = isolatedFixture({ execution: { exitCode: 7 } });
  const adapter = new LocalIsolatedExecutionAdapter(store, {
    ...host,
    open: async (file: string, flags: "r") => {
      const handle = await host.open(file, flags);
      return { fd: handle.fd, close: async () => { await handle.close(); throw new Error("fixture close rejection"); } };
    },
  });
  const receipt = await adapter.runGate(request);
  expect(receipt.terminal).toEqual({ status: "crashed", reason: "cleanup", exitCode: 7 });
  expect(receipt.cleanup).toEqual({ archive: "failed" });
  expect("stdout" in receipt).toBe(false);
  expect(retained.size).toBe(0);
});
it("archives non-UTF-8 paths and tolerates undecodable setup diagnostics in both paths", async () => {
  const { root, head, store } = await fixture();
  const git = { cwd: root, timeout: 5_000 };
  const blob = (await exec("git", ["rev-parse", `${head}:README.md`], git)).stdout.trim();
  const makeTree = exec("git", ["mktree", "-z"], git);
  makeTree.child.stdin!.end(Buffer.concat([Buffer.from(`100644 blob ${blob}\tfile-`), Buffer.from([0xff, 0])]));
  const tree = (await makeTree).stdout.trim();
  const commit = (await exec("git", ["-c", "user.name=ReviewFn", "-c", "user.email=reviewfn@example.invalid", "commit-tree", tree, "-p", head, "-m", "fixture path"], git)).stdout.trim();
  await exec("git", ["config", "--local", "core.quotePath", "false"], git);

  const { request, host, image } = isolatedFixture();
  const adapter = new LocalIsolatedExecutionAdapter(store, {
    mkdtemp, mkdir, writeFile, stat, rm, open: host.open,
    runProcess: (tool, args, cwd, timeout, budget, signal) => {
      if (tool === "git") return runProcess(tool, args, cwd, timeout, budget, signal);
      if (args[0] === "image") {
        const inspect = "console.log(process.argv[1]); process.stderr.write(Buffer.from([255]));";
        return runProcess(process.execPath, ["-e", inspect, image], cwd, timeout, budget, signal);
      }
      return host.runProcess(tool, args, cwd, timeout, budget, signal);
    },
  });
  const receipt = await adapter.runGate({ ...request, root, commit });
  expect(receipt.terminal).toEqual({ status: "completed", exitCode: 0 });
  const [legacy] = await adapter.run(root, commit, [["true"]], request.policy);
  expect(legacy).toMatchObject({ commit, exitCode: 0 });
});
describe.skipIf(process.platform === "win32")("isolated gate supervisor", () => {
  const started = "reviewfn:exec:1\n";
  it.each([
    { name: "normal exit", args: ["true"], code: 0 },
    { name: "child exit 126", args: ["sh", "-c", "exit 126"], code: 126 },
    { name: "child exit 137", args: ["sh", "-c", "exit 137"], code: 137 },
    { name: "non-executable path", args: [], candidate: "absolute", mode: 0o644, code: 127, record: "reviewfn:exec:0:EACCES\n" },
    { name: "non-executable PATH match", args: [], candidate: "search", mode: 0o644, code: 127, record: "reviewfn:exec:0:EACCES\n" },
    { name: "missing interpreter by path", args: [], candidate: "absolute", interpreter: "/reviewfn-missing-interpreter", code: 127, record: "reviewfn:exec:0:ENOEXEC\n" },
    { name: "missing interpreter via PATH", args: [], candidate: "search", interpreter: "/reviewfn-missing-interpreter", code: 127, record: "reviewfn:exec:0:ENOEXEC\n" },
    { name: "later PATH candidate", args: [], candidate: "search", interpreter: "/reviewfn-missing-interpreter", fallback: true, code: 0 },
    { name: "archive setup failure", args: ["true"], code: 125, tarStatus: 1 },
    ...["/bin/sh", "/bin/dash"].filter(shell => existsSync(shell)).flatMap(shell => [
      ...[
        { location: "by path", candidate: "absolute", fallback: false },
        { location: "via PATH", candidate: "search", fallback: false },
        { location: "before a runnable PATH match", candidate: "search", fallback: true },
      ].map(({ location, candidate, fallback }) => ({
        name: `dangling symlink ${location} under ${shell}`, shell, args: [], candidate, dangling: true, fallback,
        code: fallback ? 0 : 127, record: fallback ? undefined : "reviewfn:exec:0:ENOEXEC\n",
      })),
      { name: `literal arguments under ${shell}`, shell, args: ["printf", "%s", "two words $(echo literal)"], code: 0, stdout: "two words $(echo literal)" },
      { name: `missing command under ${shell}`, shell, args: ["reviewfn-fixture-missing-tool"], code: 127, record: "reviewfn:exec:0:ENOENT\n" },
      { name: `child killed by a signal under ${shell}`, shell, args: [process.execPath, "-e", "require('node:fs').writeSync(1, 'before signal'); process.kill(process.pid, 'SIGKILL')"], code: 124, record: "reviewfn:signal:SIGKILL\n", stdout: "before signal" },
      ...[{ code: 124, diagnostic: "reviewfn:signal:SIGKILL\n" }, { code: 127, diagnostic: "reviewfn:exec:0:ENOENT\n" }].map(({ code, diagnostic }) => ({
        name: `child exit ${code} with a matching diagnostic under ${shell}`, shell,
        args: ["sh", "-c", 'printf "%s" "$1" >&2; exit "$2"', "fixture-child", diagnostic, String(code)],
        code, diagnostic,
      })),
    ]),
  ])("reports $name", async ({ args, code, candidate, mode: fileMode = 0o755, interpreter = "/bin/sh", dangling, fallback, diagnostic = "", record = `reviewfn:exit:${code}\n`, shell = "/bin/sh", stdout = "", tarStatus = 0 }) => {
    const { request, host, store, calls, image } = isolatedFixture();
    await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
    const create = calls.find(({ args }) => args[0] === "create");
    if (!create) throw new Error("Gate fixture did not create a container.");
    const [, mode, script, wrapperName, extractor, archiveSize, supervisor] = create.args.slice(create.args.indexOf(image) + 1);
    let command = args;
    let searchPath = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
    if (candidate) {
      const bin = await mkdtemp(path.join(tmpdir(), "reviewfn-wrapper-bin-"));
      roots.push(bin);
      const filename = "reviewfn-fixture-tool";
      const executable = path.join(bin, filename);
      if (dangling) await symlink("missing-target", executable);
      else await writeFile(executable, `#!${interpreter}\nexit 0\n`, { mode: fileMode });
      if (fallback) {
        const later = path.join(bin, "later");
        await mkdir(later);
        await writeFile(path.join(later, filename), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        searchPath = `${later}:${searchPath}`;
      }
      searchPath = `${bin}:${searchPath}`;
      command = [candidate === "absolute" ? executable : filename];
    }
    const wrapper = exec(shell, [mode, `node() { return ${tarStatus}; }\n${script}`, wrapperName, extractor, archiveSize, supervisor, ...command], { timeout: 5_000, env: { PATH: searchPath } });
    wrapper.child.stdin!.end();
    const streams = { stdout: tarStatus ? "" : stdout + stdoutEnd, stderr: tarStatus ? "" : started + diagnostic + record };
    if (code === 0) await expect(wrapper).resolves.toEqual(streams);
    else await expect(wrapper).rejects.toMatchObject({ code, ...streams });
  });
});
it.skipIf(process.platform === "win32")("keeps extractor warnings out of the legacy command capture", async () => {
  const { request, host, calls, image } = isolatedFixture();
  const argv = ["printf", "%s", "literal $(echo arg)"];
  await new LocalIsolatedExecutionAdapter(undefined, host).run(request.root, request.commit, [argv], request.policy);
  const create = calls.find(({ step }) => step === "create");
  if (!create) throw new Error("Legacy fixture did not create a container.");
  const [, mode, script, ...args] = create.args.slice(create.args.indexOf(image) + 1);
  const wrapper = exec("/bin/sh", [mode, `node() { printf '%s\\n' 'fixture extractor warning' >&2; }\n${script}`, ...args], { timeout: 5_000 });
  wrapper.child.stdin!.end();
  await expect(wrapper).resolves.toEqual({ stdout: argv[2], stderr: "reviewfn:archive:ready\n" });
});
describe("process capture overflow", () => {
  const launch = "reviewfn:exec:1\n";
  const writeLaunch = `writeSync(2, ${JSON.stringify(launch)})`;
  const writeOutput = "writeSync(1, 'x'.repeat(64))";
  it.each([
    { order: "launch record first", writes: `${writeLaunch}; ${writeOutput};`, stderr: launch, stdoutBytes: 64 },
    { order: "stdout first", writes: `${writeOutput}; setTimeout(() => ${writeLaunch}, 1_000);`, stderr: "", stdoutBytes: 64 },
    { order: "launch record in an oversized stderr chunk", writes: `writeSync(2, ${JSON.stringify(launch)} + 'x'.repeat(64));`, stderr: launch, stdoutBytes: 0 },
  ])("keeps the launch prefix and counts discarded stdout with $order", async ({ writes, stderr, stdoutBytes }) => {
    const script = `const {writeSync} = require('node:fs'); ${writes}`;
    const result = await runProcess(process.execPath, ["-e", script], process.cwd(), 5_000, 32, undefined, { stderrPrefixBytes: Buffer.byteLength(launch) });
    expect(result).toMatchObject({ stderr, stdout: "", stdoutBytes, timedOut: false, outputLimited: true });
  });
});
it.each([[1, "invalidStdout"], [2, "invalidStderr"]])("distinguishes undecodable bytes from stream loss on fd %i", async (fd, flag) => {
  const script = `require('node:fs').writeSync(${fd}, Buffer.from([255]));`;
  const result = await runProcess(process.execPath, ["-e", script], process.cwd(), 2_000, 32);
  expect(result).toMatchObject({ exitCode: 0, [flag]: true, incompleteCapture: false, outputLimited: false });
});
describe.runIf(process.env.REVIEWFN_DOCKER_TESTS === "1")("Docker execution boundary", () => {
  it("binds receipt digests to the exact retained redacted log bytes", async () => {
    const { root, head, store } = await fixture();
    const receipt = (await new LocalIsolatedExecutionAdapter(store).run(root, head, [["node", "-e", "console.log('token abcdefgh');console.error('token ijklmnop')"]], DEFAULT_POLICY))[0];
    expect(receipt.exitCode).toBe(0);
    for (const [id, digest, secret] of [[receipt.stdoutArtifact!, receipt.stdoutDigest, "abcdefgh"], [receipt.stderrArtifact!, receipt.stderrDigest, "ijklmnop"]]) {
      const retained = Buffer.from((await store.get(id))!);
      expect(retained.toString()).toContain("[REDACTED]");
      expect(retained.toString()).not.toContain(secret);
      expect(sha256(retained)).toBe(digest);
    }
  }, 30_000);

  it.each(["test", "gate"] as const)("streams committed bytes to %s with EOF, no network and a read-only root", async (kind) => {
    const { root, head, store } = await fixture();
    await writeFile(path.join(root, "README.md"), "dirty\n");
    process.env.REVIEWFN_TEST_SECRET = "do-not-copy";
    const script = `const fs=require('fs'); if(process.env.REVIEWFN_TEST_SECRET)process.exit(8); if(fs.readFileSync('README.md','utf8')!=='fixture\\n')process.exit(9); try {fs.writeFileSync('/etc/escape','bad');process.exit(10)}catch{}; if(fs.existsSync('/var/run/docker.sock') || fs.existsSync('/input/source.tar'))process.exit(11); if(fs.readFileSync(0).length || process.getuid()!==65534 || process.getgid()!==65534 || process.argv[1]!=='literal $(echo arg)')process.exit(13); const net=require('net');const socket=net.connect({host:'1.1.1.1',port:443});socket.on('connect',()=>process.exit(12));socket.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),300);`;
    const argv = ["node", "-e", script, "literal $(echo arg)"];
    const { request } = isolatedFixture();
    const adapter = new LocalIsolatedExecutionAdapter(store);
    const policy = { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, testTimeoutMs: 8_000 } };
    const previousUmask = process.umask(0o077);
    try {
      if (kind === "gate") {
        const receipt = await adapter.runGate({ ...request, root, commit: head, gate: { ...request.gate, argv }, policy });
        expect(receipt).toMatchObject({ commit: head, terminal: { status: "completed", exitCode: 0 }, stdout: { digest: sha256("") } });
      } else {
        const [receipt] = await adapter.run(root, head, [argv], policy);
        expect(receipt).toMatchObject({ commit: head, exitCode: 0 });
      }
    } finally { process.umask(previousUmask); }
    expect(await readFile(path.join(root, "README.md"), "utf8")).toBe("dirty\n");
  }, 30_000);

  it.each(["test", "gate"] as const)("stops %s before command launch on a short archive ending at a tar record boundary", async (kind) => {
    const { root, head, store } = await fixture();
    const attaches: string[][] = [];
    const adapter = new LocalIsolatedExecutionAdapter(store, {
      mkdtemp, mkdir, writeFile, rm, open,
      runProcess: (...parameters: Parameters<typeof runProcess>) => {
        if (parameters[1][0] === "start") attaches.push(parameters[1]);
        return runProcess(...parameters);
      },
      stat: async (archive: string) => {
        const complete = await stat(archive);
        expect(complete.mode & 0o777).toBe(0o600);
        // Git writes a global pax record and the complete .gitattributes entry in the first 2048 bytes.
        await truncate(archive, 2048);
        return complete;
      },
    });
    const { request } = isolatedFixture();
    const argv = ["node", "-e", "console.log('fixture command reached')"];
    const policy = { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, testTimeoutMs: 8_000 } };
    if (kind === "gate") {
      const receipt = await adapter.runGate({ ...request, root, commit: head, gate: { ...request.gate, argv }, policy });
      expect(receipt.terminal).toEqual({ status: "not-run", reason: "setup" });
      expect(receipt).not.toHaveProperty("stdout");
    } else {
      const [receipt] = await adapter.run(root, head, [argv], policy);
      expect(receipt.exitCode).toBeNull();
      expect(receipt.stdoutArtifact).toBeUndefined();
      expect(receipt.limitations).toContain("Isolated test setup failed before archive delivery was confirmed.");
    }
    // The truncated archive must reach the extractor; a setup error before attach cannot satisfy this test.
    expect(attaches).toHaveLength(1);
  }, 30_000);
  it("kills detached descendants and removes containers after timeout", async () => {
    const { root, head } = await fixture();
    const policy = { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, testTimeoutMs: 1500 } };
    const receipts = await new LocalIsolatedExecutionAdapter().run(root, head, [["node", "-e", "require('child_process').spawn('node',['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1000)"]], policy);
    expect(receipts[0].timedOut).toBe(true);
    expect((await exec("docker", ["ps", "-a", "--filter", `name=reviewfn-${sha256(path.resolve(root)).slice(0, 16)}-`, "--format", "{{.Names}}"])).stdout.trim()).toBe("");
  }, 30_000);
  it("records nonzero exits and kills descendants even on parent success", async () => {
    const { root, head } = await fixture();
    const receipts = await new LocalIsolatedExecutionAdapter().run(root, head, [["node", "-e", "process.exit(125)"], ["node", "-e", "require('child_process').spawn('node',['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}).unref()"]], DEFAULT_POLICY);
    expect(receipts.map(receipt => receipt.exitCode)).toEqual([125, 0]);
    expect((await exec("docker", ["ps", "-a", "--filter", `name=reviewfn-${sha256(path.resolve(root)).slice(0, 16)}-`, "--format", "{{.Names}}"])).stdout.trim()).toBe("");
  }, 30_000);
  it("records cancellation and excessive output without passing", async () => {
    const { root, head } = await fixture();
    const policy = { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, maxOutputBytes: 1000 } };
    const receipt = (await new LocalIsolatedExecutionAdapter().run(root, head, [["node", "-e", "console.log('x'.repeat(10000))"]], policy))[0];
    expect(receipt.exitCode).not.toBe(0);
    expect(receipt.limitations).toContain("Command exceeded output budget.");
    const controller = new AbortController();
    const timer = setInterval(() => { void exec("docker", ["ps", "--filter", `name=reviewfn-${sha256(path.resolve(root)).slice(0, 16)}-`, "--format", "{{.Names}}" ]).then(result => { if (result.stdout.trim()) controller.abort(); }).catch(() => controller.abort()); }, 200);
    try {
      const receipts = await new LocalIsolatedExecutionAdapter().run(root, head, [["node", "-e", "setInterval(()=>{},1000)"]], DEFAULT_POLICY, controller.signal);
      expect(receipts[0].canceled).toBe(true);
    } finally { clearInterval(timer); }
  }, 30_000);
});
