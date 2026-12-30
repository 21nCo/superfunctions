import { randomUUID } from "node:crypto";
import { guardTransferStream, RunFnError } from "@runfn/core";
import { execute } from "./exec.js";
import { discard, readJson, record, type Api } from "./http.js";
import { WORKSPACE, workspacePath } from "./workspace.js";

const checkStage = `
  [ ! -L "$1" ] && [ -d "$1" ] && [ -O "$1" ] &&
    [ "$(stat -c %a -- "$1")" = 700 ] || exit 1
`;
const prepare = `
  umask 077
  mkdir -- "$1"
  ${checkStage}
  printf 'runfn ready\\n'
`;
const publish = `
  ${checkStage}
  root=$(pwd -P)
  source=$root/$1/$2
  [ ! -L "$source" ] && [ -f "$source" ] && [ -O "$source" ] || exit 1
  parent=.
  remaining=$3
  while [ "\${remaining#*/}" != "$remaining" ]; do
    parent=$parent/\${remaining%%/*}
    remaining=\${remaining#*/}
    [ ! -L "$parent" ] || exit 73
    if [ ! -d "$parent" ]; then mkdir -- "$parent" || [ -d "$parent" ]; fi
    [ ! -L "$parent" ] && [ -d "$parent" ] || exit 73
  done
  unset CDPATH
  cd -P -- "$parent"
  [ "$(pwd -P)" = "$root\${parent#.}" ] || exit 73
  target=./$remaining
  [ ! -L "$target" ] || exit 73
  if [ -e "$target" ] && [ ! -f "$target" ]; then exit 1; fi
  [ "$(stat -c %d -- "$source")" = "$(stat -c %d -- .)" ]
  mv -fT -- "$source" "$target"
  printf 'runfn published\\n'
`;
const cleanup = `
  ${checkStage}
  rm -f -- "$1/$2"
  rmdir -- "$1"
`;

async function stageCommand(api: Api, machine: string, expected: string, script: string, ...args: string[]) {
  let stdout = "";
  const { exitCode } = await execute(api, machine, {
    command: ["/bin/sh", "-eu", "-c", script, "runfn", ...args],
    cwd: ".", timeoutMs: 10_000, signal: AbortSignal.timeout(10_000),
    onStdout: chunk => {
      if (stdout.length <= expected.length) stdout += Buffer.from(chunk.subarray(0, expected.length + 1)).toString();
    },
  });
  if (exitCode === 73) throw new RunFnError("PATH_OUTSIDE");
  if (exitCode !== 0 || stdout !== expected) throw new RunFnError("TRANSFER_FAILED");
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
