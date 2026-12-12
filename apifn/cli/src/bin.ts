#!/usr/bin/env node

import { runCli } from "./index.js";
import { withSignalAbort } from "./signals.js";

void (async () => {
  const argv = process.argv.slice(2);
  // Signals are owned only while a command asks: `apifn check` while it writes files it must roll
  // back, `apifn mcp` so a signal stops its loader and server first. Every other command keeps the
  // default signal actions (`apifn serve` stops on Ctrl-C).
  const code = await withSignalAbort((owner) => runCli(argv, owner));
  if (code !== 0) {
    process.exitCode = code;
  }
})();
