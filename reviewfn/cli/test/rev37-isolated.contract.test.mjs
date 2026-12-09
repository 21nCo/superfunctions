import assert from "node:assert/strict";
import { register } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { DEFAULT_POLICY } from "../../core/src/defaults.ts";
import { verifyLiveGateReceipt } from "../../core/src/panel/gate-proof.ts";
import { gateOutput, isolatedFixture } from "./fixtures/rev37-isolated.mjs";

register("./fixtures/rev37-isolated-source-loader.mjs", import.meta.url);
const { LocalIsolatedExecutionAdapter, TEST_IMAGE } = await import("../src/execution.ts");

test("binds the committed archive, literal argv and bounded Docker launch to a fresh gate attempt", async () => {
  const policy = { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, maxOutputBytes: 48 } };
  const { host, store, retained, request, calls, fileWrites, cleaned, owned, archive, image } = isolatedFixture(policy, { execution: { exitCode: 7 } });
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
  assert.deepEqual(receipt.terminal, { status: "completed", exitCode: 7 });
  assert.equal((await verifyLiveGateReceipt(request, receipt, store)).status, "verified");
  assert.deepEqual(await verifyLiveGateReceipt({ ...request, attemptId: "fixture-retry" }, receipt, store), { status: "failed", reason: "binding-mismatch" });
  assert.deepEqual([await store.get(receipt.stdout.id), await store.get(receipt.stderr.id)], [Buffer.from(gateOutput.stdout), Buffer.from(gateOutput.stderr)]);
  assert.deepEqual(calls.map(({ tool, args }) => [tool, args[0]]), [["git", "ls-tree"], ["git", "clone"], ["git", "--git-dir"], ["docker", "image"], ["docker", "run"], ["docker", "rm"]]);
  assert.deepEqual(calls[0].args, ["ls-tree", "-r", "-l", request.commit]);
  assert.deepEqual(calls[2].args, ["--git-dir", path.join(owned, "archive.git"), "archive", "--format=tar", `--output=${archive}`, request.commit]);
  assert.deepEqual(calls[3].args, ["image", "inspect", TEST_IMAGE, "--format", "{{.Id}}"]);
  assert.deepEqual(fileWrites, [[path.join(owned, "archive.git", "info", "attributes"), "* -export-ignore -export-subst\n"], [archive, 0o444]]);
  const launch = calls[4];
  for (const option of ["--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=512m", "--user=65534:65534", "--workdir=/workspace"]) assert.ok(launch.args.includes(option), option);
  assert.equal(launch.args[launch.args.indexOf("--mount") + 1], `type=bind,source=${archive},target=/input/source.tar,readonly`);
  const [shell, mode, script, argZero, ...argv] = launch.args.slice(launch.args.indexOf(image) + 1);
  assert.deepEqual([shell, mode, argZero], ["sh", "-c", "reviewfn-test"]);
  assert.match(script, /exec "\$@"$/);
  assert.deepEqual(argv, request.gate.argv);
  assert.equal(launch.timeout, policy.limits.testTimeoutMs);
  assert.equal(launch.budget, policy.limits.maxOutputBytes + Buffer.byteLength("reviewfn:exec:1\n"));
  assert.deepEqual(calls[5].args, ["rm", "--force", launch.args[launch.args.indexOf("--name") + 1]]);
  assert.deepEqual(cleaned, [owned]);
  retained.set(receipt.stderr.id, Buffer.from("different bytes"));
  assert.deepEqual(await verifyLiveGateReceipt(request, receipt, store), { status: "failed", reason: "unverified-logs" });
});

const failureCases = [
  ["container setup", { execution: { exitCode: 125, stderr: "docker setup failed\nreviewfn:exec:1\n" } }, { status: "not-run", reason: "setup" }],
  ["image setup", { setup: { exitCode: 1 } }, { status: "not-run", reason: "setup" }],
  ["missing Docker client", { execution: new Error("fixture spawn error") }, { status: "not-run", reason: "setup" }],
  ["missing command", { execution: { exitCode: 127, stderr: "reviewfn:exec:0\n" } }, { status: "not-run", reason: "missing-command" }],
  ["Docker failure after launch", { execution: { exitCode: 125 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["ambiguous exec failure", { execution: { exitCode: 126 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["interrupted capture", { execution: { incompleteCapture: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["timeout", { execution: { timedOut: true } }, { status: "timed-out" }],
  ["runner overflow", { execution: { outputLimited: true } }, { status: "output-limited" }],
  ["command overflow within wrapper allowance", { execution: { stdout: "é".repeat(25) } }, { status: "output-limited" }],
  ["cancellation", { execution: { canceled: true } }, { status: "canceled" }],
];
for (const [name, options, terminal] of failureCases) {
  test(`${name} cannot furnish execution proof`, async () => {
    const policy = { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, maxOutputBytes: 59 } };
    const { request, host, store, retained, cleaned, owned, calls } = isolatedFixture(policy, options);
    const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
    assert.deepEqual(receipt.terminal, terminal);
    assert.deepEqual(await verifyLiveGateReceipt(request, receipt, store), { status: "failed", reason: terminal.status });
    assert.equal(retained.size, 0);
    assert.deepEqual(cleaned, [owned]);
    assert.equal(calls.at(-1).args[0], options.setup ? "image" : "rm");
  });
}

test("snapshots approved argv and returns no proof when cancellation arrives during retention", async () => {
  const controller = new AbortController();
  const { request, host, store, retained, calls } = isolatedFixture(DEFAULT_POLICY, {
    beforeExecution: () => { request.gate.argv[1] = "changed after dispatch"; },
  });
  const approved = [...request.gate.argv];
  const put = store.put;
  store.put = async (...args) => { const reference = await put(...args); controller.abort(); return reference; };
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate({ ...request, signal: controller.signal });
  assert.deepEqual(receipt.terminal, { status: "canceled" });
  assert.deepEqual(receipt.argv, approved);
  assert.deepEqual(calls.find(({ args }) => args[0] === "run").args.slice(-approved.length), approved);
  assert.equal(retained.size, 1);
  assert.equal(receipt.stdout, undefined);
});

test("rejects malformed argv and already-canceled attempts before preparing an archive", async () => {
  const { request, host, store, calls, cleaned } = isolatedFixture(DEFAULT_POLICY);
  const adapter = new LocalIsolatedExecutionAdapter(store, host);
  for (const argv of [["node", "bad\0arg"], ["node", "\ud800"], Array(1)]) {
    const receipt = await adapter.runGate({ ...request, gate: { ...request.gate, argv } });
    assert.deepEqual(receipt.terminal, { status: "not-run", reason: "invalid-input" });
  }
  const receipt = await adapter.runGate({ ...request, signal: AbortSignal.abort() });
  assert.deepEqual(receipt.terminal, { status: "canceled" });
  assert.deepEqual(calls, []);
  assert.deepEqual(cleaned, []);
});
