// A native keychain stand-in shared by processes: one file per entry, limited like a Windows
// generic credential (2,560 bytes of UTF-16). Run as a script, it refreshes a rejected token.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const windowsBlobBytes = 2560;

/** Refuse a value larger than one Windows generic credential, as Credential Manager does. */
export function assertFitsWindowsCredential(value) {
  if (Buffer.byteLength(value, "utf16le") > windowsBlobBytes) throw new Error("test-credential-too-large");
}

export function fileKeychain(dir) {
  mkdirSync(dir, { recursive: true });
  const path = (service, account) => join(dir, Buffer.from(`${service}\n${account}`).toString("base64url"));
  return {
    async get(service, account) {
      try {
        return readFileSync(path(service, account), "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw error;
      }
    },
    async set(service, account, value) {
      assertFitsWindowsCredential(value);
      const target = path(service, account);
      writeFileSync(`${target}.tmp-${process.pid}`, value);
      renameSync(`${target}.tmp-${process.pid}`, target);
    },
    async delete(service, account) {
      rmSync(path(service, account), { force: true });
    },
    /** The accounts that hold an entry. */
    accounts: () => readdirSync(dir).map((name) => Buffer.from(name, "base64url").toString("utf8").split("\n")[1]),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { createCliAuth } = await import("@clifn/core/auth");
  const [homedir, dir, rejectedToken] = process.argv.slice(2);
  const auth = createCliAuth({ appName: "test-cli", paths: { homedir, env: {} }, keychain: fileKeychain(dir) });
  process.send?.("ready");
  // Keep token text off stdout and stderr: the exit status reports whether a new token was served.
  const token = await auth.getAccessToken({ rejectedToken });
  if (token === rejectedToken) process.exitCode = 1;
}
