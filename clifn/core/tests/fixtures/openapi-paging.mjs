import { strictEqual } from "node:assert";
import { once } from "node:events";
import { readFileSync, writeSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { Command } from "commander";
import { commandsFromOpenApi } from "../../dist/openapi/index.js";

const [scenario, runs, ...args] = process.argv.slice(2);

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

async function runCommands() {
  const spec = JSON.parse(readFileSync(new URL("../../src/openapi/__fixtures__/spec.json", import.meta.url), "utf8"));
  const writers = {
    "independent-custom": () => undefined,
    "explicit-worker-stderr": (text) => { process.stderr.write(text); },
    stalled: () => new Promise(() => undefined),
  };
  const runnerOptions = { stderr: writers[scenario] };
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
process.once("beforeExit", () => {
  strictEqual(process.stderr.listenerCount("error"), initialListeners);
});

// The parent ends stdin after setting up its end of the stderr pipe.
for await (const _ of process.stdin) {
  // Wait for EOF.
}

if (scenario === "default-worker-stderr") {
  const worker = new Worker(new URL(import.meta.url), {
    argv: ["default", runs, ...args],
    stdout: true,
  });
  worker.stdout.pipe(process.stdout);
  const [exitCode] = await once(worker, "exit");
  process.exitCode = exitCode;
} else {
  const filled = scenario === "backpressure" ? fillStderr() : 0;
  await runCommands();
  if (filled > 0) process.send({ filled });
  if (scenario.startsWith("independent-")) {
    process.stderr.write("independent stderr write\n");
  }
}
