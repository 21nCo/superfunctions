import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { sha256, DEFAULT_POLICY, FileArtifactStore } from "@superfunctions/reviewfn-core";
import { initializeConfiguration, loadConfig } from "../src/config.js";
import { LocalIsolatedExecutionAdapter } from "../src/execution.js";
import { isolatedFixture } from "./fixtures/rev37-isolated.mjs";
const exec = promisify(execFile);
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "reviewfn-cli-test-")); roots.push(root);
  await exec("git", ["init", "-q", root]);
  await writeFile(path.join(root, "README.md"), "fixture\n");
  await writeFile(path.join(root, ".gitattributes"), "README.md export-ignore\n");
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["-c", "user.name=ReviewFn", "-c", "user.email=reviewfn@example.invalid", "commit", "-qm", "fixture"], { cwd: root });
  const head = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  return { root, head, store: new FileArtifactStore(path.join(root, "artifacts")) };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); delete process.env.REVIEWFN_TEST_SECRET; });
it("initializes defaults without overwriting", async () => {
  const { root } = await fixture();
  expect(await initializeConfiguration(root)).toHaveLength(2);
  expect((await loadConfig(path.join(root, ".reviewfn/config.json"))).version).toBe(1);
  await expect(initializeConfiguration(root)).rejects.toThrow(/overwrite/);
});
it("retains gate evidence through the CLI execution adapter and file artifact store", async () => {
  const { root, head, store } = await fixture();
  const { request, host } = isolatedFixture({
    execution: { stdout: ["token", "fixture-output"].join(" ") },
  });
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate({ ...request, root, commit: head });
  expect(receipt.terminal).toEqual({ status: "completed", exitCode: 0 });
  expect(receipt.commit).toBe(head);
  if (!("stdout" in receipt)) throw new Error("Gate log reference is missing.");
  const bytes = (await store.get(receipt.stdout.id))!;
  expect(Buffer.from(bytes).toString()).toBe("token [REDACTED]");
  expect(sha256(bytes)).toBe(receipt.stdout.digest);
});
it.skipIf(process.platform === "win32")("reports a shell builtin as missing before emitting a launch record", async () => {
  const { request, host, store, calls, image } = isolatedFixture();
  request.gate.argv = ["exit"];
  await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
  const { args } = calls.find(({ args }) => args[0] === "create")!;
  const [, mode, script, ...argv] = args.slice(args.indexOf(image) + 1);
  // Stub the archive extraction and run the actual wrapper with the approved argv.
  await expect(exec("/bin/sh", [mode, `tar() { :; }\n${script}`, ...argv], { timeout: 5_000 }))
    .rejects.toMatchObject({ code: 127, stderr: "reviewfn:exec:0\n" });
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

  it("runs exact committed bytes without host secrets, network, or writable host files", async () => {
    const { root, head } = await fixture();
    await writeFile(path.join(root, "README.md"), "dirty\n");
    process.env.REVIEWFN_TEST_SECRET = "do-not-copy";
    const script = `const fs=require('fs'); if(process.env.REVIEWFN_TEST_SECRET)process.exit(8); if(fs.readFileSync('README.md','utf8')!=='fixture\\n')process.exit(9); try {fs.writeFileSync('/etc/escape','bad');process.exit(10)}catch{}; if(fs.existsSync('/var/run/docker.sock'))process.exit(11); const net=require('net');const socket=net.connect({host:'1.1.1.1',port:443});socket.on('connect',()=>process.exit(12));socket.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),300);`;
    const previousUmask = process.umask(0o077);
    let receipts;
    try { receipts = await new LocalIsolatedExecutionAdapter().run(root, head, [["node", "-e", script]], DEFAULT_POLICY); }
    finally { process.umask(previousUmask); }
    expect(receipts[0].exitCode).toBe(0);
    expect(receipts[0].commit).toBe(head);
    expect(await readFile(path.join(root, "README.md"), "utf8")).toBe("dirty\n");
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
    const receipts = await new LocalIsolatedExecutionAdapter().run(root, head, [["node", "-e", "process.exit(7)"], ["node", "-e", "require('child_process').spawn('node',['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}).unref()"]], DEFAULT_POLICY);
    expect(receipts.map(receipt => receipt.exitCode)).toEqual([7, 0]);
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
