import { strictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { commandsFromOpenApi } from "../../dist/openapi/index.js";

const spec = JSON.parse(readFileSync(new URL("../../src/openapi/__fixtures__/spec.json", import.meta.url), "utf8"));
const [scenario, runs, ...args] = process.argv.slice(2);
const writers = {
  "independent-custom": () => undefined,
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
if (scenario === "ended-worker-stderr") {
  process.stderr.end();
}
const initialListeners = process.stderr.listenerCount("error");
process.once("beforeExit", () => {
  strictEqual(process.stderr.listenerCount("error"), initialListeners);
});

// The parent ends stdin after setting up its end of the stderr pipe.
for await (const _ of process.stdin) {
  // Wait for EOF.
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
if (scenario.startsWith("independent-")) {
  process.stderr.write("independent stderr write\n");
}
