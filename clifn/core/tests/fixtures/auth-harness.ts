import { expect, vi } from "vitest";
import { assertFitsWindowsCredential } from "./file-keychain.mjs";

/** An in-memory native keychain; with windowsLimit, it refuses a value larger than one Windows credential. */
export function memoryKeychain({ windowsLimit = false } = {}) {
  const entries = new Map<string, string>();
  const id = (service: string, account: string) => `${service}/${account}`;
  const keychain = {
    get: vi.fn(async (service: string, account: string) => entries.get(id(service, account)) ?? null),
    set: vi.fn(async (service: string, account: string, value: string) => {
      if (windowsLimit) assertFitsWindowsCredential(value);
      entries.set(id(service, account), value);
    }),
    delete: vi.fn(async (service: string, account: string) => {
      entries.delete(id(service, account));
    }),
  };
  const accounts = () => [...entries.keys()].map((key) => key.slice(key.indexOf("/") + 1));
  return { entries, keychain, id, accounts };
}

export function captureOutput() {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  return { stdout, stderr, expectNoStdout: () => expect(stdout).not.toHaveBeenCalled() };
}
