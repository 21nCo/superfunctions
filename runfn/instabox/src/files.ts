import { posix } from "node:path";
import { guardTransferStream, RunFnError, validateWorkspacePath } from "@runfn/core";
import { absent, discard, readJson, record, type Api } from "./http.js";

const WORKSPACE = "/data/home";
const MAX_REMOTE_PATH_BYTES = 4096;

export function workspacePath(api: Api, relativePath: string): string {
  const path = WORKSPACE + "/" + validateWorkspacePath(relativePath);
  if (Buffer.byteLength(path) > MAX_REMOTE_PATH_BYTES || api.containsKey(relativePath)) {
    throw new RunFnError("PATH_OUTSIDE");
  }
  return path;
}

export function transfers(api: Api, machineRoute: (id: string) => string, credential: Buffer) {
  const route = (machine: string, suffix: string, path: string, parents = false) =>
    machine + suffix + "?" + new URLSearchParams({ path, ...(parents && { parents: "true" }) });

  // The API follows links. Check the resolved parent and its next entry before
  // sending bytes, including when the entry is a dangling link.
  async function checkDestination(machine: string, path: string) {
    const signal = AbortSignal.timeout(10_000);
    let parent = posix.dirname(path);
    while (true) {
      let response: Response;
      try {
        response = await api.request(route(machine, "/files", parent), { signal }, { transfer: true });
      } catch (error) {
        if (!absent(error) || parent === WORKSPACE) throw error;
        parent = posix.dirname(parent);
        continue;
      }
      const dir = record(await readJson(response, "TRANSFER_FAILED"));
      if (dir.path !== parent) throw new RunFnError("PATH_OUTSIDE");
      if (dir.type !== "dir" || (dir.entries !== undefined && !Array.isArray(dir.entries))) {
        throw new RunFnError("TRANSFER_FAILED");
      }
      const nextName = path.slice(parent.length + 1).split("/", 1)[0];
      const entries = dir.entries ?? [];
      const entry = entries.map(record).find(({ name }) => name === nextName);
      if (entry?.type === "symlink") throw new RunFnError("PATH_OUTSIDE");
      if (entry ? entry.type !== "file" || parent !== posix.dirname(path) : dir.truncated === true) {
        throw new RunFnError("TRANSFER_FAILED");
      }
      return;
    }
  }

  return {
    async upload(id: string, relativePath: string, body: ReadableStream<Uint8Array>) {
      const machine = machineRoute(id);
      const path = workspacePath(api, relativePath);
      await checkDestination(machine, path);
      const signal = AbortSignal.timeout(7_200_000);
      const checked = guardTransferStream(body, credential, undefined, signal);
      const response = await api.request(route(machine, "/files", path, true), {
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

      const reader = response.body.getReader();
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) {
              controller.close();
              reader.releaseLock();
            } else {
              controller.enqueue(chunk.value);
            }
          } catch {
            controller.error(new RunFnError("TRANSFER_FAILED"));
            reader.releaseLock();
          }
        },
        async cancel() {
          try {
            await reader.cancel();
          } catch {
            throw new RunFnError("TRANSFER_FAILED");
          } finally {
            reader.releaseLock();
          }
        },
      });
    },
  };
}
