import { existsSync } from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

export interface ApifnConfig {
  openapi?: {
    info?: {
      title?: string;
      version?: string;
      description?: string;
      termsOfService?: string;
      contact?: { name?: string; url?: string; email?: string };
      license?: { name: string; url?: string };
    };
    servers?: Array<{ url: string; description?: string }>;
  };
  router?: string;
  collection?: string;
  output?: string;
  defaultEnvironment?: string;
  watchfn?: { url?: string };
  diff?: { failOnBreaking?: boolean; ignoreExtensions?: boolean };
  snippets?: string[];
  /** Defaults for `apifn mcp`; its flags win. */
  mcp?: ApifnMcpConfig;
}

/** The `mcp` block: the same fields as the `apifn mcp` flags. */
export interface ApifnMcpConfig {
  /** OpenAPI document to serve instead of the router. */
  spec?: string;
  baseUrl?: string;
  include?: string[];
  exclude?: string[];
  allowMutations?: boolean;
  includeDeprecated?: boolean;
  prefix?: string;
  /** Upstream headers, each read from the named environment variable: `{ Authorization: "API_TOKEN" }`. */
  headers?: Record<string, string>;
  /** Per-call timeout in milliseconds. */
  timeout?: number;
  maxResponseBytes?: number;
  /** Serve Streamable HTTP on this port of 127.0.0.1 instead of stdio. */
  http?: number;
  /** Print the tools and skipped operations, then exit, as `--list` does. */
  list?: boolean;
}

const DEFAULT_CONFIG_FILE = "apifn.config.ts";

export function defineConfig(config: ApifnConfig): ApifnConfig {
  return config;
}

function ensureString(value: unknown, pathLabel: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${pathLabel} must be a string`);
  }
}

function ensureBoolean(value: unknown, pathLabel: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`${pathLabel} must be a boolean`);
  }
}

function ensureStringArray(value: unknown, pathLabel: string): void {
  if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== "string"))) {
    throw new Error(`${pathLabel} must be a string[]`);
  }
}

const MCP_FIELDS = new Set([
  "spec",
  "baseUrl",
  "include",
  "exclude",
  "allowMutations",
  "includeDeprecated",
  "prefix",
  "headers",
  "timeout",
  "maxResponseBytes",
  "http",
  "list",
]);

function ensureInteger(value: unknown, pathLabel: string, min: number, max: number): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)) {
    throw new Error(`${pathLabel} must be an integer from ${min} to ${max}`);
  }
}

function validateMcpConfig(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("mcp must be an object");
  }
  const mcp = value as Record<string, unknown>;
  for (const key of Object.keys(mcp)) {
    if (!MCP_FIELDS.has(key)) throw new Error(`Unknown config field: mcp.${key}`);
  }
  ensureString(mcp.spec, "mcp.spec");
  ensureString(mcp.baseUrl, "mcp.baseUrl");
  ensureString(mcp.prefix, "mcp.prefix");
  ensureStringArray(mcp.include, "mcp.include");
  ensureStringArray(mcp.exclude, "mcp.exclude");
  ensureBoolean(mcp.allowMutations, "mcp.allowMutations");
  ensureBoolean(mcp.includeDeprecated, "mcp.includeDeprecated");
  ensureBoolean(mcp.list, "mcp.list");
  // The largest delay a Node timer accepts.
  ensureInteger(mcp.timeout, "mcp.timeout", 1, 2_147_483_647);
  ensureInteger(mcp.maxResponseBytes, "mcp.maxResponseBytes", 1, Number.MAX_SAFE_INTEGER);
  ensureInteger(mcp.http, "mcp.http", 0, 65535);
  if (mcp.headers !== undefined) {
    // A plain object only: a Map or Headers has no own enumerable entries, so its credentials
    // would be dropped without a word.
    const prototype = mcp.headers && typeof mcp.headers === "object" ? Object.getPrototypeOf(mcp.headers) : undefined;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("mcp.headers must be an object of header name to environment variable name");
    }
    // Every own key, so a symbol key or a non-enumerable or accessor entry, which the command
    // would drop, is an error rather than a silently missing credential.
    for (const key of Reflect.ownKeys(mcp.headers as object)) {
      if (typeof key === "symbol") throw new Error("mcp.headers keys must be header names, not symbols");
      const descriptor = Object.getOwnPropertyDescriptor(mcp.headers, key)!;
      if (!descriptor.enumerable || !("value" in descriptor)) {
        throw new Error(`mcp.headers.${key} must be a plain enumerable data property`);
      }
      const variable: unknown = descriptor.value;
      if (typeof variable !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) {
        throw new Error(`mcp.headers.${key} must name an environment variable`);
      }
    }
  }
}

/**
 * A plain copy of a validated `mcp` block holding every field the command reads, inherited and
 * non-enumerable ones included, with `headers` copied into a plain record: the value the mcp
 * loader sends to the server over IPC, which keeps only own enumerable properties. The copy is
 * validated again, so what is sent is what was checked.
 */
export function snapshotMcpConfig(mcp: ApifnMcpConfig): ApifnMcpConfig {
  const source = mcp as Record<string, unknown>;
  const snapshot: Record<string, unknown> = {};
  for (const key of MCP_FIELDS) {
    const value = source[key];
    if (value === undefined) continue;
    if (key === "headers" && value && typeof value === "object") {
      // Validation allows only string keys holding enumerable data properties.
      snapshot.headers = Object.fromEntries(Object.entries(value));
    } else {
      snapshot[key] = Array.isArray(value) ? Array.prototype.slice.call(value) : value;
    }
  }
  validateMcpConfig(snapshot);
  return snapshot as ApifnMcpConfig;
}

function validateConfig(raw: unknown): ApifnConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Config must export an object");
  }

  const config = raw as Record<string, unknown>;
  const allowed = new Set([
    "openapi",
    "router",
    "collection",
    "output",
    "defaultEnvironment",
    "watchfn",
    "diff",
    "snippets",
    "mcp",
  ]);

  for (const key of Object.keys(config)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown config field: ${key}`);
    }
  }

  ensureString(config.router, "router");
  ensureString(config.collection, "collection");
  ensureString(config.output, "output");
  ensureString(config.defaultEnvironment, "defaultEnvironment");

  if (config.openapi !== undefined) {
    if (!config.openapi || typeof config.openapi !== "object" || Array.isArray(config.openapi)) {
      throw new Error("openapi must be an object");
    }

    const openapi = config.openapi as Record<string, unknown>;
    if (openapi.info !== undefined) {
      if (!openapi.info || typeof openapi.info !== "object" || Array.isArray(openapi.info)) {
        throw new Error("openapi.info must be an object");
      }
      const info = openapi.info as Record<string, unknown>;
      ensureString(info.title, "info.title");
      ensureString(info.version, "info.version");
      ensureString(info.description, "info.description");
      ensureString(info.termsOfService, "info.termsOfService");
    }

    if (openapi.servers !== undefined) {
      if (!Array.isArray(openapi.servers)) {
        throw new Error("openapi.servers must be an array");
      }
      for (const [index, server] of openapi.servers.entries()) {
        if (!server || typeof server !== "object" || Array.isArray(server)) {
          throw new Error(`openapi.servers[${index}] must be an object`);
        }
        const serverRecord = server as Record<string, unknown>;
        ensureString(serverRecord.url, `openapi.servers[${index}].url`);
        ensureString(serverRecord.description, `openapi.servers[${index}].description`);
      }
    }
  }

  if (config.watchfn !== undefined) {
    if (!config.watchfn || typeof config.watchfn !== "object" || Array.isArray(config.watchfn)) {
      throw new Error("watchfn must be an object");
    }
    ensureString((config.watchfn as Record<string, unknown>).url, "watchfn.url");
  }

  if (config.diff !== undefined) {
    if (!config.diff || typeof config.diff !== "object" || Array.isArray(config.diff)) {
      throw new Error("diff must be an object");
    }
    const diff = config.diff as Record<string, unknown>;
    ensureBoolean(diff.failOnBreaking, "diff.failOnBreaking");
    ensureBoolean(diff.ignoreExtensions, "diff.ignoreExtensions");
  }

  ensureStringArray(config.snippets, "snippets");
  if (config.mcp !== undefined) validateMcpConfig(config.mcp);

  return config as ApifnConfig;
}

export async function loadConfig(options?: {
  cwd?: string;
  configPath?: string;
}): Promise<{ config: ApifnConfig; path?: string }> {
  const cwd = options?.cwd ?? process.cwd();
  const configuredPath = options?.configPath;
  const candidates = configuredPath
    ? [configuredPath]
    : ["apifn.config.ts", "apifn.config.js", "apifn.config.mjs"];

  for (const candidate of candidates) {
    const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
    if (!existsSync(resolved)) {
      continue;
    }

    const jiti = createJiti(process.cwd(), { moduleCache: false });
    const loaded = (await jiti.import(resolved)) as { default?: unknown };
    const configValue = loaded?.default ?? loaded;
    return { config: validateConfig(configValue), path: resolved };
  }

  if (configuredPath) {
    throw new Error(`Config file not found: ${configuredPath}`);
  }

  return { config: {}, path: undefined };
}

export const DEFAULT_CONFIG_PATH = DEFAULT_CONFIG_FILE;
