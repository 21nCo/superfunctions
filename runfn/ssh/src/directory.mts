import { constants, lstatSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { RunFnError } from "@runfn/core";

export const linuxPathOnly = 0o10000000;

export function directoryChanged(code: "PATH_OUTSIDE" | "STOP_FAILED" = "PATH_OUTSIDE") {
  const error = new RunFnError(code, { providerCode: "DIRECTORY_CHANGED" });
  error.message = "RunFn could not verify the directory identity. Files were left in place.";
  return error;
}

export function sameDirectory(actual: Stats | undefined, expected: Stats): boolean {
  return !!actual?.isDirectory() && actual.dev === expected.dev && actual.ino === expected.ino && actual.uid === expected.uid;
}

export function checkDirectory(path: string | Buffer, expected: Stats) {
  try {
    if (sameDirectory(lstatSync(path, { throwIfNoEntry: false }), expected)) return;
  } catch { /* An unverifiable path cannot be used. */ }
  throw directoryChanged();
}

export async function pinDirectory<T extends string | Buffer>(path: T, expected: Stats, flags = linuxPathOnly) {
  const handle = await open(path, flags | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") throw directoryChanged();
    throw error;
  });
  try {
    if (!sameDirectory(await handle.stat(), expected)) throw directoryChanged();
    checkDirectory(path, expected);
    return { handle, path: process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : path };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
