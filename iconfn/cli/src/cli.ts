#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as typeof import("../package.json");
const actual = `${name}@${version}`;

function installedBarePin(): string | undefined {
  // npm can link the project's shared iconfn bin directly to this CLI.
  let entry: string;
  try {
    entry = createRequire(import.meta.url).resolve("iconfn");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
  const bare = JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8"));
  if (bare.name === "iconfn" && bare.frontDoor?.cli === name && typeof bare.version === "string") {
    return `${name}@${bare.version}`;
  }
  return undefined;
}

const shimPin = process.env.BARE_EXPECTED_CLI;
const expected = shimPin?.startsWith(`${name}@`) ? shimPin : installedBarePin();
if (expected && expected !== actual) {
  console.error(`iconfn: expected ${expected}, found ${actual}. Run npx ${expected}.`);
  process.exitCode = 1;
} else {
  if (shimPin === actual) delete process.env.BARE_EXPECTED_CLI;
  const { runCli } = await import("../../typescript/src/command.js");
  process.exitCode = await runCli(process.argv.slice(2), console, version);
}
