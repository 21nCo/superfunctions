import { protectAdapterText } from "@runfn/core";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { callerChild } from "./killed-caller.js";
import { livePoints } from "./points.js";
import { connect, diagnostic, LiveFailure, runPoints, type Plan } from "./run.js";

const entry = fileURLToPath(import.meta.url);
const names = ["killed-caller", "renewals", "transfer", "key", "pause"];
const usage = `Usage: node ${entry} [--plan hobby|pro] [--only POINT ...]
Points: ${names.join(", ")}
Without --only, run all points in the listed order. The default plan is hobby.
Set RUNFN_E2B_KEY_FILE to the dedicated key file. Pause requires E2B Pro or Enterprise.`;

async function keyFromFile() {
  const path = process.env.RUNFN_E2B_KEY_FILE;
  if (!path) throw new LiveFailure("Set RUNFN_E2B_KEY_FILE to the dedicated key file.");
  const keyFile = resolve(path);
  const apiKey = await readFile(keyFile, "utf8").then(value => value.trim(), () => {
    throw new LiveFailure("The dedicated key file could not be read.");
  });
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new LiveFailure("The dedicated key file is empty or invalid.");
  return { apiKey, keyFile };
}

async function main(args: string[]) {
  if (process.send && args[0] === "--caller-child" && /^[a-f0-9-]{36}$/.test(args[1] ?? "")) {
    try {
      await callerChild((await keyFromFile()).apiKey, args[1]);
    } finally {
      process.disconnect?.();
    }
    return;
  }
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  let plan: Plan = "hobby";
  const selected = new Set<string>();
  while (args.length) {
    const [flag, value] = args.splice(0, 2);
    if (flag === "--only" && names.includes(value)) selected.add(value);
    else if (flag === "--plan" && (value === "pro" || value === "hobby")) plan = value;
    else throw new LiveFailure("Invalid arguments. Run with --help.");
  }

  const controller = new AbortController();
  let interrupted: NodeJS.Signals | undefined;
  function interrupt(signal: NodeJS.Signals) {
    interrupted ??= signal;
    controller.abort(new LiveFailure(`Interrupted by ${signal}.`));
  }
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  let containsKey: ((line: string) => boolean) | undefined;
  try {
    const { apiKey, keyFile } = await keyFromFile();
    containsKey = protectAdapterText([apiKey]).contains;
    const points = livePoints(apiKey, entry, keyFile).filter(point => selected.size === 0 || selected.has(point.name));
    await runPoints(points, {
      plan, signal: controller.signal,
      log: line => console.log(containsKey?.(line) ? "[redacted]" : line),
      open: (run, plan) => connect(apiKey, run, plan),
    });
  } catch (error) {
    const line = diagnostic(error);
    console.error(containsKey?.(line) ? "[redacted]" : line);
    process.exitCode = interrupted ? (interrupted === "SIGINT" ? 130 : 143) : 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

main(process.argv.slice(2)).catch(error => {
  if (!process.send) console.error(diagnostic(error));
  process.exitCode = 1;
});
