import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { verifyLiveGateReceipt } from "../../core/src/panel/gate-proof.ts";
import { credentialForms, environmentCredential, namedCredential, plainDiagnostics } from "../../core/test/fixtures/rev101-credentials.mjs";
import { keyBlockForms } from "../../core/test/fixtures/rev105-key-blocks.mjs";
import { archiveDescriptor, createWarning, gateOutput, isolatedFixture, overlappingCredentialOutput, stdoutEnd } from "./fixtures/rev37-isolated.mjs";

register("./fixtures/rev37-isolated-source-loader.mjs", import.meta.url);
const { LocalIsolatedExecutionAdapter, TEST_IMAGE } = await import("../src/execution.ts");

test("binds the committed archive and literal argv despite Docker creation warnings", async () => {
  const { host, store, retained, request, calls, descriptors, fileWrites, cleaned, owned, archive, image } = isolatedFixture({ maxOutputBytes: 48, setup: { image: { stderr: "\uFFFD", invalidStderr: true } } });
  const { policy } = request;
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
  assert.deepEqual(await verifyLiveGateReceipt({ ...request, attemptId: "fixture-retry" }, receipt, store), { status: "failed", reason: "binding-mismatch" });
  assert.deepEqual([await store.get(receipt.stdout.id), await store.get(receipt.stderr.id)], [Buffer.from(gateOutput.stdout), Buffer.from(gateOutput.stderr)]);
  assert.deepEqual(calls.map(({ tool, step }) => [tool, step]), [["git", "rev-parse"], ["git", "ls-tree"], ["git", "clone"], ["git", "--git-dir"], ["docker", "image"], ["docker", "create"], ["docker", "start"], ["docker", "inspect"], ["docker", "logs"], ["docker", "rm"]]);
  const [verify, inventory, , archiveCall, inspectImage, create, attach, inspect, logs, remove] = calls;
  assert.deepEqual(verify.args, ["rev-parse", "--verify", "--end-of-options", `${request.commit}^{commit}`]);
  assert.deepEqual(inventory.args, ["-c", "core.quotePath=true", "ls-tree", "-r", "-l", request.commit]);
  assert.deepEqual(archiveCall.args, ["--git-dir", path.join(owned, "archive.git"), "archive", "--format=tar", `--output=${archive}`, request.commit]);
  assert.deepEqual(inspectImage.args, ["image", "inspect", TEST_IMAGE, "--format", "{{.Id}}"]);
  assert.deepEqual(fileWrites, [[path.join(owned, "archive.git", "info", "attributes"), "* -export-ignore -export-subst\n"], [archive, "", { mode: 0o600, flag: "wx" }]]);
  assert.ok(!create.args.includes("--rm"));
  for (const option of ["--interactive", "--log-driver=local", "--log-opt=mode=blocking", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=512m", "--user=65534:65534", "--workdir=/workspace"]) assert.ok(create.args.includes(option), option);
  assert.ok(!create.args.includes("--mount"));
  const [shell, mode, script, argZero, , archiveSize, , ...argv] = create.args.slice(create.args.indexOf(image) + 1);
  assert.deepEqual([shell, mode, argZero], ["sh", "-c", "reviewfn-test"]);
  assert.equal(archiveSize, "1024");
  assert.match(script, /exec node -e "\$supervisor" -- "\$@" <\/dev\/null$/);
  assert.deepEqual(argv, request.gate.argv);
  const name = create.args[create.args.indexOf("--name") + 1];
  assert.ok(create.budget > Buffer.byteLength(createWarning));
  assert.deepEqual(attach.args, ["start", "--attach", "--interactive", name]);
  assert.deepEqual(calls.filter(call => call.stdin !== undefined), [attach]);
  assert.equal(attach.stdin, archiveDescriptor);
  assert.deepEqual(descriptors, [{ file: archive, flags: "r", closed: true }]);
  assert.equal(attach.timeout, policy.limits.testTimeoutMs);
  assert.ok(attach.budget >= policy.limits.maxOutputBytes + Buffer.byteLength("reviewfn:exec:1\nreviewfn:exit:255\n" + stdoutEnd));
  assert.ok(attach.budget <= policy.limits.maxOutputBytes + 128);
  assert.deepEqual(inspect.args, ["inspect", "--type=container", "--format", "{{json .State}}", name]);
  assert.deepEqual(logs.args, ["logs", name]);
  assert.equal(logs.budget, attach.budget);
  assert.deepEqual(remove.args, ["rm", "--force", name]);
  assert.deepEqual(cleaned, [owned]);
  retained.set(receipt.stderr.id, Buffer.from("different bytes"));
  assert.deepEqual(await verifyLiveGateReceipt(request, receipt, store), { status: "failed", reason: "unverified-logs" });
});

for (const setupFailed of [false, true]) {
  test(`legacy archive cleanup preserves the ${setupFailed ? "setup error" : "test receipt"}`, async (t) => {
    const primaryError = new Error("fixture archive creation failed");
    const { request, host, calls, descriptors, archive, cleaned, owned, image } = isolatedFixture({
      setup: { image: { stderr: "\uFFFD", invalidStderr: true }, ...(setupFailed && { "--git-dir": primaryError }) },
      archiveCleanupError: new Error("fixture archive cleanup failed"),
    });
    const warning = t.mock.method(console, "warn", () => {});
    const argv = [...request.gate.argv];
    const run = new LocalIsolatedExecutionAdapter(undefined, host).run(request.root, request.commit, [argv], request.policy);
    if (setupFailed) {
      await assert.rejects(run, error => error === primaryError);
      assert.ok(!calls.some(call => call.stdin !== undefined));
      assert.deepEqual(descriptors, []);
    } else {
      const [receipt] = await run;
      assert.equal(receipt.exitCode, 0);
      assert.deepEqual(receipt.command, argv);
      const create = calls.find(call => call.step === "create");
      const attach = calls.find(call => call.step === "start");
      assert.deepEqual(calls.filter(call => call.stdin !== undefined), [attach]);
      assert.equal(attach.stdin, archiveDescriptor);
      assert.deepEqual(descriptors, [{ file: archive, flags: "r", closed: true }]);
      assert.ok(create.args.includes("--interactive") && create.args.includes("--rm") && !create.args.includes("--mount"));
      const [, , , , , archiveSize, ...command] = create.args.slice(create.args.indexOf(image) + 1);
      assert.equal(archiveSize, "1024");
      assert.deepEqual(command, argv);
    }
    assert.deepEqual(cleaned, [owned]);
    assert.equal(warning.mock.callCount(), 1);
  });
}

for (const failure of ["create", "start"]) {
  test(`legacy ${failure} failure surfaces as setup without producing test artifacts`, async () => {
    const diagnostics = failure === "create" ? "reviewfn:archive:ready\n" : "fixture delivery failed\n";
    const { request, host, store, retained } = isolatedFixture({ setup: { [failure]: { exitCode: 125, stdout: "", stderr: diagnostics } } });
    const adapter = new LocalIsolatedExecutionAdapter(store, host);
    const [receipt] = await adapter.run(request.root, request.commit, [request.gate.argv], request.policy);
    assert.equal(receipt.exitCode, null);
    assert.ok(receipt.limitations.includes("Isolated test setup failed before archive delivery was confirmed."));
    assert.equal(retained.size, 0);
  });
}

test("legacy container creation and attach share the remaining batch budget", async (t) => {
  const { request, host, calls } = isolatedFixture({ setup: { create: { runtimeMs: 31_000 } } });
  t.mock.method(Date, "now", () => 0);
  const policy = { ...request.policy, limits: { ...request.policy.limits, testTimeoutMs: 90_000 } };
  const [receipt] = await new LocalIsolatedExecutionAdapter(undefined, host).run(request.root, request.commit, [request.gate.argv], policy);
  assert.deepEqual(calls.filter(call => ["create", "start"].includes(call.step)).map(call => call.timeout), [90_000, 59_000]);
  assert.equal(receipt.exitCode, 0);
});

for (const incompleteCapture of [false, true]) {
  test(`legacy exit 125 ${incompleteCapture ? "is withheld after incomplete capture" : "is retained after archive delivery"}`, async () => {
    const { request, host, store } = isolatedFixture({ execution: { exitCode: 125, incompleteCapture } });
    const adapter = new LocalIsolatedExecutionAdapter(store, host);
    const [receipt] = await adapter.run(request.root, request.commit, [request.gate.argv], request.policy);
    assert.equal(receipt.exitCode, incompleteCapture ? null : 125);
    assert.deepEqual(await store.get(receipt.stderrArtifact), Buffer.from(gateOutput.stderr));
  });
}

for (const removedOnRetry of [true, false]) {
  test(`canceled legacy creation ${removedOnRetry ? "retries cleanup" : "reports unconfirmed cleanup"}`, async (t) => {
    let removals = 0;
    const { request, host, calls } = isolatedFixture({
      abortDuring: "create",
      setup: { rm: () => ({ exitCode: ++removals === 2 && removedOnRetry ? 0 : 1 }) },
    });
    const warning = t.mock.method(console, "warn", () => {});
    const [receipt] = await new LocalIsolatedExecutionAdapter(undefined, host).run(request.root, request.commit, [request.gate.argv], request.policy, request.signal);
    assert.equal(receipt.canceled, true);
    assert.equal(receipt.exitCode, null);
    assert.ok(!calls.some(call => call.step === "start"));
    assert.equal(removals, removedOnRetry ? 2 : 3);
    assert.equal(receipt.limitations.includes("Isolated test container cleanup could not be confirmed."), !removedOnRetry);
    assert.equal(warning.mock.callCount(), removedOnRetry ? 0 : 1);
  });
}

async function assertCompleted({ request, host, store }, exitCode) {
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
  assert.deepEqual(receipt.terminal, { status: "completed", exitCode });
  assert.equal(receipt.cleanup, undefined);
  assert.equal((await verifyLiveGateReceipt(request, receipt, store)).status, "verified");
}

for (const exitCode of [1, 7, 124, 125, 126, 127, 137, 200, 255]) {
  test(`retains confirmed exit ${exitCode} after the daemon logs match the attached streams`, async () => {
    const fixture = isolatedFixture({ execution: { exitCode } });
    await assertCompleted(fixture, exitCode);
    assert.deepEqual(fixture.calls.slice(-3).map(({ args }) => args[0]), ["inspect", "logs", "rm"]);
  });
}

for (const [exitCode, childRecord] of [[124, "reviewfn:signal:SIGKILL\n"], [127, "reviewfn:exec:0:ENOENT\n"]]) {
  test(`retains a child diagnostic resembling a failure record for exit ${exitCode}`, async () => {
    const fixture = isolatedFixture({ execution: {
      exitCode, stdout: "", stderr: `reviewfn:exec:1\n${childRecord}reviewfn:exit:${exitCode}\n`,
    } });
    await assertCompleted(fixture, exitCode);
    assert.deepEqual([...fixture.retained.values()], [Buffer.from(""), Buffer.from(childRecord)]);
  });
}

for (const [name, stdout, expected = stdout] of [
  ["unterminated", "abc"],
  ["newline-terminated", "abc\n"],
  ["empty", ""],
  ["containing a child diagnostic identical to the end record", stdoutEnd],
  ["at the byte budget", "é".repeat(29) + "x"],
  ["with overlapping credentials", overlappingCredentialOutput, "token [REDACTED] [REDACTED]"],
  ["with an empty assignment before an environment record", "PASSWORD=\nNODE_ENV=test"],
  ["with an empty secret field before a variable name", "Missing required secret:\nDATABASE_URL"],
  ["with an empty token field before a quoted filename", 'Invalid token:\n"src/index.ts" line 12'],
]) {
  test(`retains stdout (${name}) after daemon log confirmation`, async () => {
    const fixture = isolatedFixture({ maxOutputBytes: 59, execution: { stdout, stderr: "reviewfn:exec:1\nreviewfn:exit:0\n" } });
    await assertCompleted(fixture, 0);
    assert.deepEqual([...fixture.retained.values()], [Buffer.from(expected), Buffer.from("")]);
  });
}

const overBudgetCapture = { stdout: "x".repeat(60), stderr: "reviewfn:exec:1\n" };
const exactBudgetCapture = { stdout: "x".repeat(59), stderr: "reviewfn:exec:1\nreviewfn:exit:0\n" };
const noLaunch = { stdoutEnded: false, execution: { exitCode: 7, stdout: "", stderr: "" } };
const failureCases = [
  ["undecodable git inventory", { setup: { "ls-tree": { invalidStdout: true } } }, { status: "not-run", reason: "setup" }, "ls-tree"],
  ["undecodable gate stdout", { execution: { invalidStdout: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["undecodable daemon stderr with otherwise matching logs", { setup: { logs: { invalidStderr: true } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["tree ID", { setup: { "rev-parse": { exitCode: 128 } } }, { status: "not-run", reason: "invalid-input" }, "rev-parse"],
  ["tag ID peeling to a commit", { setup: { "rev-parse": { stdout: `${"c".repeat(40)}\n` } } }, { status: "not-run", reason: "invalid-input" }, "rev-parse"],
  ["unexpected commit response", { setup: { "rev-parse": args => ({ stdout: `${args.at(-1).slice(0, 40)} extra\n` }) } }, { status: "not-run", reason: "invalid-input" }, "rev-parse"],
  ["interrupted commit resolution", { setup: { "rev-parse": { timedOut: true } } }, { status: "not-run", reason: "setup" }, "rev-parse"],
  ["container creation", { setup: { create: { exitCode: 125 } } }, { status: "not-run", reason: "setup" }],
  ["container attach failure with daemon confirmation", { ...noLaunch, execution: { ...noLaunch.execution, exitCode: 125, stderr: "docker setup failed\n" }, setup: { logs: { stderr: "" } } }, { status: "not-run", reason: "setup" }],
  ["nonzero attach exit with matching daemon state and empty logs", noLaunch, { status: "not-run", reason: "setup" }],
  ["nonzero attach exit while the container is still created", { ...noLaunch, containerState: { Status: "created", ExitCode: 0 }, setup: { logs: new Error("container never started") } }, { status: "not-run", reason: "setup" }],
  ["empty attach with a launch record in the daemon logs", { ...noLaunch, setup: { logs: { stderr: "reviewfn:exec:1\n" } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["empty attach with stdout in the daemon logs", { ...noLaunch, setup: { logs: { stdout: "captured gate output\n" } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["empty attach with unavailable daemon state", { ...noLaunch, setup: { inspect: new Error("fixture inspect unavailable") } }, { status: "crashed", reason: "interrupted-capture" }],
  ["empty attach with a conflicting daemon exit", { ...noLaunch, containerState: { ExitCode: 1 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["empty attach with truncated daemon logs", { ...noLaunch, setup: { logs: { outputLimited: true } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["partial launch record after Docker diagnostics with a launch record in daemon logs", { ...noLaunch, execution: { ...noLaunch.execution, stderr: "diagnostic\nreviewfn:exec" }, setup: { logs: { stderr: "reviewfn:exec:1\n" } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["partial launch record after Docker diagnostics with empty daemon logs", { ...noLaunch, execution: { ...noLaunch.execution, stderr: "diagnostic\nreviewfn:ex" }, setup: { logs: { stderr: "" } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["container attach failure after a launch record", { stdoutEnded: false, execution: { exitCode: 125, stdout: "", stderr: "docker attach failed\nreviewfn:exec:1\n" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["attach exit zero without any records", { stdoutEnded: false, execution: { stdout: "", stderr: "" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["launch record after diagnostics with a terminal record", { execution: { stderr: "docker diagnostic\nreviewfn:exec:1\nreviewfn:exit:0\n" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["image setup", { setup: { image: { exitCode: 1 } } }, { status: "not-run", reason: "setup" }, "image"],
  ["inventory overflow", { setup: { "ls-tree": { outputLimited: true } } }, { status: "not-run", reason: "setup" }, "ls-tree"],
  ["archive setup timeout", { setup: { "--git-dir": { timedOut: true } } }, { status: "not-run", reason: "setup" }, "--git-dir"],
  ["clone setup crash", { setup: { clone: { exitCode: null, signal: "SIGKILL" } } }, { status: "not-run", reason: "setup" }, "clone"],
  ["setup cancellation", { setup: { create: { canceled: true } } }, { status: "canceled" }],
  ["timeout before launch record", { stdoutEnded: false, execution: { stdout: "", stderr: "", timedOut: true } }, { status: "timed-out" }],
  ["attach signal before launch record", { stdoutEnded: false, execution: { stdout: "", stderr: "", exitCode: null, signal: "SIGKILL" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["incomplete attach before launch record", { stdoutEnded: false, execution: { stdout: "", stderr: "", incompleteCapture: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["missing Docker client", { execution: new Error("fixture spawn error") }, { status: "not-run", reason: "setup" }],
  ["missing command after a creation warning", { execution: { exitCode: 127, stdout: "", stderr: "reviewfn:exec:1\nreviewfn:exec:0:ENOENT\n" } }, { status: "not-run", reason: "missing-command" }],
  ["non-executable command", { execution: { exitCode: 127, stdout: "", stderr: "reviewfn:exec:1\nreviewfn:exec:0:EACCES\n" } }, { status: "not-run", reason: "launch-failed" }],
  ["child signal", { execution: { exitCode: 124, stderr: "reviewfn:exec:1\nreviewfn:signal:SIGKILL\n" } }, { status: "crashed", reason: "signal" }],
  ["missing command under a one-byte budget", { maxOutputBytes: 1, execution: { exitCode: 127, stdout: "", stderr: "reviewfn:exec:1\nreviewfn:exec:0:ENOENT\n" } }, { status: "not-run", reason: "missing-command" }],
  ["child signal under a one-byte budget", { maxOutputBytes: 1, execution: { exitCode: 124, stdout: "", stderr: "reviewfn:exec:1\nreviewfn:signal:SIGKILL\n" } }, { status: "crashed", reason: "signal" }],
  ["child signal with trailing descendant output", { execution: { exitCode: 124, stderr: "reviewfn:exec:1\nreviewfn:signal:SIGKILL\nlate log\n" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["confirmed exit without supervisor terminal", { execution: { exitCode: 137, stderr: "reviewfn:exec:1\n" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["terminal record disagrees with daemon-confirmed exit", { execution: { exitCode: 0, stderr: "reviewfn:exec:1\nreviewfn:exit:1\n" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["terminal record followed by a newline", { execution: { exitCode: 0, stderr: "reviewfn:exec:1\nreviewfn:exit:0\n\n" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["interrupted capture", { execution: { incompleteCapture: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["attach exit disagrees with the daemon", { execution: { exitCode: 1 }, containerState: { ExitCode: 0 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["high attach exit disagrees with the daemon", { execution: { exitCode: 137 }, containerState: { ExitCode: 0 } }, { status: "crashed", reason: "interrupted-capture" }],
  ["matching exit 1 with an attach error", { execution: { exitCode: 1 }, setup: { logs: { stderr: "reviewfn:exec:1\n" } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["matching end records with divergent stdout", { setup: { logs: { stdout: `different diagnostics\n${stdoutEnd}` } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["matching logs without a stdout end record", { stdoutEnded: false }, { status: "crashed", reason: "interrupted-capture" }],
  ["matching logs with stdout after the end record", { stdoutEnded: false, execution: { stdout: `${stdoutEnd}late log\n` } }, { status: "crashed", reason: "interrupted-capture" }],
  ["matching exit 1 with unavailable daemon logs", { execution: { exitCode: 1 }, setup: { logs: { exitCode: 1 } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["inspect unavailable", { setup: { inspect: new Error("fixture inspect unavailable") } }, { status: "crashed", reason: "interrupted-capture" }],
  ["inspect timeout after exact-budget output", { maxOutputBytes: 59, execution: exactBudgetCapture, setup: { inspect: { timedOut: true } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["malformed inspect state", { setup: { inspect: { stdout: "not JSON" } } }, { status: "crashed", reason: "interrupted-capture" }],
  ["container still running", { containerState: { Status: "running" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["daemon runtime error", { containerState: { Error: "fixture runtime error" } }, { status: "crashed", reason: "interrupted-capture" }],
  ["container OOM kill", { containerState: { OOMKilled: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["timeout", { execution: { timedOut: true } }, { status: "timed-out" }],
  ["runner overflow", { execution: { outputLimited: true } }, { status: "output-limited" }],
  ["stdout overflow before the launch record arrives", { stdoutEnded: false, execution: { stdout: "", stderr: "", stdoutBytes: 128, outputLimited: true } }, { status: "output-limited" }],
  ["stderr-only overflow with no launch record", { stdoutEnded: false, execution: { stdout: "", stderr: "docker setup failed", outputBytes: 128, outputLimited: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["stderr-only overflow with a launch record after Docker diagnostics", { ...noLaunch, execution: { ...noLaunch.execution, stderr: "diagnostic\nreviewfn:exec:1\n", outputLimited: true } }, { status: "crashed", reason: "interrupted-capture" }],
  ["cancellation while inspecting an empty attach", { ...noLaunch, abortDuring: "inspect" }, { status: "canceled" }],
  ["cancellation while reading daemon logs for an empty attach", { ...noLaunch, abortDuring: "logs" }, { status: "canceled" }],
  ["cancellation", { execution: { canceled: true } }, { status: "canceled" }],
  ["cancellation after command overflow", { maxOutputBytes: 59, execution: { ...overBudgetCapture, canceled: true } }, { status: "canceled" }],
];
async function assertNoProof(fixture, artifactStore, terminal, { lastStep = "rm", cleanup, retainedCount = 0, expectedGate } = {}) {
  const { request, host, store, cleaned, owned, calls } = fixture;
  const receipt = await new LocalIsolatedExecutionAdapter(artifactStore, host).runGate(request);
  assert.deepEqual(receipt.terminal, terminal);
  assert.deepEqual(receipt.cleanup, cleanup);
  const expected = expectedGate ? { ...request, gate: expectedGate } : request;
  assert.deepEqual(await verifyLiveGateReceipt(expected, receipt, store), { status: "failed", reason: terminal.status });
  assert.equal("stdout" in receipt || "stderr" in receipt, false);
  assert.equal(fixture.retained.size, retainedCount);
  assert.deepEqual(cleaned, [owned]);
  assert.equal(calls.at(-1).step, lastStep);
  if (lastStep === "rm") assert.equal(calls.at(-1).args[1], "--force");
}

for (const [name, options, terminal, lastStep = "rm"] of failureCases) {
  test(`${name} cannot furnish execution proof`, async () => {
    const fixture = isolatedFixture({ maxOutputBytes: 128, ...options });
    await assertNoProof(fixture, fixture.store, terminal, { lastStep });
    if (lastStep === "rev-parse") assert.equal(fixture.calls.length, 1);
    if (terminal.reason === "setup" && !options.execution) assert.ok(!fixture.calls.some(({ args }) => args[0] === "start"));
  });
}

for (const [name, execution, stdoutEnded = false, terminal = { status: "output-limited" }] of [
  ["within the allowance after a normal exit", { stdout: "é".repeat(25) }, true],
  ["before timeout", { ...overBudgetCapture, timedOut: true }],
  ["without a terminal record", { ...overBudgetCapture, exitCode: 137 }],
  ["with incomplete UTF-8", { ...overBudgetCapture, stdout: `${"x".repeat(59)}\uFFFD`, stdoutBytes: 60, incompleteCapture: true }],
  ["without launch evidence before timeout", { ...overBudgetCapture, stderr: "", timedOut: true }],
  ["without launch evidence in incomplete capture", { ...overBudgetCapture, stderr: "", incompleteCapture: true }],
  ["with terminal records in incomplete capture", { ...exactBudgetCapture, stdout: overBudgetCapture.stdout, incompleteCapture: true }, true],
  ["with terminal records at timeout", { ...exactBudgetCapture, stdout: overBudgetCapture.stdout, timedOut: true }, true],
  ["with marker-shaped output before timeout", { ...exactBudgetCapture, stdout: overBudgetCapture.stdout + stdoutEnd, timedOut: true }],
  ["within budget in incomplete capture with terminal records", { ...exactBudgetCapture, stdout: "x".repeat(49), incompleteCapture: true }, true, { status: "crashed", reason: "interrupted-capture" }],
  ["at budget at timeout with terminal records", { ...exactBudgetCapture, timedOut: true }, true, { status: "timed-out" }],
  ["at budget before timeout with marker-shaped output", { ...exactBudgetCapture, stdout: exactBudgetCapture.stdout + stdoutEnd, timedOut: true }, false, { status: "timed-out" }],
  ["at budget with stdout end record but without the launch record", { ...exactBudgetCapture, stderr: "", incompleteCapture: true }, true, { status: "crashed", reason: "interrupted-capture" }],
  ["at timeout with stdout but without the launch record", { stdout: "x", stderr: "", timedOut: true }, false, { status: "timed-out" }],
  ["at exit with stdout end record but without the launch record", { stdout: "x", stderr: "" }, true, { status: "crashed", reason: "interrupted-capture" }],
  ["at timeout with a partial launch record", { stdout: "", stderr: "reviewfn:ex", timedOut: true }, false, { status: "timed-out" }],
  ["with runner overflow and a partial launch record", { stdout: "", stderr: "reviewfn:ex", outputLimited: true }],
  ["at timeout with only Docker diagnostics", { stdout: "", stderr: "x".repeat(70), timedOut: true }, false, { status: "timed-out" }],
  ["from incomplete Docker diagnostics", { stdout: "", stderr: "docker setup failed", incompleteCapture: true }, false, { status: "crashed", reason: "interrupted-capture" }],
]) {
  test(`classifies capture near the output budget ${name}`, async () => {
    const fixture = isolatedFixture({ maxOutputBytes: 59, execution, stdoutEnded });
    await assertNoProof(fixture, fixture.store, terminal);
  });
}

function assertCleanupAttempts({ calls }, attempts) {
  const create = calls.find(({ args }) => args[0] === "create");
  const name = create.args[create.args.indexOf("--name") + 1];
  const removals = calls.filter(({ args }) => args[0] === "rm");
  assert.equal(removals.length, attempts);
  assert.deepEqual(calls.slice(-attempts), removals);
  for (const { args, signal, timeout } of removals) {
    assert.deepEqual(args, ["rm", "--force", name]);
    assert.equal(signal, undefined);
    assert.equal(timeout, 10_000);
  }
  return name;
}

for (const [name, absent, expectedAttempts] of [
  ["retries cleanup until removal succeeds", false, 2],
  ["retries cleanup until the daemon confirms absence", true, 2],
  ["accepts immediate confirmation that the container is absent", true, 1],
]) {
  test(name, async t => {
    const warnings = t.mock.method(console, "warn", () => {});
    let attempts = 0;
    const fixture = isolatedFixture({
      setup: { rm: ([, , name]) => {
        const missing = `Error response from daemon: No such container: ${name}\n`;
        if (++attempts < expectedAttempts) return { exitCode: 1, stderr: `${missing}fixture removal error\n` };
        return absent ? { exitCode: 1, stderr: missing } : { exitCode: 0 };
      } },
    });
    fixture.request.signal = new AbortController().signal;
    await assertCompleted(fixture, 0);
    assertCleanupAttempts(fixture, expectedAttempts);
    assert.equal(warnings.mock.callCount(), 0);
  });
}

for (const [name, options, terminal, removal = { timedOut: true, exitCode: null }] of [
  ["timeout", { execution: { timedOut: true } }, { status: "timed-out" }],
  ["cancellation", { execution: { canceled: true } }, { status: "canceled" }],
  ["create exception", { setup: { create: new Error("fixture create error") } }, { status: "not-run", reason: "setup" }],
  ["attach exception", { execution: new Error("fixture attach error") }, { status: "not-run", reason: "setup" }],
  ["completed capture", { execution: { exitCode: 7 } }, { status: "crashed", reason: "cleanup", exitCode: 7 }, { exitCode: 1, stderr: "fixture removal error" }],
]) {
  test(`flags unconfirmed container removal after ${name}`, async t => {
    const warnings = t.mock.method(console, "warn", () => {});
    const fixture = isolatedFixture({
      ...options,
      setup: { ...options.setup, rm: removal },
    });
    await assertNoProof(fixture, fixture.store, terminal, { cleanup: { container: "unconfirmed" } });
    const name = assertCleanupAttempts(fixture, 3);
    assert.deepEqual(warnings.mock.calls.map(({ arguments: args }) => args), [[`ReviewFn could not remove isolated gate container ${name}.`]]);
  });
}

for (const [step, cleanup, confirmed] of [
  ["attach", undefined, false],
  ["inspect", undefined, false],
  ["container removal", { container: "unconfirmed" }, true],
  ["archive removal", { archive: "failed" }, true],
]) {
  test(`cancellation during ${step} preserves only a confirmed gate exit`, async t => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const fixture = isolatedFixture({
      execution: { exitCode: 7 },
      beforeExecution: step === "attach" ? abort : undefined,
      beforeArchiveCleanup: cleanup?.archive ? abort : undefined,
      archiveCleanupError: cleanup?.archive ? new Error("fixture archive cleanup error") : undefined,
      setup: {
        inspect: step === "inspect" ? abort : undefined,
        rm: cleanup?.container ? () => { abort(); return { exitCode: 1 }; } : undefined,
      },
    });
    fixture.request.signal = controller.signal;
    if (cleanup?.container) t.mock.method(console, "warn", () => {});
    await assertNoProof(fixture, fixture.store, confirmed ? { status: "canceled", exitCode: 7 } : { status: "canceled" }, { cleanup });
    if (cleanup?.container) assertCleanupAttempts(fixture, 3);
  });
}

for (const timedOut of [true, false]) {
  test(`flags archive cleanup failure without proof (timeout=${timedOut})`, async () => {
    const fixture = isolatedFixture({ execution: { timedOut, exitCode: timedOut ? 0 : 7 }, archiveCleanupError: new Error("fixture archive cleanup error") });
    const terminal = timedOut ? { status: "timed-out" } : { status: "crashed", reason: "cleanup", exitCode: 7 };
    await assertNoProof(fixture, fixture.store, terminal, { cleanup: { archive: "failed" } });
  });
}

for (const failure of ["write", "id", "digest", "missing store"]) {
  test(`artifact ${failure} failure cannot furnish execution proof`, async () => {
    const fixture = isolatedFixture({ execution: { exitCode: 7 } });
    const { store } = fixture;
    const put = store.put;
    store.put = async (kind, content) => {
      if (kind === "test-stdout") return put(kind, content);
      if (failure === "write") throw new Error("fixture retention failure");
      return { ...await put(kind, content), [failure]: "fixture-mismatched-reference" };
    };
    const missingStore = failure === "missing store";
    const retainedCount = missingStore ? 0 : failure === "write" ? 1 : 2;
    await assertNoProof(fixture, missingStore ? undefined : store, { status: "crashed", reason: "log-retention", exitCode: 7 }, { retainedCount });
  });
}

test("snapshots approved argv and returns no proof when cancellation arrives during retention", async () => {
  const controller = new AbortController();
  const fixture = isolatedFixture({
    execution: { exitCode: 7 },
    beforeExecution: () => { fixture.request.gate.argv[1] = "changed after dispatch"; },
  });
  const { request, store, calls } = fixture;
  request.signal = controller.signal;
  const approved = [...request.gate.argv];
  const put = store.put;
  store.put = async (...args) => { const reference = await put(...args); controller.abort(); return reference; };
  await assertNoProof(fixture, store, { status: "canceled", exitCode: 7 }, { retainedCount: 1, expectedGate: { ...request.gate, argv: approved } });
  assert.deepEqual(calls.find(({ args }) => args[0] === "create").args.slice(-approved.length), approved);
});

test("rejects malformed argv and already-canceled attempts before preparing an archive", async () => {
  const { request, host, store, calls, cleaned } = isolatedFixture();
  const adapter = new LocalIsolatedExecutionAdapter(store, host);
  for (const argv of [["node", "bad\0arg"], ["node", "\ud800"], Array(1), ["-x"]]) {
    const receipt = await adapter.runGate({ ...request, gate: { ...request.gate, argv } });
    assert.deepEqual(receipt.terminal, { status: "not-run", reason: "invalid-input" });
  }
  const receipt = await adapter.runGate({ ...request, signal: AbortSignal.abort() });
  assert.deepEqual(receipt.terminal, { status: "canceled" });
  assert.deepEqual(calls, []);
  assert.deepEqual(cleaned, []);
});

test("redacts explicit run secrets before enforcing the retained log byte cap", async () => {
  const explicitSecret = ["fixture", "plain", "secret"].join("-");
  const { request, host, store, retained } = isolatedFixture({
    execution: { stdout: `plain-${explicitSecret}-end`, exitCode: 1 },
  });
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate({
    ...request,
    secrets: [explicitSecret],
  });
  assert.deepEqual(receipt.terminal, { status: "completed", exitCode: 1 });
  const storedStdout = Buffer.from(retained.get(receipt.stdout.id)).toString("utf8");
  assert.equal(storedStdout, "plain-[REDACTED]-end");
  assert.equal(storedStdout.includes(explicitSecret), false);

  // Raw "token abcdefgh" is 14 bytes (<= 15), redacts to "token [REDACTED]" (16 bytes > 15).
  const expanded = isolatedFixture({
    maxOutputBytes: 15,
    execution: { stdout: ["token", "abcdefgh"].join(" "), stderr: "reviewfn:exec:1\nreviewfn:exit:1\n", exitCode: 1 },
  });
  const over = await new LocalIsolatedExecutionAdapter(expanded.store, expanded.host).runGate(expanded.request);
  assert.deepEqual(over.terminal, { status: "output-limited" });
  assert.equal(expanded.retained.size, 0);
});

test("masks the rest of the line behind a quoted flag, and explicit and legacy credentials", async () => {
  const stdout = 'fixture-check --password "test-password" failed to open fixture.txt';
  const explicit = "fixture-private-value";
  const legacyToken = ["token", "fixture-example"].join(" ");
  const legacyKey = ["sk", "fixture-example"].join("-");
  const diagnostic = 'Invalid token:\r\n"src/index.ts" line 12\n';
  const { request, host, store } = isolatedFixture({
    execution: {
      exitCode: 1,
      stdout,
      stderr: `reviewfn:exec:1\n${diagnostic}${explicit}\n${legacyToken}\n${legacyKey}\nreviewfn:exit:1\n`,
    },
  });
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate({ ...request, secrets: [explicit] });
  assert.deepEqual(receipt.terminal, { status: "completed", exitCode: 1 });
  assert.deepEqual(await store.get(receipt.stdout.id), Buffer.from("fixture-check --password [REDACTED]"));
  assert.deepEqual(await store.get(receipt.stderr.id), Buffer.from(`${diagnostic}[REDACTED]\ntoken [REDACTED]\n[REDACTED]\n`));
});

test("retains the line after a quoted flag", async () => {
  const { request, host, store } = isolatedFixture({
    execution: { exitCode: 1, stdout: 'fixture-check --password "test-password"\nfailed to open fixture.txt', stderr: "reviewfn:exec:1\nreviewfn:exit:1\n" },
  });
  const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate(request);
  assert.deepEqual(receipt.terminal, { status: "completed", exitCode: 1 });
  assert.deepEqual(await store.get(receipt.stdout.id), Buffer.from("fixture-check --password [REDACTED]\nfailed to open fixture.txt"));
});

for (const stream of ["stdout", "stderr"]) {
  test(`refuses a ${stream} log with more places to mask than the display limit`, async () => {
    const explicit = "test-credential";
    const run = async places => {
      const log = `${explicit}\n`.repeat(places);
      const { request, host, store, retained } = isolatedFixture({
        maxOutputBytes: 2_000_000,
        execution: { exitCode: 1, stdout: "", stderr: `reviewfn:exec:1\n${stream === "stderr" ? log : ""}reviewfn:exit:1\n`, ...(stream === "stdout" && { stdout: log }) },
      });
      const receipt = await new LocalIsolatedExecutionAdapter(store, host).runGate({ ...request, secrets: [explicit] });
      return { receipt, request, store, retained };
    };
    const atLimit = await run(65_536);
    assert.deepEqual(atLimit.receipt.terminal, { status: "completed", exitCode: 1 });
    assert.deepEqual(await atLimit.store.get(atLimit.receipt[stream].id), Buffer.from("[REDACTED]\n".repeat(65_536)));

    const over = await run(65_537);
    assert.deepEqual(over.receipt.terminal, { status: "output-limited" });
    assert.equal(over.retained.size, 0);
    assert.deepEqual(await verifyLiveGateReceipt(over.request, over.receipt, over.store), { status: "failed", reason: "output-limited" });
  });
}

const testRun = async (setup, secrets, maxOutputBytes) => {
  const { request, host, store } = isolatedFixture({ ...(maxOutputBytes && { maxOutputBytes }), setup: { start: setup } });
  const adapter = new LocalIsolatedExecutionAdapter(store, host);
  const [receipt] = await adapter.run(request.root, request.commit, [request.gate.argv], request.policy, undefined, secrets);
  const text = async id => Buffer.from(await store.get(id)).toString("utf8");
  return { receipt, stdout: await text(receipt.stdoutArtifact), stderr: await text(receipt.stderrArtifact) };
};

test("a test command that prints credential forms stores none of the values in either stream", async () => {
  const input = [...credentialForms.map(form => form.input), ...plainDiagnostics].join("\n");
  const expected = [...credentialForms.map(form => form.expected), ...plainDiagnostics].join("\n");
  const print = `process.stdout.write(${JSON.stringify(input)}); process.stderr.write(${JSON.stringify(input)}); process.exitCode = 1;`;
  const { receipt, stdout, stderr } = await testRun(() => {
    const result = spawnSync(process.execPath, ["-e", print], { encoding: "utf8", timeout: 5_000 });
    assert.ifError(result.error);
    return { exitCode: result.status, stdout: result.stdout, stderr: "reviewfn:archive:ready\n" + result.stderr };
  }, [namedCredential, environmentCredential]);
  assert.equal(receipt.exitCode, 1);
  for (const stored of [stdout, stderr]) assert.deepEqual(stored.split("\n"), expected.split("\n"));
});

test("a test command that prints private key blocks stores none of them in either stream", async () => {
  for (const [name, input, expected] of keyBlockForms) {
    const { stdout, stderr } = await testRun({ exitCode: 1, stdout: input, stderr: "reviewfn:archive:ready\n" + input }, [], 4_000);
    assert.deepEqual([stdout, stderr], [expected, expected], name);
  }
});

test("a test command that prints an address stores no password that starts with a separator", async () => {
  for (const start of ["#", "?"]) {
    const log = shown => `connect ${["postgresql://alice:" + shown, "db.example.test"].join("@")} failed`;
    const { stdout } = await testRun({ exitCode: 1, stdout: log(start + "test-private"), stderr: "reviewfn:archive:ready\n" }, []);
    assert.equal(stdout, log("[REDACTED]"));
  }
});

test("test output with many known values is kept when a line ends with a backslash", async () => {
  const log = shown => `${shown}\n`.repeat(65_000) + "docker run \\\n";
  const { receipt, stdout } = await testRun({ exitCode: 1, stdout: log(namedCredential), stderr: "reviewfn:archive:ready\n" }, [namedCredential], 4_000_000);
  assert.ok(stdout === log("[REDACTED]"), "expected only the known values to be masked");
  assert.ok(!receipt.limitations.some(item => item.includes("places to mask")));
});

test("a one-line JSON report keeps the exit code and the times in the receipt", async () => {
  const log = '{"credentials":{"login":"test-value"},"exit":3,"durationMs":12}';
  const { receipt, stdout } = await testRun({ exitCode: 3, stdout: log, stderr: "reviewfn:archive:ready\n" });
  assert.equal(stdout, '{"credentials":[REDACTED]');
  assert.equal(receipt.exitCode, 3);
  assert.ok(Date.parse(receipt.startedAt) <= Date.parse(receipt.finishedAt));
  assert.equal(typeof receipt.runtimeMs, "number");
});

test("a test receipt names the stream that had too many places to mask", async () => {
  const explicit = "test-credential";
  const other = "other stream diagnostic\n";
  for (const stream of ["stdout", "stderr"]) {
    const log = name => name === stream ? `${explicit}\n`.repeat(65_537) + "test failure detail" : other;
    const result = await testRun({ exitCode: 1, stdout: log("stdout"), stderr: "reviewfn:archive:ready\n" + log("stderr") }, [explicit], 2_000_000);
    assert.equal(result.receipt.exitCode, 1);
    assert.equal(result[stream], "[REDACTED]");
    assert.equal(result[stream === "stdout" ? "stderr" : "stdout"], other);
    assert.deepEqual(result.receipt.limitations.filter(item => item.includes("places to mask")),
      [`Test ${stream} was masked in full because it has too many places to mask.`]);
  }
});

test("test output and gate logs hide the same known values", async t => {
  const names = ["PRIVATE_KEY", "ACCESSKEY", "PASSPHRASE", "PASSWD", "CREDENTIALS", "PASSWORD"].map(name => `REVIEWFN_FIXTURE_${name}`);
  const values = names.map((_, index) => `test-environment-value-${index}`);
  for (const [index, name] of names.entries()) {
    const original = process.env[name];
    process.env[name] = values[index];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  const line = shown => `fixture before (${shown.join(", ")}) after`;
  const log = line([...values, namedCredential]);
  const expected = line([...values, namedCredential].map(() => "[REDACTED]"));
  const { stdout, stderr } = await testRun({ exitCode: 1, stdout: log, stderr: "reviewfn:archive:ready\n" + log }, [namedCredential]);
  assert.deepEqual([stdout, stderr], [expected, expected]);

  const { request, host, store } = isolatedFixture({ execution: { exitCode: 1, stdout: log, stderr: `reviewfn:exec:1\n${log}\nreviewfn:exit:1\n` } });
  const gate = await new LocalIsolatedExecutionAdapter(store, host).runGate({ ...request, secrets: [namedCredential] });
  assert.deepEqual(await store.get(gate.stdout.id), Buffer.from(expected));
  assert.deepEqual(await store.get(gate.stderr.id), Buffer.from(expected + "\n"));
});
