import { readFileSync } from "node:fs";
import { Command } from "commander";
import { commandsFromOpenApi } from "../../dist/openapi/index.js";

const spec = JSON.parse(readFileSync(new URL("../../src/openapi/__fixtures__/spec.json", import.meta.url), "utf8"));
const program = new Command("demo").option("--json");
commandsFromOpenApi(spec, {
  program,
  include: ["listPagedItems"],
  paging: { listPagedItems: { cursorParam: "pageToken", nextField: "nextCursor" } },
  call: () => ({ status: 200, data: { items: [{ id: 1 }], nextCursor: "2" } }),
});

// The parent ends stdin once it has closed its end of the stderr pipe.
for await (const _ of process.stdin) {
  // Wait for EOF.
}
await program.parseAsync(process.argv.slice(2), { from: "user" });
