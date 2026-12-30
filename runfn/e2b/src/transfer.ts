import { randomUUID } from "node:crypto";
import type { Buffer } from "node:buffer";
import { CommandExitError } from "e2b";
import { guardTransferStream, quoteArgs, RunFnError, type CopyOptions } from "@runfn/core";
import { archiveLimits, archiveWireLimit } from "@runfn/core/archive";
import { mapError, type SandboxHandle } from "./sdk.js";

export function guardedStream(
  source: ReadableStream<Uint8Array>,
  credential: Buffer,
  cleanup?: () => Promise<void>,
  signal?: AbortSignal,
) {
  return guardTransferStream(source, credential, cleanup, signal, error => mapError(error, "TRANSFER_FAILED"));
}

export async function uploadTransfer(
  sandbox: SandboxHandle, path: string, source: ReadableStream<Uint8Array>, credential: Buffer, signal: AbortSignal,
) {
  const checked = guardedStream(source, credential, undefined, signal);
  try {
    return await sandbox.files.write(path, checked, { signal });
  } finally {
    if (!checked.locked) await checked.cancel().catch(() => {});
  }
}

const prepareDownload = `
  if ! find /dev/null -printf 'first\\0second\\0' 2>/dev/null |
      awk 'BEGIN { RS = "\\0" } NR == 1 && $0 == "first" { first = 1 }
           END { if (!(first && NR == 2 && $0 == "second")) exit 1 }'; then
    exit 78
  fi
  umask 077
  mkdir -- "$1"
`;

export function archiveTransfer(sandbox: SandboxHandle, credential: Buffer, signal: AbortSignal) {
  const stage = `.runfn-transfer-${randomUUID()}`;
  const archive = `${stage}/content.tar`;
  async function command(script: string, ...args: string[]) {
    const result = await sandbox.commands.run(quoteArgs(["/bin/sh", "-eu", "-c", script, "runfn", ...args]), {
      timeoutMs: 0, signal, retainOutput: false,
    }).catch(error => {
      if (script === prepareDownload && error instanceof CommandExitError && error.exitCode === 78) {
        throw new RunFnError("UNSUPPORTED");
      }
      throw error;
    });
    if (script === prepareDownload && result.exitCode === 78) throw new RunFnError("UNSUPPORTED");
    if (result.exitCode !== 0) throw new RunFnError("TRANSFER_FAILED");
  }
  const cleanup = async () => {
    await sandbox.commands.run(quoteArgs(["rm", "-rf", "--", stage]), {
      timeoutMs: 2000, requestTimeoutMs: 2000, retainOutput: false,
    }).catch(() => {});
  };
  return {
    async upload(path: string, source: ReadableStream<Uint8Array>) {
      // Core supplies an archive of regular files and directories. Extract
      // into a private sibling on the same filesystem and publish only once.
      await command('umask 077; mkdir -- "$1"', stage);
      try {
        await uploadTransfer(sandbox, archive, source, credential, signal);
        await command(`
          root=$(pwd -P)
          parent=$(realpath -m -- "$(dirname -- "$2")")
          case "$parent/" in "$root/"*) ;; *) exit 1 ;; esac
          mkdir -p -- "$parent"
          target=$parent/$(basename -- "$2")
          if [ -e "$target" ] || [ -L "$target" ]; then exit 1; fi
          mkdir -- "$1/unpacked"
          tar --no-same-owner -xf "$1/content.tar" -C "$1/unpacked"
          mv -T --no-clobber -- "$1/unpacked" "$target"
          [ ! -d "$1/unpacked" ]
        `, stage, path);
      } finally {
        await cleanup();
      }
    },
    async download(path: string, options: CopyOptions = {}) {
      const limits = archiveLimits(options);
      const blocks = Math.floor(archiveWireLimit(limits) / 512);
      await command(prepareDownload, stage);
      try {
        // Pack only entries counted by the scan. Also cap the staged file in
        // the kernel, since a file can grow after its size has been counted.
        await command(`
          root=$(pwd -P)
          source=$(realpath -e -- "$2")
          case "$source/" in "$root/"*) ;; *) exit 1 ;; esac
          [ ! -L "$2" ]
          export POSIXLY_CORRECT=1 LC_ALL=C
          ulimit -f "$3"
          cd -- "$source"
          (find . -printf '%y %s %p\\0' && printf 'complete\\0') | awk \
            -v total="$4" -v file="$5" -v entries="$6" -v depth="$7" '
              BEGIN { RS = ORS = "\\0" }
              $0 == "complete" { completed = 1; next }
              {
                rest = substr($0, 3)
                splitAt = index(rest, " ")
                size = substr(rest, 1, splitAt - 1) + 0
                name = substr(rest, splitAt + 1)
                if (name != ".") {
                  path = name
                  if (++count > entries || gsub("/", "/", path) > depth) exit 1
                  if (substr($0, 1, 1) == "f" && (size > file || (bytes += size) > total)) exit 1
                }
                print name
              }
              END { if (!completed) exit 1 }
            ' > "$root/$1/members"
          tar --format=pax --hard-dereference --null --no-recursion \
            -T "$root/$1/members" -cf "$root/$1/content.tar"
        `, stage, path, String(blocks), String(limits.maxBytes), String(limits.maxFileBytes),
        String(limits.maxEntries), String(limits.maxDepth));
        return guardedStream(await sandbox.files.read(archive, { format: "stream", signal }), credential, cleanup, signal);
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
  };
}
