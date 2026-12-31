import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runAdapterSuite } from "@runfn/core/testing";
import { ssh } from "../dist/folder.mjs";

const {
  RUNFN_PROOF_SSH_HOST: host, RUNFN_PROOF_SSH_PORT: port, RUNFN_PROOF_SSH_USER: user,
  RUNFN_PROOF_KNOWN_HOST: hostKey, RUNFN_PROOF_SSH_IDENTITY: identity,
} = process.env;

test("SSH passes the core adapter suite", { skip: !host || !user || !hostKey || !identity, timeout: 120_000 }, async () => {
  const adapter = await ssh({
    host, port: port ? Number(port) : 22, user, hostKey, identity: { file: identity }, mode: "folder", isolation: "none",
  });
  const output = {
    stdout: "test-split\n" + "x".repeat(1_048_576) + "-discarded\nfinal",
    stderr: "test stderr\n",
  };
  const request = {
    operationId: "test-service-operation", generation: 1, cwd: ".", port: 0,
    argv: ["node", "-e", `
      process.stdout.write("test-");
      setTimeout(() => {
        process.stdout.write("split\\n" + "x".repeat(1048576) + "-discarded\\nfinal");
        process.stderr.write("test stderr\\n");
      }, 100);
    `],
  };
  const operations = [];
  const { create, applyService } = adapter;
  try {
    const result = await runAdapterSuite({
      ...adapter,
      async create(options, signal) {
        operations.push(options.idempotencyKey);
        const machine = await create(options, signal);
        request.port = Number(machine.metadata.runfnPort);
        return machine;
      },
      async applyService(id, options) {
        const status = await applyService(id, options);
        const signal = AbortSignal.timeout(12_000);
        for (;;) {
          let lines = 0;
          for await (const _ of adapter.serviceLogs(id, { signal })) lines++;
          if (lines >= 4) return status;
          await delay(150, undefined, { signal });
        }
      },
    }, { maxLifeMs: 90_000, serviceLogFixture: { request, output } });
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.skipped ?? [], []);
    assert.deepEqual(result.passed, [
      "create", "idempotent create", "list by metadata", "attach", "exec", "file round trip",
      "service log lines", "persistent extension", "stop", "stop",
    ]);
  } finally {
    try {
      for (const operationId of new Set(operations)) await adapter.stopByOperation(operationId);
    } finally {
      await adapter.close();
    }
  }
});
