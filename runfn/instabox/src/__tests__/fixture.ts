import { createHash } from "node:crypto";
import { runfn, type MachineMetadata } from "@runfn/core";
import { vi } from "vitest";
import { instabox, type InstaboxOptions } from "../index.js";

export const apiKey = "test-api-key";
export const apiOrigin = "https://instabox.example.test";
export const machineId = "m_" + "a".repeat(26);
export const otherMachineId = "m_" + "b".repeat(26);
export const createId = "op_test_create";
export const deleteId = "op_test_delete";
export const home = "/data/home";
export const lifeMs = 90_000;
export const request = { idempotencyKey: "test-create", maxLifeMs: lifeMs, leaseMs: lifeMs };

export function errorBody(code: string, retryAfterSeconds?: number) {
  return {
    code,
    message: "test provider error",
    requestId: "test-request",
    retryable: retryAfterSeconds !== undefined,
    retryAfterSeconds,
    operationId: null,
  };
}

export function failure(status: number, code: string, retryAfterSeconds?: number) {
  return Response.json({ error: errorBody(code, retryAfterSeconds) }, { status });
}

function sandbox(id: string, metadata: MachineMetadata, deleteAfterSeconds: number) {
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  return {
    id, metadata, name: "test-box", state: "creating", desiredState: "running", revision: 1,
    operationId: createId, createdAt: stamp, updatedAt: stamp, runStartedAt: null, cooldownUntil: null,
    deleteAt: new Date(now + deleteAfterSeconds * 1_000).toISOString(),
    template: { id: "test-template", version: "test-version", digest: "test-template-digest" },
    spec: { vcpus: 4, memMiB: 8192, persistentDiskGiB: 25 },
    storage: { sizeGiB: 25, mountPath: "/data", persistent: true, synced: true },
    runtime: { ready: false }, autoSuspendAfterSeconds: 1800, maxRunMinutes: 60,
    guestUser: "dev", orgId: "test-org", vault: false,
  };
}

export function operation(type: "create" | "delete", state: string, error: ReturnType<typeof errorBody> | null = null) {
  const stamp = new Date().toISOString();
  return {
    id: type === "create" ? createId : deleteId,
    machineId, type, state, error, createdAt: stamp, updatedAt: stamp,
  };
}

export function frame(event: string, data: unknown) {
  return "event: " + event + "\r\ndata: " + JSON.stringify(data) + "\r\n\r\n";
}

export function exit(exitCode = 0) {
  return frame("exit", { stdout: "", stderr: "", truncated: false, timedOut: false, exitCode });
}

/** What the adapter adds to the caller's labels at creation. */
export function lifeLabels(maxLifeMs: number, leaseMs = maxLifeMs) {
  return { "runfn.maxLifeMs": String(maxLifeMs), "runfn.leaseMs": String(leaseMs) };
}

export function sse(body: BodyInit) {
  return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

interface Call {
  readonly url: URL;
  readonly init: RequestInit;
  readonly method: string;
  readonly headers: Headers;
}

const createFields = new Set(["templateId", "vcpus", "memMiB", "metadata", "deleteAfterSeconds", "vault"]);
const validDelay = (value: unknown) => Number.isInteger(value) && Number(value) >= 60 && Number(value) <= 86_400;

export function setup(
  intercept?: (call: Call, next: () => Promise<Response>) => Response | Promise<Response>,
  options: Partial<InstaboxOptions> = {},
) {
  const calls: Call[] = [];
  const files = new Map<string, ArrayBuffer>();
  const stages = new Set<string>();
  const other = sandbox(otherMachineId, { team: "other" }, 90);
  other.state = "running";
  let box: ReturnType<typeof sandbox> | undefined;
  let createOperation: ReturnType<typeof operation> | undefined;
  let creation: { key: string; body: string } | undefined;

  async function respond({ url, init, method, headers }: Call): Promise<Response> {
    const route = url.pathname;
    // Every documented change of a machine's lifecycle needs its own key.
    if (["POST", "PATCH", "DELETE"].includes(method) && !route.endsWith("/exec") && !headers.has("Idempotency-Key")) {
      return failure(400, "bad_request");
    }
    if (route === "/v1/machines" && method === "POST") {
      const key = headers.get("Idempotency-Key");
      const raw = String(init.body);
      if (!key || !validDelay(JSON.parse(raw).deleteAfterSeconds)) return failure(400, "bad_request");
      if (Object.keys(JSON.parse(raw)).some((field) => !createFields.has(field))) return failure(400, "unknown_field");
      if (creation && creation.key !== key) return failure(429, "quota_exceeded");
      if (creation && creation.body !== raw) return failure(409, "idempotency_conflict");
      if (!createOperation) {
        const body = JSON.parse(raw);
        creation = { key, body: raw };
        box = sandbox(machineId, body.metadata ?? {}, body.deleteAfterSeconds);
        createOperation = operation("create", "queued");
      }
      return Response.json(createOperation, { status: 202 });
    }
    if (route === "/v1/operations/" + createId) {
      if (!box) return failure(404, "not_found");
      box.state = "running";
      box.runtime.ready = true;
      return Response.json({ ...operation("create", "succeeded"), machine: box });
    }
    if (route === "/v1/operations/" + deleteId) {
      box = undefined;
      return Response.json(operation("delete", "succeeded"));
    }
    if (route === "/v1/machines") {
      const terms = url.searchParams.getAll("metadata");
      const matching = (candidates: (typeof other)[]) => candidates.filter(({ metadata }) =>
        terms.every((term) => {
          const split = term.indexOf(":");
          return metadata[term.slice(0, split)] === term.slice(split + 1);
        }));
      return url.searchParams.get("cursor") === "test-next-page"
        ? Response.json({ machines: matching(box ? [box] : []), nextCursor: null })
        : Response.json({ machines: matching([other]), nextCursor: "test-next-page" });
    }
    if (route === "/v1/machines/" + otherMachineId && method === "GET") return Response.json(other);
    const base = "/v1/machines/" + machineId;
    if (route === base && method === "DELETE") {
      if (!box) return failure(404, "not_found");
      if (headers.get("X-Confirm-Delete") !== machineId) return failure(409, "delete_confirmation_required");
      return Response.json(operation("delete", "running"), { status: 202 });
    }
    if (!box) return failure(404, "not_found");
    if (route === base && method === "PATCH") {
      const { deleteAfterSeconds } = JSON.parse(String(init.body));
      if (headers.get("X-Confirm-Delete") !== machineId) return failure(409, "delete_confirmation_required");
      if (!validDelay(deleteAfterSeconds)) return failure(400, "bad_request");
      box.deleteAt = new Date(Date.now() + deleteAfterSeconds * 1_000).toISOString();
      return Response.json(box);
    }
    if (route === base) return Response.json(box);
    if (route === base + "/exec") {
      const { argv } = JSON.parse(String(init.body));
      if (argv[0] === "/bin/sh" && argv[4] === "runfn") {
        const [, , , script, , stage, name, destination] = argv;
        const directory = home + "/" + stage;
        const staged = directory + "/" + name;
        if (script.includes("runfn ready")) {
          stages.add(directory);
          return sse(frame("stdout", { data: "runfn ready\n" }) + exit());
        }
        if (script.includes("mv -fT")) {
          const content = files.get(staged);
          if (!content) return sse(exit(1));
          files.set(home + "/" + destination, content);
          files.delete(staged);
          return sse(frame("stdout", { data: "runfn published\n" }) + exit());
        }
        files.delete(staged);
        stages.delete(directory);
        return sse(exit());
      }
      return sse(frame("stdout", { data: "runfn suite" }) + exit());
    }
    const path = url.searchParams.get("path") ?? "";
    if (route === base + "/files" && method === "PUT") {
      if (!stages.has(path.slice(0, path.lastIndexOf("/")))) return failure(404, "not_found");
      const body = await new Response(init.body).arrayBuffer();
      const created = !files.has(path);
      files.set(path, body);
      return Response.json({ path, size: body.byteLength, mode: "0644", created,
        sha256: createHash("sha256").update(new Uint8Array(body)).digest("hex") }, { status: created ? 201 : 200 });
    }
    const content = files.get(path);
    if (route === base + "/files/content" && content) {
      return new Response(content, { headers: { "X-Instabox-File-Path": encodeURIComponent(path),
        "X-Instabox-File-Mode": "0644", "Content-Length": String(content.byteLength),
        "Content-Type": "application/octet-stream" } });
    }
    return failure(404, "not_found");
  }

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call = { url, init, method: init.method ?? "GET", headers: new Headers(init.headers) };
    calls.push(call);
    return intercept ? intercept(call, () => respond(call)) : respond(call);
  });
  const connection = { apiKey, apiOrigin, fetch, ...options };
  const adapter = instabox(connection);
  const client = runfn({ providers: [adapter] });
  const create = () => client.machines.create({ provider: adapter.name, maxLifeMs: lifeMs });
  return { adapter, client, create, calls, fetch, stages, files, connection };
}
