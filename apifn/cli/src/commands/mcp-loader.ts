/**
 * The child process in which `apifn mcp` loads user code: `apifn.config.ts`, the router module and
 * the spec built from it. The parent never imports user modules, so nothing they write (console,
 * process.stdout, a logger writing to file descriptor 1) reaches the parent's stdout, which in
 * stdio mode carries only protocol messages; the parent forwards this process's stdout and stderr
 * to its own stderr. The parent sends one {@link McpLoadRequest} over IPC; this process answers
 * with one {@link McpLoadResult} of plain data and exits, so timers or handles the user modules
 * leave open never outlive loading.
 *
 * Run only as that child (tsup builds it as its own entry); importing it elsewhere does nothing
 * unless the process has an IPC channel.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { loadConfig, snapshotMcpConfig, type ApifnMcpConfig } from "../config.js";
import { types } from "node:util";
import { buildSpecFromRouter } from "./generate.js";
import type { Router } from "@superfunctions/http";
import { assertPlainData, assertSecurityRequirements } from "./mcp-plain-data.js";

export interface McpLoadRequest {
  cwd: string;
  configPath?: string;
  routerPath?: string;
  specPath?: string;
}

/**
 * The loader's one reply. `type` tells it apart from any message a user module sends with
 * `process.send` while it loads.
 */
export type McpLoadResult = { type: "apifn-mcp-load-result" } & (
  | { ok: true; doc: Record<string, unknown>; mcp: ApifnMcpConfig }
  | { ok: false; error: string }
);

const RESULT_TYPE = "apifn-mcp-load-result" satisfies McpLoadResult["type"];

/**
 * Sent once the config has loaded, before the router or spec: whether its mcp block leaves stdio
 * as the mode (no `list`, no `http`), so the server stops loading for a gone stdio client only then.
 */
export interface McpLoadMode {
  type: "apifn-mcp-load-mode";
  stdio: boolean;
}
/**
 * When the loader stops waiting for its flush callbacks and checks whether anything is still
 * queued for its output pipes, and how often it checks again.
 */
const FLUSH_CHECK_MS = 5_000;
const FLUSH_RECHECK_MS = 100;
/** How long queued output may make no progress at all before the loader exits anyway. */
const FLUSH_STALL_MS = 30_000;
/** The output streams' own write methods, taken before any user module can replace them. */
const ownWrites = [process.stdout, process.stderr].map(
  (stream) => [stream, stream.write as (chunk: string, callback: () => void) => boolean] as const
);

async function load(request: McpLoadRequest): Promise<{ doc: Record<string, unknown>; mcp: ApifnMcpConfig }> {
  const { cwd } = request;
  const { config } = await loadConfig({ cwd, configPath: request.configPath });
  // Every validated field, inherited or non-enumerable ones included: IPC keeps only own
  // enumerable properties, which would drop them without a word.
  const mcp = snapshotMcpConfig(config.mcp ?? {});
  process.send?.({ type: "apifn-mcp-load-mode", stdio: mcp.list !== true && mcp.http === undefined } satisfies McpLoadMode, () => {});
  const specPath = request.specPath ?? (request.routerPath === undefined ? mcp.spec : undefined);
  if (specPath !== undefined) {
    const parsed: unknown = parseYaml(await readFile(path.resolve(cwd, specPath), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${specPath} is not an OpenAPI document object`);
    }
    if (mcp.securitySchemes !== undefined) {
      throw new Error(`mcp.securitySchemes applies only to router documents; declare components.securitySchemes in ${specPath}.`);
    }
    return { doc: plainDocument(parsed, specPath), mcp };
  }
  if (request.routerPath === undefined && config.router === undefined) {
    throw new Error("Pass [routerPath] or --spec <path>, or set router or mcp.spec in the config.");
  }
  // The generator drops or rewrites security it cannot copy; refuse it here so no operation is
  // served as needing no credential when its route declared one. The router generator never
  // applies config openapi.security, so any value there would be silently lost.
  const configSecurity = config.openapi && (config.openapi as { security?: unknown }).security;
  if (configSecurity !== undefined) {
    throw new Error(
      "Config field openapi.security is not applied to router documents; declare security on each route's meta instead."
    );
  }
  const unsecured: Array<[object, string]> = [];
  const { doc } = await buildSpecFromRouter({
    routerPath: request.routerPath,
    cwd,
    config,
    prepareRouter: (router) => snapshotRouter(router, unsecured),
    securitySchemes: mcp.securitySchemes,
  });
  // The document used the snapshot; a meta that gained security meanwhile disagrees with it.
  for (const [meta, route] of unsecured) {
    if ("security" in meta) throw new Error(`Route ${route}: its meta gained security while the document was built; declare it up front`);
  }
  return { doc: plainDocument(doc, "The router's OpenAPI document"), mcp };
}

/**
 * The routes as read once, each declared `security` checked and copied: the document is built from
 * this snapshot, so a router that answers differently on a later read (its getRoutes or a security
 * getter) cannot change what was checked. Fails unless every `security` is absent or well-formed.
 */
function snapshotRouter(router: Router<unknown>, unsecured: Array<[object, string]>): Router<unknown> {
  const routes = Array.from(router.getRoutes(), (route) => {
    const { method, path: routePath, meta } = route;
    return { method, path: routePath, meta: snapshotMeta(meta, `${String(method).toUpperCase()} ${routePath}`, unsecured) };
  });
  return { getRoutes: () => routes } as unknown as Router<unknown>;
}

/** The fields the introspector reads from a route's meta (KNOWN_DESCRIPTOR_KEYS in @apifn/core's introspect.ts). */
const DESCRIPTOR_KEYS = [
  "body",
  "query",
  "params",
  "responses",
  "summary",
  "operationId",
  "tags",
  "description",
  "deprecated",
  "headers",
  "security",
] as const;

function snapshotMeta(meta: unknown, route: string, unsecured: Array<[object, string]>): unknown {
  if (meta === null || (typeof meta !== "object" && typeof meta !== "function")) return meta;
  // A Proxy could answer the checks below differently from the generator's later reads.
  if (types.isProxy(meta)) throw new Error(`Route ${route}: meta is a Proxy; use a plain object`);
  const declared = "security" in meta;
  if (!declared) unsecured.push([meta, route]);
  const fields = meta as Record<string, unknown>;
  // The introspector reads a descriptor only from a non-array object; any other container
  // would have its security ignored.
  if (typeof meta === "function" || Array.isArray(meta)) {
    if (!declared) return meta;
    const operationId = typeof fields.operationId === "string" ? ` (${fields.operationId})` : "";
    throw new Error(
      `Route ${route}${operationId}: meta is ${typeof meta === "function" ? "a function" : "an array"}, so its security is not read; use a plain object`
    );
  }
  // Each field the introspector reads, read once from meta itself (so its getters see their own
  // receiver): the document is built from these values, never from meta again.
  const copy: Record<string, unknown> = {};
  for (const key of DESCRIPTOR_KEYS) if (key in meta) copy[key] = fields[key];
  if (!declared) return copy;
  try {
    assertSecurityRequirements(copy.security, "security");
  } catch (error) {
    const operationId = typeof copy.operationId === "string" ? ` (${copy.operationId})` : "";
    throw new Error(`Route ${route}${operationId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  copy.security = structuredClone(copy.security);
  return copy;
}

/**
 * The document as the server will receive it: plain data only (see mcp-plain-data.ts), which the
 * IPC channel's structured clone reproduces exactly, `undefined` values included.
 */
function plainDocument(doc: unknown, source: string): Record<string, unknown> {
  try {
    assertPlainData(doc);
  } catch (error) {
    throw new Error(`${source} is not plain data: ${error instanceof Error ? error.message : String(error)}`);
  }
  return doc as Record<string, unknown>;
}

/**
 * Exits once everything written to stdout and stderr so far has been handed to the pipes the
 * server reads: on platforms where pipe writes are asynchronous, `process.exit` would drop it.
 * Data already in a pipe survives the exit; the server reads it to end of file.
 */
function flushThenExit(): void {
  let pending = ownWrites.length;
  const done = () => {
    pending -= 1;
    if (pending === 0) process.exit(0);
  };
  // The streams' own writes: a user module may have replaced the instances' write methods.
  for (const [stream, write] of ownWrites) write.call(stream, "", done);
  // A callback that never comes (a user module corked or broke a stream) cannot hold the loader,
  // but it exits only once nothing is left queued for a pipe, or the queue has made no progress
  // for a long time: a server that is slow to read (busy, or loaded) still gets everything.
  let queued = Number.NaN;
  let progressAt = Date.now();
  const exitWhenNothingQueued = () => {
    const now = ownWrites.reduce((sum, [stream]) => sum + stream.writableLength, 0);
    if (now !== queued) {
      queued = now;
      progressAt = Date.now();
    }
    if (now === 0 || Date.now() - progressAt >= FLUSH_STALL_MS) process.exit(0);
    else setTimeout(exitWhenNothingQueued, FLUSH_RECHECK_MS);
  };
  setTimeout(exitWhenNothingQueued, FLUSH_CHECK_MS);
}

function reply(result: McpLoadResult): void {
  try {
    process.send!(result, flushThenExit);
  } catch (error) {
    // A value the IPC channel cannot serialize (the mcp block or document were checked, so rare).
    const message = `The loaded document cannot be sent to the server: ${error instanceof Error ? error.message : String(error)}`;
    process.send!({ type: RESULT_TYPE, ok: false, error: message } satisfies McpLoadResult, flushThenExit);
  }
}

if (typeof process.send === "function") {
  // The server is gone (killed, say) or stopped waiting: exit, even while a user module holds a
  // timer or socket open, rather than outlive it.
  process.once("disconnect", () => process.exit(1));
  process.once("message", (request: McpLoadRequest) => {
    load(request).then(
      ({ doc, mcp }) => reply({ type: RESULT_TYPE, ok: true, doc, mcp }),
      (error: unknown) => reply({ type: RESULT_TYPE, ok: false, error: error instanceof Error ? error.message : String(error) })
    );
  });
}
