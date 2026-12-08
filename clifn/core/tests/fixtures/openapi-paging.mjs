import { strictEqual } from "node:assert";
import { once } from "node:events";
import fs, { readFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isMainThread, Worker } from "node:worker_threads";
import { Command } from "commander";
import { commandsFromOpenApi } from "../../dist/openapi/index.js";

const [scenario, runs, ...args] = process.argv.slice(2);
const activeQueue = scenario.startsWith("active-");
const queueScenario = activeQueue ? scenario.slice("active-".length) : scenario;
const workerOwnsRecord = scenario === "worker-origin-stderr";

function fillStderr() {
  const fd = process.stderr.fd;
  let filled = 0;
  for (const size of [8192, 1]) {
    const padding = Buffer.alloc(size, "x");
    try {
      while (filled < 16 * 1024 * 1024) {
        filled += writeSync(fd, padding);
      }
      throw new Error("stderr did not reach capacity");
    } catch (error) {
      if (error.code !== "EAGAIN" && error.code !== "EWOULDBLOCK") throw error;
    }
  }
  return filled;
}

function queueStderrRecord() {
  // This host write owns its stream error, independently of the cap warning.
  const onError = () => undefined;
  process.stderr.once("error", onError);
  const record = JSON.stringify({ level: "info", message: "queued", pad: "x".repeat(1024 * 1024) });
  strictEqual(process.stderr.write(`${record}\n`, (error) => {
    if (!error) process.stderr.off("error", onError);
  }), false);
  strictEqual(process.stderr.writableLength > 0, true);
}

function writeSharedStderr(text, callback) {
  process.stderr.write(text, callback);
}

async function corkStderrRecord() {
  await new Promise((resolve) => writeSharedStderr('{"kind":"record","message":"', resolve));
  process.stderr.cork();
  writeSharedStderr('host"}\n');
}

function writeHostRecord(sequence, callback) {
  writeSharedStderr(`${JSON.stringify({ kind: "host", sequence })}\n`, callback);
}

function produceStderrRecords() {
  let producing = true;
  let index = 0;
  const pad = "x".repeat(16 * 1024);
  const writeRecord = () => {
    if (producing && index < 64) {
      const line = JSON.stringify({ kind: "record", index: ++index, pad });
      writeSharedStderr(`${line}\n`, () => setImmediate(writeRecord));
    }
  };
  process.once("message", () => {
    producing = false;
    process.disconnect();
  });
  process.stderr.cork();
  writeRecord();
  writeRecord();
  setImmediate(() => process.stderr.uncork());
}

async function runCommands() {
  const spec = JSON.parse(readFileSync(new URL("../../src/openapi/__fixtures__/spec.json", import.meta.url), "utf8"));
  const writers = {
    "independent-custom": () => undefined,
    "explicit-worker-stderr": (text) => { process.stderr.write(text); },
    "worker-origin-stderr": writeSharedStderr,
    "explicit-periodic-stderr": writeSharedStderr,
    "explicit-continuous-stderr": (text) => {
      strictEqual(process.stderr.writableLength > 0, true);
      writeSharedStderr(text, () => process.send({ warningWritten: true }));
    },
    stalled: () => new Promise(() => undefined),
  };
  const runnerOptions = {
    stderr: activeQueue ? (text) => { writeSync(2, text); } : writers[scenario],
  };
  if (scenario === "formatting-failure") {
    runnerOptions.stdout = (text) => {
      process.stdout.write(text);
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        value() { throw new Error("warning serialization failed"); },
      });
    };
  }
  await Promise.all(Array.from({ length: Number(runs) }, () => {
    const program = new Command("demo").option("--json");
    commandsFromOpenApi(spec, {
      program,
      include: ["listPagedItems"],
      paging: { listPagedItems: { cursorParam: "pageToken", nextField: "nextCursor" } },
      call: () => ({ status: 200, data: { items: [{ id: 1 }], nextCursor: "2" } }),
      runnerOptions,
    });
    return program.parseAsync(args, { from: "user" });
  }));
}

const initialListeners = process.stderr.listenerCount("error");
process.once("exit", (code) => {
  if (code === 0) strictEqual(process.stderr.listenerCount("error"), initialListeners);
});

// The parent ends stdin after setting up its end of the stderr pipe.
for await (const _ of process.stdin) {
  // Wait for EOF.
}

const sharedWorkerStderr = scenario === "shared-worker-stderr";
const workerScenario = isMainThread && {
  "default-worker-stderr": "default",
  "corked-worker-stderr": "corked-stderr",
  "shared-worker-stderr": "explicit-worker-stderr",
  "worker-origin-stderr": "worker-origin-stderr",
}[scenario];
if (workerScenario) {
  const captureStderr = scenario === "corked-worker-stderr" || sharedWorkerStderr;
  if (sharedWorkerStderr) await corkStderrRecord();
  const worker = new Worker(new URL(import.meta.url), {
    argv: [workerScenario, runs, ...args],
    stdout: true,
    stderr: captureStderr,
  });
  worker.stdout.pipe(process.stdout);
  if (sharedWorkerStderr) {
    worker.stderr.pipe(process.stderr, { end: false });
    worker.stderr.once("data", () => {
      // The host submitted its suffix before paging and only flushes here.
      strictEqual(process.stderr.writableLength > 0, true);
      process.stderr.uncork();
    });
  }
  const [exitCode] = await once(worker, "exit");
  process.exitCode = exitCode;
} else {
  if (scenario === "short-write") {
    const originalWrite = fs.writeSync;
    let parts = 0;
    fs.writeSync = (fd, buffer, offset, length, position) => {
      if (fd !== 2) return originalWrite(fd, buffer, offset, length, position);
      parts++;
      if (parts === 2) throw Object.assign(new Error("test stderr backpressure"), { code: "EAGAIN" });
      return originalWrite(fd, buffer, offset, Math.min(length, 7), position);
    };
    syncBuiltinESMExports();
    process.once("exit", () => strictEqual(parts > 1, true));
  }
  const filled = scenario === "backpressure" ? fillStderr() : 0;
  const uncorkAfterSend = scenario === "queued-corked-stderr";
  const queued = scenario === "queued-stderr" || scenario === "uncork-on-idle" || uncorkAfterSend;
  if (uncorkAfterSend) process.stderr.cork();
  if (scenario === "uncork-on-idle") {
    process.stderr.cork();
    process.once("beforeExit", () => process.stderr.uncork());
  }
  if (scenario.endsWith("-uncork-on-idle") || workerOwnsRecord) {
    await corkStderrRecord();
    if (scenario === "early-uncork-on-idle") {
      process.once("beforeExit", () => setImmediate(() => process.stderr.uncork()));
    }
  }
  if (scenario === "explicit-continuous-stderr") produceStderrRecords();
  if (queued) queueStderrRecord();
  if (queueScenario === "corked-stderr" || scenario === "uncork-stderr") {
    process.stderr.cork();
    process.stderr.write('{"level":"info","message":"corked"}\n');
  }
  if (queueScenario === "stalled-stderr") {
    process.stderr._write = () => undefined;
    process.stderr.write('{"level":"info","message":"stalled"}\n');
  }
  if (scenario === "explicit-periodic-stderr") {
    await new Promise((resolve) => writeHostRecord(1, resolve));
    strictEqual(process.stderr.writableLength, 0);
    process.stderr.cork();
    writeHostRecord(2);
  }
  await runCommands();
  if (scenario === "explicit-periodic-stderr") {
    writeHostRecord(3);
    process.stderr.uncork();
    await new Promise((resolve) => writeSharedStderr("", resolve));
    strictEqual(process.stderr.writableLength, 0);
    writeHostRecord(4);
  }
  if (scenario === "late-uncork-on-idle") {
    process.once("beforeExit", () => process.stderr.uncork());
  }
  if (activeQueue) {
    // Flush stdout and exit without running beforeExit or draining the host queue.
    strictEqual(process.stderr.writableLength > 0, true);
    await new Promise((resolve) => process.stdout.write("", resolve));
    process.exit();
  }
  if (scenario === "uncork-stderr" || workerOwnsRecord) process.stderr.uncork();
  if (uncorkAfterSend) {
    // Let the parent release the pipe even on platforms with blocking stdio writes.
    process.send({ filled }, () => process.stderr.uncork());
  } else if (filled > 0 || queued) {
    process.send({ filled });
  }
  if (scenario.startsWith("independent-")) {
    process.stderr.write("independent stderr write\n");
  }
}
