import { buildScriptWorkerUrl } from "../../build-script-worker.js";

// Source-based callers (including tests) build once. The package build replaces
// this module with the embedded URL, so installed runners need no build tools.
let workerUrl: Promise<string> | undefined;

export function getScriptWorkerUrl(): Promise<string> {
  return workerUrl ??= buildScriptWorkerUrl();
}
