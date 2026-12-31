import { randomUUID } from "node:crypto";
import type { Buffer } from "node:buffer";
import { CommandExitError } from "e2b";
import { quoteArgs, RunFnError, type protectAdapterText } from "@runfn/core";
import type { SandboxHandle } from "./sdk.js";
import { guardedStream, uploadTransfer } from "./transfer.js";

const checkStage = `[ ! -L "$1" ] && [ -d "$1" ] && [ -O "$1" ] &&
  [ "$(stat -c %a -- "$1")" = 700 ]`;
const prepare = `
  unset CDPATH
  umask 077
  root=$(pwd -P)
  mkdir -- "$1"
  if ! ( [ ! -L "$1" ] &&
    cd -P -- "./$1" &&
    [ "$(pwd -P)" = "\${root%/}/$1" ] && [ -O . ] &&
    chmod 00700 -- .
  ) || ! { ${checkStage}; }; then
    rmdir -- "$1"
    exit 1
  fi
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
    [ -e "$part" ] || exit 74
    [ ! -L "$part" ] && [ -d "$part" ] || exit 73
    before=$(pwd -P)
    cd -P -- "$part" || exit 1
    [ "$(pwd -P)" = "\${before%/}/\${part#./}" ] || exit 73
  done
  leaf=./$remaining
  [ ! -L "$leaf" ] || exit 73
`;
const publish = `
  ${checkStage} || exit 1
  exec 8<"$1"
  source=/proc/self/fd/8/$2
  [ ! -L "$source" ] && [ -f "$source" ] && [ -O "$source" ] || exit 1
  ${walk}
  if [ -e "$leaf" ] && [ ! -f "$leaf" ]; then exit 1; fi
  exec 9<.
  # Compare mount IDs so mv cannot fall back to copying across bind mounts.
  stage_mount=$(awk '$1 == "mnt_id:" { print $2 }' /proc/self/fdinfo/8)
  target_mount=$(awk '$1 == "mnt_id:" { print $2 }' /proc/self/fdinfo/9)
  [ -n "$stage_mount" ] && [ "$stage_mount" = "$target_mount" ] || exit 1
  mv -fT -- "$source" "$leaf"
  printf 'runfn published\\n'
`;
const extract = `
  ${checkStage} || exit 1
  staged=$(pwd -P)/$1/$2
  ${walk}
  [ -e "$leaf" ] || exit 74
  [ -f "$leaf" ] && [ ! -e "$staged" ] && [ ! -L "$staged" ] || exit 1
  umask 077
  cp -P --reflink=auto -- "$leaf" "$staged"
  [ ! -L "$staged" ] && [ -f "$staged" ] && [ -O "$staged" ] || exit 73
  printf 'runfn staged\\n'
`;
const remove = `
  ${checkStage} || exit 1
  rm -f -- "$1/$2"
  rmdir -- "$1"
`;

export function singleFile(sandbox: SandboxHandle, credential: Buffer, text: ReturnType<typeof protectAdapterText>, signal: AbortSignal) {
  const stage = ".runfn-transfer-" + randomUUID();
  const name = randomUUID();

  async function command(script: string, options: { signal: AbortSignal }, ...args: string[]) {
    let stdout = "";
    const filter = text.output();
    function collect(chunk: string, end = false) {
      const ready = filter(chunk, end);
      // An oversized path or marker is invalid. Never use its prefix as a path.
      if (stdout.length + ready.length > 4096) throw new RunFnError("TRANSFER_FAILED");
      stdout += ready;
    }
    options.signal.throwIfAborted();
    const { exitCode } = await sandbox.commands.run(quoteArgs(["/bin/sh", "-eu", "-c", script, "runfn", stage, name, ...args]), {
      ...options, shell: ["/bin/sh", "-c"], timeoutMs: script === extract ? 0 : 10_000,
      requestTimeoutMs: 10_000, retainOutput: false,
      onStdout: collect,
    }).catch(error => {
      if (error instanceof CommandExitError) return { exitCode: error.exitCode };
      if (script === publish) throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
      throw error;
    });
    if (exitCode === 73) throw new RunFnError("PATH_OUTSIDE");
    if (exitCode === 74) throw new RunFnError("NOT_FOUND");
    if (exitCode !== 0) throw new RunFnError("TRANSFER_FAILED");
    try {
      collect("", true);
    } catch (error) {
      if (script === publish) throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
      throw error;
    }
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
          throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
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
