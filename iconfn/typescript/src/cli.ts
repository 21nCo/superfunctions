#!/usr/bin/env node

import { version } from "../package.json";

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  console.log(version);
} else if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
  console.log("Usage: iconfn --version");
} else {
  console.error("Usage: iconfn --version");
  process.exitCode = 2;
}
