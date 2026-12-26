import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify as toYaml } from "yaml";
import { fromRouter } from "@apifn/core";
import type { OpenAPIDocument, SecuritySchemeObject } from "@apifn/core";
import type { Router } from "@superfunctions/http";
import type { ApifnConfig } from "../config.js";
import { loadRouterModule } from "../utils/router-loader.js";
import type { Output } from "../utils/output.js";

/** Resolves the spec path `apifn generate` writes and `apifn check` reads. */
export function resolveSpecPath(options: {
  specPath?: string;
  cwd: string;
  config: ApifnConfig;
}): string {
  return options.specPath
    ? path.resolve(options.cwd, options.specPath)
    : path.resolve(options.cwd, options.config.output ?? ".apifn", "openapi.yml");
}

/** Serializes a generated document exactly as `apifn generate` writes it. */
export function serializeSpec(doc: OpenAPIDocument): string {
  return toYaml(doc);
}

/**
 * Loads the router and builds its OpenAPI document in memory. `apifn generate` and
 * `apifn check` both use this, so they produce the same document.
 */
export async function buildSpecFromRouter(options: {
  routerPath?: string;
  cwd: string;
  config: ApifnConfig;
  /** Called with the router module's file right before it is imported. */
  beforeImport?: (file: string) => void;
  /**
   * Called with the loaded router before its document is built; the document is built from the
   * router it returns (a checked snapshot, say). Throwing fails the build.
   */
  prepareRouter?: (router: Router<unknown>) => Router<unknown>;
  /** Added as the document's components.securitySchemes (`apifn mcp` only; generate and check pass none). */
  securitySchemes?: Record<string, SecuritySchemeObject>;
}): Promise<{ doc: OpenAPIDocument; routeCount: number; routerFile: string }> {
  const routerPath = options.routerPath ?? options.config.router;

  if (!routerPath) {
    throw new Error("Router path is required. Pass [router-path] or set config.router.");
  }

  const { router: loadedRouter, file: routerFile } = await loadRouterModule(routerPath, options.cwd, options.beforeImport);
  const router = options.prepareRouter ? options.prepareRouter(loadedRouter) : loadedRouter;
  const configuredInfo = options.config.openapi?.info;
  const doc = fromRouter(router, {
    info: {
      title: "API",
      version: "1.0.0",
      ...configuredInfo,
    },
    servers: options.config.openapi?.servers,
    ...(options.securitySchemes ? { securitySchemes: options.securitySchemes } : {}),
  });

  const routeCount = Object.values(doc.paths).reduce((count, item) => count + Object.keys(item).length, 0);
  return { doc, routeCount, routerFile };
}

export async function runGenerateCommand(options: {
  routerPath?: string;
  outputPath?: string;
  cwd?: string;
  config: ApifnConfig;
  output: Output;
}): Promise<{ routeCount: number; outputPath: string }> {
  const cwd = options.cwd ?? process.cwd();
  const { doc, routeCount } = await buildSpecFromRouter({
    routerPath: options.routerPath,
    cwd,
    config: options.config,
  });

  const outputPath = resolveSpecPath({ specPath: options.outputPath, cwd, config: options.config });

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, serializeSpec(doc), "utf8");

  options.output.success(`Generated OpenAPI for ${routeCount} routes -> ${outputPath}`);

  return {
    routeCount,
    outputPath,
  };
}
