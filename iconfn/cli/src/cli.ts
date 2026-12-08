#!/usr/bin/env node

import { name, version } from "../package.json";

const expected = process.env.BARE_EXPECTED_CLI;
const actual = `${name}@${version}`;
if (expected?.startsWith(`${name}@`) && expected !== actual) {
  console.error(`iconfn: expected ${expected}, found ${actual}. Run npx ${expected}.`);
  process.exitCode = 1;
} else {
  if (expected === actual) delete process.env.BARE_EXPECTED_CLI;
  const { runCli } = await import("../../typescript/src/command.js");
  process.exitCode = await runCli(process.argv.slice(2), console, version);
}
