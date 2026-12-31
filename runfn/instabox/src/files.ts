import { randomUUID } from "node:crypto";
import { guardTransferStream, RunFnError } from "@runfn/core";
import { execute } from "./exec.js";
import { discard, readJson, record, type Api } from "./http.js";
import { WORKSPACE, workspacePath } from "./workspace.js";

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
  printf 'runfn ready\\n'
`;
const publish = `
  ${checkStage} || exit 1
  exec 8<"$1"
  source=/proc/self/fd/8/$2
  [ ! -L "$source" ] && [ -f "$source" ] && [ -O "$source" ] || exit 1
  unset CDPATH
  remaining=$3
  while [ "\${remaining#*/}" != "$remaining" ]; do
    part=./\${remaining%%/*}
    remaining=\${remaining#*/}
    [ ! -L "$part" ] || exit 73
    if [ ! -d "$part" ]; then mkdir -- "$part" || [ -d "$part" ]; fi
    [ ! -L "$part" ] && [ -d "$part" ] || exit 73
    before=$(pwd -P)
    cd -P -- "$part" || exit 1
    [ "$(pwd -P)" = "\${before%/}/\${part#./}" ] || exit 73
  done
  target=./$remaining
  [ ! -L "$target" ] || exit 73
  if [ -e "$target" ] && [ ! -f "$target" ]; then exit 1; fi
  exec 9<.
  # Compare mount IDs so mv cannot fall back to copying across bind mounts.
  stage_mount=$(awk '$1 == "mnt_id:" { print $2 }' /proc/self/fdinfo/8)
  target_mount=$(awk '$1 == "mnt_id:" { print $2 }' /proc/self/fdinfo/9)
  [ -n "$stage_mount" ] && [ "$stage_mount" = "$target_mount" ] || exit 1
  mv -fT -- "$source" "$target"
  printf 'runfn published\\n'
`;
const cleanup = `
  ${checkStage} || exit 1
  exec 8<"$1"
  [ "$(readlink -- /proc/self/fd/8)" = "$(pwd -P)/$1" ] &&
    [ -O /proc/self/fd/8/. ] && [ "$(stat -c %a -- /proc/self/fd/8/.)" = 700 ] || exit 1
  rm -f -- "/proc/self/fd/8/$2"
  rmdir -- "$1"
`;

async function stageCommand(api: Api, machine: string, expected: string, script: string, ...args: string[]) {
  let stdout = "";
  let oversized = false;
  const { exitCode, timedOut } = await execute(api, machine, {
    command: ["/bin/sh", "-eu", "-c", script, "runfn", ...args],
    cwd: ".", timeoutMs: 10_000, signal: AbortSignal.timeout(10_000),
    onStdout: chunk => {
      if (stdout.length + chunk.byteLength > expected.length) oversized = true;
      if (!oversized) stdout += Buffer.from(chunk).toString();
    },
  });
  if (script === publish && timedOut) throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
  if (exitCode === 73) throw new RunFnError("PATH_OUTSIDE");
  if (exitCode !== 0) throw new RunFnError("TRANSFER_FAILED");
  if (oversized || stdout !== expected) {
    if (script === publish) throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
    throw new RunFnError("TRANSFER_FAILED");
  }
}

export function transfers(api: Api, machineRoute: (id: string) => string, credential: Buffer) {
  const route = (machine: string, suffix: string, path: string) =>
    machine + suffix + "?" + new URLSearchParams({ path });

  return {
    async upload(id: string, relativePath: string, body: ReadableStream<Uint8Array>) {
      const machine = machineRoute(id);
      workspacePath(api, relativePath);
      const stage = ".runfn-transfer-" + randomUUID();
      const name = randomUUID();
      const path = WORKSPACE + "/" + stage + "/" + name;
      try {
        await stageCommand(api, machine, "runfn ready\n", prepare, stage);
        const signal = AbortSignal.timeout(7_200_000);
        const checked = guardTransferStream(body, credential, undefined, signal);
        const response = await api.request(route(machine, "/files", path), {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          duplex: "half",
          body: checked,
          signal,
        }, { transfer: true }).finally(() => {
          if (!checked.locked) void checked.cancel().catch(() => {});
        });
        if (response.status !== 200 && response.status !== 201) {
          discard(response);
          throw new RunFnError("TRANSFER_FAILED");
        }
        const written = record(await readJson(response, "TRANSFER_FAILED"));
        if (written.path !== path) throw new RunFnError("PATH_OUTSIDE");
        await stageCommand(api, machine, "runfn published\n", publish, stage, name, relativePath);
      } finally {
        await stageCommand(api, machine, "", cleanup, stage, name).catch(() => {});
      }
    },
    async download(id: string, relativePath: string) {
      const path = workspacePath(api, relativePath);
      const response = await api.request(route(machineRoute(id), "/files/content", path), {
        headers: { Accept: "application/octet-stream" },
        signal: AbortSignal.timeout(7_200_000),
      }, { transfer: true });
      let resolved: string;
      try {
        resolved = decodeURIComponent(response.headers.get("X-Instabox-File-Path") ?? "");
      } catch {
        discard(response);
        throw new RunFnError("TRANSFER_FAILED");
      }
      if (!resolved || response.status !== 200 || !response.body) {
        discard(response);
        throw new RunFnError("TRANSFER_FAILED");
      }
      if (resolved !== path) {
        discard(response);
        throw new RunFnError("PATH_OUTSIDE");
      }

      return guardTransferStream(response.body, credential);
    },
  };
}
