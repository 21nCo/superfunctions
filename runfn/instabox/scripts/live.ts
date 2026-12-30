import { protectAdapterText } from "@runfn/core";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { callerChild, credentials, killedCaller, stoppedCommand, validateEntry } from "./points.js";
import { diagnostic, LiveFailure, openSession, runPoints, type Point } from "./run.js";

const entry = fileURLToPath(import.meta.url);
const names = ["killed-caller", "credentials", "stopped-command"] as const;
type Name = typeof names[number];
const usage = `Usage: node ${entry} [--only POINT ...] [--vault-name NAME --vault-value VALUE --secret-name NAME --secret-value VALUE]
Points: ${names.join(", ")}
The credentials point needs synthetic RUNFN_ names and test- values. Set RUNFN_INSTABOX_KEY_FILE to the dedicated key file.`;

async function keyFromFile() {
  const path = process.env.RUNFN_INSTABOX_KEY_FILE;
  if (!path) throw new LiveFailure("Set RUNFN_INSTABOX_KEY_FILE to the dedicated key file.");
  const keyFile = resolve(path);
  const apiKey = await readFile(keyFile, "utf8").then(value => value.trim(), () => {
    throw new LiveFailure("The dedicated key file could not be read.");
  });
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new LiveFailure("The dedicated key file is empty or invalid.");
  return { apiKey, keyFile };
}

async function main(args: string[]) {
  if (process.send && args[0] === "--caller-child" && /^[a-f\d-]{36}$/.test(args[1] ?? "")) {
    try {
      await callerChild({ apiKey: (await keyFromFile()).apiKey }, args[1]);
    } finally {
      process.disconnect?.();
    }
    return;
  }
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const selected = new Set<Name>();
  const fixtures = new Map<string, string>();
  const fixtureFlags = new Set(["--vault-name", "--vault-value", "--secret-name", "--secret-value"]);
  while (args.length) {
    const [flag, value] = args.splice(0, 2);
    if (flag === "--only" && names.includes(value as Name)) selected.add(value as Name);
    else if (fixtureFlags.has(flag) && value !== undefined && !fixtures.has(flag)) fixtures.set(flag, value);
    else throw new LiveFailure("Invalid arguments. Run with --help.");
  }

  const active = names.filter(name => !selected.size || selected.has(name));
  const fixturePoint = active.includes("credentials") ? credentials(
    validateEntry({ name: fixtures.get("--vault-name") ?? "", value: fixtures.get("--vault-value") ?? "" }),
    validateEntry({ name: fixtures.get("--secret-name") ?? "", value: fixtures.get("--secret-value") ?? "" }),
  ) : undefined;
  const { apiKey, keyFile } = await keyFromFile();
  const actions = new Map<Name, Point>([
    ["killed-caller", killedCaller(entry, keyFile)],
    ["stopped-command", stoppedCommand],
  ]);
  if (fixturePoint) actions.set("credentials", fixturePoint);

  const controller = new AbortController();
  function interrupt(signal: "SIGINT" | "SIGTERM") {
    if (controller.signal.aborted) return;
    console.log("Cleaning up run machines.");
    controller.abort(new LiveFailure("Interrupted by " + signal + "."));
  }
  const sigint = () => interrupt("SIGINT");
  const sigterm = () => interrupt("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  const { contains } = protectAdapterText([apiKey]);
  try {
    await runPoints(active.map(name => actions.get(name)!), {
      signal: controller.signal,
      log: line => console.log(contains(line) ? "[redacted]" : line),
      open: (run, comparison) => openSession({ apiKey }, run, comparison),
    });
  } catch (error) {
    const line = diagnostic(error);
    console.error(contains(line) ? "[redacted]" : line);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", sigint);
    process.removeListener("SIGTERM", sigterm);
  }
}

main(process.argv.slice(2)).catch(error => {
  if (!process.send) console.error(diagnostic(error));
  process.exitCode = 1;
});
