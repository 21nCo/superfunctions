import assert from "node:assert/strict";
import { register } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { verifyLiveGateReceipt } from "../../core/src/panel/gate-proof.ts";
import { createWarning, gateOutput, isolatedFixture } from "./fixtures/rev37-isolated.mjs";

register("./fixtures/rev37-isolated-source-loader.mjs", import.meta.url);
const { LocalIsolatedExecutionAdapter, TEST_IMAGE } = await import("../src/execution.ts");

test("binds the committed archive and literal argv despite Docker creation warnings", async () => {
  const { host, store, retained, request, calls, fileWrites, cleaned, owned, archive, image } = isolatedFixture({ maxOutputBytes: 48, execution: { exitCode: 7 } });
  const { policy } = request;
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
  assert.deepEqual(receipt.terminal, { status: "completed", exitCode: 7 });
  assert.equal((await verifyLiveGateReceipt(request, receipt, store)).status, "verified");
  assert.deepEqual(await verifyLiveGateReceipt({ ...request, attemptId: "fixture-retry" }, receipt, store), { status: "failed", reason: "binding-mismatch" });
  assert.deepEqual([await store.get(receipt.stdout.id), await store.get(receipt.stderr.id)], [Buffer.from(gateOutput.stdout), Buffer.from(gateOutput.stderr)]);
  assert.deepEqual(calls.map(({ tool, args }) => [tool, args[0]]), [["git", "ls-tree"], ["git", "clone"], ["git", "--git-dir"], ["docker", "image"], ["docker", "create"], ["docker", "start"], ["docker", "rm"]]);
  assert.deepEqual(calls[0].args, ["ls-tree", "-r", "-l", request.commit]);
  assert.deepEqual(calls[2].args, ["--git-dir", path.join(owned, "archive.git"), "archive", "--format=tar", `--output=${archive}`, request.commit]);
  assert.deepEqual(calls[3].args, ["image", "inspect", TEST_IMAGE, "--format", "{{.Id}}"]);
  assert.deepEqual(fileWrites, [[path.join(owned, "archive.git", "info", "attributes"), "* -export-ignore -export-subst\n"], [archive, 0o444]]);
  const [create, attach, remove] = calls.slice(4);
  for (const option of ["--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=512m", "--user=65534:65534", "--workdir=/workspace"]) assert.ok(create.args.includes(option), option);
  assert.equal(create.args[create.args.indexOf("--mount") + 1], `type=bind,source=${archive},target=/input/source.tar,readonly`);
  const [shell, mode, script, argZero, ...argv] = create.args.slice(create.args.indexOf(image) + 1);
  assert.deepEqual([shell, mode, argZero], ["sh", "-c", "reviewfn-test"]);
  assert.match(script, /exec "\$@"$/);
  assert.deepEqual(argv, request.gate.argv);
  const name = create.args[create.args.indexOf("--name") + 1];
  assert.ok(create.budget > Buffer.byteLength(createWarning));
  assert.deepEqual(attach.args, ["start", "--attach", name]);
  assert.equal(attach.timeout, policy.limits.testTimeoutMs);
  assert.equal(attach.budget, policy.limits.maxOutputBytes + Buffer.byteLength("reviewfn:exec:1\n"));
  assert.deepEqual(remove.args, ["rm", "--force", name]);
  assert.deepEqual(cleaned, [owned]);
  retained.set(receipt.stderr.id, Buffer.from("different bytes"));
  assert.deepEqual(await verifyLiveGateReceipt(request, receipt, store), { status: "failed", reason: "unverified-logs" });
});

const failureCases = [
  ["container creation", { setup: { create: { exitCode: 125 } } }, { status: "not-run", reason: "setup" }],
  ["container attach failure", { execution: { exitCode: 125, stderr: "docker setup failed\nreviewfn:exec:1\n" } }, { status: "not-run", reason: "setup" }],
  ["image setup", { setup: { image: { exitCode: 1 } } }, { status: "not-run", reason: "setup" }, "image"],
  ["inventory overflow", { setup: { "ls-tree": { outputLimited: true } } }, { status: "not-run", reason: "setup" }, "ls-tree"],
  ["archive setup timeout", { setup: { "--git-dir": { timedOut: true } } }, { status: "not-run", reason: "setup" }, "--git-dir"],
  ["clone setup crash", { setup: { clone: { exitCode: null, signal: "SIGKILL" } } }, { status: "not-run", reason: "setup" }, "clone"],
  ["setup cancellation", { setup: { create: { canceled: true } } }, { status: "canceled" }],
  ["timeout before launch record", { execution: { stderr: "", timedOut: true } }, { status: "not-run", reason: "setup" }],
  ["missing Docker client", { execution: new Error("fixture spawn error") }, { status: "not-run", reason: "setup" }],
  ["missing command after a creation warning", { execution: { exitCode: 127, stdout: "", stderr: "reviewfn:exec:0\n" } }, { status: "not-run", reason: "missing-command" }],
  ["Docker failure after launch", { execution: { exitCode: 125 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["ambiguous exec failure", { execution: { exitCode: 126 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["ambiguous signal exit", { execution: { exitCode: 137 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["interrupted capture", { execution: { incompleteCapture: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["timeout", { execution: { timedOut: true } }, { status: "timed-out" }],
  ["runner overflow", { execution: { outputLimited: true } }, { status: "output-limited" }],
  ["command overflow within wrapper allowance", { execution: { stdout: "é".repeat(25) } }, { status: "output-limited" }],
  ["cancellation", { execution: { canceled: true } }, { status: "canceled" }],
];
for (const [name, options, terminal, lastStep = "rm"] of failureCases) {
  test(`${name} cannot furnish execution proof`, async () => {
    const { request, host, store, retained, cleaned, owned, calls } = isolatedFixture({ maxOutputBytes: 59, ...options });
    const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
    assert.deepEqual(receipt.terminal, terminal);
    assert.deepEqual(await verifyLiveGateReceipt(request, receipt, store), { status: "failed", reason: terminal.status });
    assert.equal(retained.size, 0);
    assert.deepEqual(cleaned, [owned]);
    const steps = calls.map(({ args }) => args[0]);
    assert.equal(steps.at(-1), lastStep);
    if (options.setup) assert.ok(!steps.includes("start"));
  });
}

for (const failure of ["write", "id", "digest"]) {
  test(`artifact ${failure} failure cannot furnish execution proof`, async () => {
    const { request, host, store, retained } = isolatedFixture();
    const put = store.put;
    store.put = async (kind, content) => {
      if (kind === "test-stdout") return put(kind, content);
      if (failure === "write") throw new Error("fixture retention failure");
      return { ...await put(kind, content), [failure]: "fixture-mismatched-reference" };
    };
    const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
    assert.deepEqual(receipt.terminal, { status: "crashed", reason: "log-retention" });
    assert.deepEqual(await verifyLiveGateReceipt(request, receipt, store), { status: "failed", reason: "crashed" });
    assert.ok(retained.size > 0);
    assert.equal("stdout" in receipt || "stderr" in receipt, false);
  });
}

test("snapshots approved argv and returns no proof when cancellation arrives during retention", async () => {
  const controller = new AbortController();
  const { request, host, store, retained, calls } = isolatedFixture({
    beforeExecution: () => { request.gate.argv[1] = "changed after dispatch"; },
  });
  const approved = [...request.gate.argv];
  const put = store.put;
  store.put = async (...args) => { const reference = await put(...args); controller.abort(); return reference; };
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate({ ...request, signal: controller.signal });
  assert.deepEqual(receipt.terminal, { status: "canceled" });
  assert.deepEqual(receipt.argv, approved);
  assert.deepEqual(calls.find(({ args }) => args[0] === "create").args.slice(-approved.length), approved);
  assert.equal(retained.size, 1);
  assert.equal(receipt.stdout, undefined);
});

test("rejects malformed argv and already-canceled attempts before preparing an archive", async () => {
  const { request, host, store, calls, cleaned } = isolatedFixture();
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
