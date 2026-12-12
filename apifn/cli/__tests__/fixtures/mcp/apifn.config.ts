import { writeSync } from "node:fs";

// Writes at import, through the console, process.stdout and file descriptor 1 itself (as
// sonic-boom, pino's default destination, does); `apifn mcp`'s stdout must carry none of it.
console.log("fixture config loaded");
process.stdout.write("fixture config banner\n");
writeSync(1, "fixture config fd1\n");

export default {
  router: "./router.ts",
  openapi: { info: { title: "Fixture API", version: "2.3.4" } },
};
