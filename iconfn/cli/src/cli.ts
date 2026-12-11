#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { runCli } from "../../typescript/src/command.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as typeof import("../package.json");
process.exitCode = await runCli(process.argv.slice(2), console, version);
