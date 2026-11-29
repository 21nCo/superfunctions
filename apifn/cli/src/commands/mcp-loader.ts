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
import { loadConfig, type ApifnMcpConfig } from "../config.js";
import { buildSpecFromRouter } from "./generate.js";

export interface McpLoadRequest {
  cwd: string;
  configPath?: string;
  routerPath?: string;
  specPath?: string;
}

export type McpLoadResult =
  | { ok: true; doc: Record<string, unknown>; mcp: ApifnMcpConfig }
  | { ok: false; error: string };

async function load(request: McpLoadRequest): Promise<{ doc: Record<string, unknown>; mcp: ApifnMcpConfig }> {
  const { cwd } = request;
  const { config } = await loadConfig({ cwd, configPath: request.configPath });
  const mcp = config.mcp ?? {};
  const specPath = request.specPath ?? (request.routerPath === undefined ? mcp.spec : undefined);
  if (specPath !== undefined) {
    const parsed: unknown = parseYaml(await readFile(path.resolve(cwd, specPath), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${specPath} is not an OpenAPI document object`);
    }
    return { doc: parsed as Record<string, unknown>, mcp };
  }
  if (request.routerPath === undefined && config.router === undefined) {
    throw new Error("Pass [routerPath] or --spec <path>, or set router or mcp.spec in the config.");
  }
  const { doc } = await buildSpecFromRouter({ routerPath: request.routerPath, cwd, config });
  return { doc: doc as unknown as Record<string, unknown>, mcp };
}

function reply(result: McpLoadResult): void {
  try {
    process.send!(result, () => process.exit(0));
  } catch (error) {
    // A value the IPC channel cannot serialize (a BigInt in the document, say).
    const message = `The loaded document cannot be sent to the server: ${error instanceof Error ? error.message : String(error)}`;
    process.send!({ ok: false, error: message } satisfies McpLoadResult, () => process.exit(0));
  }
}

if (typeof process.send === "function") {
  process.once("message", (request: McpLoadRequest) => {
    load(request).then(
      ({ doc, mcp }) => reply({ ok: true, doc, mcp }),
      (error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
    );
  });
}
