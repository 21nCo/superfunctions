// Temp directories that a test file removes after each test, whether the test passes,
// fails or times out, together with any process still running from them. Node built-ins
// only, like leak-guard.mjs.

import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { removeTree, stopProcessesUnder } from "./leak-guard.mjs";

/**
 * Registers teardown with the given hook (Vitest's `afterEach` or `afterAll`) and returns a
 * function that creates a temp directory with the given prefix. The hook stops verified test
 * processes that name the directories, reports unresolved matches and removes the directories.
 * Vitest runs the hook after a test times out, while a `finally` in the test only runs once the
 * stalled call settles.
 */
export function temporaryDirectories(hook) {
  let created = [];
  let since = Date.now();
  hook(async () => {
    const directories = created;
    created = [];
    if (directories.length === 0) return;
    // The directories are removed whether or not the processes could be listed; a listing that fails still fails the test.
    const cleanup = await stopProcessesUnder(directories, since).catch((error) => ({
      unstopped: [], ambiguous: [], notes: [error.message],
    }));
    const failed = directories.filter((directory) => !removeTree(directory));
    since = Date.now();
    const notes = [
      ...cleanup.notes,
      ...cleanup.unstopped.map((entry) => `Process ${entry.pid} still runs from a test's temp directory: it outlived SIGKILL, or the guard could not tell it was still the process it had listed, so it did not signal it: ${entry.command}`),
      ...cleanup.ambiguous.map((entry) => `Process ${entry.pid} names a test's temp directory (ownership could not be verified; not signalled): ${entry.command}`),
      ...failed.map((directory) => `Could not remove the temp directory ${directory}.`),
    ];
    if (notes.length > 0) throw new Error(notes.join("\n"));
  }, 30_000);
  return (prefix) => {
    if (created.length === 0) since = Date.now();
    const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
    created.push(directory);
    return directory;
  };
}
