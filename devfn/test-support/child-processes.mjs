import { spawn } from "node:child_process";
import { once } from "node:events";

/** Force-stop a spawned test child process and wait for it to exit. */
export async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

/** Spawn a minimal Node child process that stays alive until stopped, registering teardown if given. */
export function spawnSleeper(registerCleanup, script = "setInterval(() => {}, 1000)") {
  const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  if (registerCleanup) registerCleanup(() => stopChild(child));
  return child;
}
