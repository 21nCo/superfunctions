import { randomUUID } from "node:crypto";
import type { Buffer } from "node:buffer";
import { CommandExitError } from "e2b";
import { quoteArgs, RunFnError } from "@runfn/core";
import type { SandboxHandle } from "./sdk.js";
import { guardedStream, uploadTransfer } from "./transfer.js";

const checkStage = `
  [ ! -L "$1" ] && [ -d "$1" ] && [ -O "$1" ] &&
    [ "$(stat -c %a -- "$1")" = 700 ] || exit 1
`;
const prepare = `
  umask 077
  mkdir -- "$1"
  ${checkStage}
  pwd -P
`;
// Traverse one component at a time. -P anchors each subsequent operation
// in the directory entered. For a download, require every parent to exist.
const walk = `
  unset CDPATH
  remaining=$3
  while case "$remaining" in */*) true;; *) false;; esac; do
    part=./\${remaining%%/*}
    remaining=\${remaining#*/}
    [ ! -L "$part" ] || exit 73
    if [ "$4" = write ] && [ ! -d "$part" ]; then mkdir -- "$part" || [ -d "$part" ]; fi
    [ ! -L "$part" ] && [ -d "$part" ] || exit 73
    before=$(pwd -P)
    cd -P -- "$part"
    [ "$(pwd -P)" = "\${before%/}/\${part#./}" ] || exit 73
  done
  leaf=./$remaining
  [ ! -L "$leaf" ] || exit 73
`;
const publish = `
  ${checkStage}
  source=$(pwd -P)/$1/$2
  [ ! -L "$source" ] && [ -f "$source" ] && [ -O "$source" ] || exit 1
  ${walk}
  if [ -e "$leaf" ] && [ ! -f "$leaf" ]; then exit 1; fi
  [ "$(stat -c %d -- "$source")" = "$(stat -c %d -- .)" ]
  mv -fT -- "$source" "$leaf"
  printf 'runfn published\\n'
`;
const extract = `
  ${checkStage}
  staged=$(pwd -P)/$1/$2
  ${walk}
  [ -f "$leaf" ] && [ ! -e "$staged" ] && [ ! -L "$staged" ] || exit 1
  umask 077
  cp -P --reflink=auto -- "$leaf" "$staged"
  [ ! -L "$staged" ] && [ -f "$staged" ] && [ -O "$staged" ] || exit 73
  printf 'runfn staged\\n'
`;
const remove = `
  ${checkStage}
  rm -f -- "$1/$2"
  rmdir -- "$1"
`;

export function singleFile(sandbox: SandboxHandle, credential: Buffer, signal: AbortSignal) {
  const stage = ".runfn-transfer-" + randomUUID();
  const name = randomUUID();

  async function command(script: string, options: { signal: AbortSignal }, ...args: string[]) {
    let stdout = "";
    const { exitCode } = await sandbox.commands.run(quoteArgs(["/bin/sh", "-eu", "-c", script, "runfn", stage, name, ...args]), {
      ...options, shell: ["/bin/sh", "-c"], timeoutMs: 10_000, requestTimeoutMs: 10_000, retainOutput: false,
      onStdout: chunk => { if (stdout.length <= 4096) stdout += chunk.slice(0, 4097); },
    }).catch(error => {
      if (error instanceof CommandExitError) return { exitCode: error.exitCode };
      throw error;
    });
    if (exitCode === 73) throw new RunFnError("PATH_OUTSIDE");
    if (exitCode !== 0) throw new RunFnError("TRANSFER_FAILED");
    return stdout;
  }

  async function preparePath() {
    const root = await command(prepare, { signal });
    if (!/^\/[^\0\r\n]*\n$/.test(root) || root.length > 4096) throw new RunFnError("TRANSFER_FAILED");
    return root.slice(0, -1).replace(/\/$/, "") + "/" + stage + "/" + name;
  }

  const cleanup = async () => {
    await command(remove, { signal: AbortSignal.timeout(10_000) }).catch(() => {});
  };

  return {
    async upload(path: string, source: ReadableStream<Uint8Array>) {
      try {
        const staged = await preparePath();
        const written = await uploadTransfer(sandbox, staged, source, credential, signal);
        if (written?.path !== staged) throw new RunFnError("PATH_OUTSIDE");
        if (await command(publish, { signal }, path, "write") !== "runfn published\n") {
          throw new RunFnError("TRANSFER_FAILED");
        }
      } finally {
        await cleanup();
      }
    },
    async download(path: string) {
      try {
        const staged = await preparePath();
        if (await command(extract, { signal }, path, "read") !== "runfn staged\n") {
          throw new RunFnError("TRANSFER_FAILED");
        }
        return guardedStream(await sandbox.files.read(staged, { format: "stream", signal }), credential, cleanup, signal);
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
  };
}
