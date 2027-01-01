#!/usr/bin/env node
import { name, version } from "../package.json";
import { expectedCliMismatch } from "./expected-cli.js";
import { runSecFnCli } from "./run.js";

const mismatch = expectedCliMismatch({ name, version });
if (mismatch) {
  console.error(`secfn: ${mismatch}`);
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  console.log(version);
} else {
  runSecFnCli(args).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
