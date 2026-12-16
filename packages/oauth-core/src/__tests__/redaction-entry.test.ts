import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build as esbuild, type Metafile } from "esbuild";
import { build as tsupBuild } from "tsup";
import { build as viteBuild, createLogger, type Rollup } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import tsupConfig from "../../tsup.config.js";

const PACKAGE_NAME = "@superfunctions/oauth-core";
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const NODE_ONLY_SOURCES = /(?:^|\/)(?:pkce|state|service)\.[cm]?[jt]s$/;
const FORBIDDEN_BUNDLE_TEXT = ['require("crypto")', 'from "crypto"', "node:", "__vite-browser-external"];
const FIXTURE_SOURCE = [
  `import { redactOAuthValue } from "${PACKAGE_NAME}/redaction";`,
  `export const redacted = redactOAuthValue("/share#token=test-link-token");`,
  "",
].join("\n");
const ROOT_FIXTURE_SOURCE = [
  `import { redactOAuthValue } from "${PACKAGE_NAME}";`,
  `export const redacted = redactOAuthValue("/share#token=test-link-token");`,
  "",
].join("\n");
// Browsers without Node built-ins or polyfills.
const BROWSER_TARGETS = ["es2022", "chrome107", "edge107", "firefox104", "safari16"];

let workspace: string;
let installedPackage: string;

/**
 * Builds the package with its real tsup entries into a temporary install
 * (`node_modules/@superfunctions/oauth-core`) so resolution goes through the
 * published `exports` map rather than workspace sources.
 */
beforeAll(async () => {
  workspace = mkdtempSync(join(tmpdir(), "oauth-core-redaction-entry-"));
  installedPackage = join(workspace, "node_modules", "@superfunctions", "oauth-core");
  mkdirSync(installedPackage, { recursive: true });
  cpSync(join(packageRoot, "package.json"), join(installedPackage, "package.json"));
  const config = tsupConfig as Record<string, unknown> & { entry: Record<string, string> };
  await tsupBuild({
    ...config,
    entry: Object.fromEntries(
      Object.entries(config.entry).map(([name, source]) => [name, join(packageRoot, source)]),
    ),
    tsconfig: join(packageRoot, "tsconfig.json"),
    outDir: join(installedPackage, "dist"),
    sourcemap: false,
    config: false,
    silent: true,
  });
  writeFileSync(join(workspace, "package.json"), '{ "type": "module", "private": true }\n');
  writeFileSync(join(workspace, "fixture.js"), FIXTURE_SOURCE);
  writeFileSync(join(workspace, "root-fixture.js"), ROOT_FIXTURE_SOURCE);
}, 120_000);

afterAll(() => {
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

function exportTargets(subpath: string): string[] {
  const manifest = JSON.parse(readFileSync(join(installedPackage, "package.json"), "utf8")) as {
    exports: Record<string, Record<string, Record<string, string>>>;
  };
  const conditions = manifest.exports[subpath];
  return ["import", "require"].flatMap((condition) =>
    ["types", "default"].map((field) => conditions[condition][field]),
  );
}

async function importGraph(entry: string): Promise<{ inputs: string[]; imports: string[] }> {
  const result = await esbuild({
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    absWorkingDir: workspace,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const metafile = result.metafile as Metafile;
  return {
    inputs: Object.keys(metafile.inputs),
    imports: Object.values(metafile.inputs).flatMap((input) => input.imports.map((item) => item.path)),
  };
}

async function bundleWithEsbuild(entry: string): Promise<{ text: string; warnings: string[] }> {
  const result = await esbuild({
    entryPoints: [entry],
    absWorkingDir: workspace,
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: BROWSER_TARGETS,
    logLevel: "silent",
  });
  return {
    text: result.outputFiles.map((file) => file.text).join("\n"),
    warnings: result.warnings.map((warning) => warning.text),
  };
}

async function bundleWithVite(entry: string): Promise<{ text: string; warnings: string[] }> {
  const warnings: string[] = [];
  const logger = createLogger("warn", { allowClearScreen: false });
  logger.warn = (message) => void warnings.push(message);
  logger.warnOnce = (message) => void warnings.push(message);
  logger.error = (message) => void warnings.push(message);
  const output = await viteBuild({
    root: workspace,
    configFile: false,
    envFile: false,
    customLogger: logger,
    logLevel: "warn",
    build: {
      target: BROWSER_TARGETS,
      write: false,
      minify: false,
      lib: { entry, formats: ["es"], fileName: "fixture" },
      rollupOptions: {
        onwarn(warning) {
          warnings.push(warning.message);
        },
      },
    },
  });
  const outputs = (Array.isArray(output) ? output : [output]) as Rollup.RollupOutput[];
  return {
    text: outputs
      .flatMap((result) => result.output)
      .map((chunk) => (chunk.type === "chunk" ? chunk.code : String(chunk.source)))
      .join("\n"),
    warnings,
  };
}

function expectBrowserSafe(bundle: { text: string; warnings: string[] }): void {
  expect(bundle.warnings).toEqual([]);
  for (const forbidden of FORBIDDEN_BUNDLE_TEXT) {
    expect(bundle.text).not.toContain(forbidden);
  }
  expect(bundle.text).toContain("redactOAuthValue");
}

describe(`${PACKAGE_NAME}/redaction entry`, () => {
  it("publishes import, require and types targets that the build produces", () => {
    for (const target of exportTargets("./redaction")) {
      expect(existsSync(join(installedPackage, target)), target).toBe(true);
    }
    for (const declaration of ["dist/redaction.d.ts", "dist/redaction.d.cts"]) {
      const text = readFileSync(join(installedPackage, declaration), "utf8");
      expect(text).toContain("redactOAuthValue");
      expect(text).toContain("OAuthRedactionOptions");
      expect(text).toContain("OAuthRedactedValue");
      expect(text).not.toMatch(/\bfrom\s+["']/);
    }
  });

  it("has no Node built-in and no PKCE, state or service module in its import graph", async () => {
    for (const entry of ["dist/redaction.js", "dist/redaction.cjs"]) {
      const graph = await importGraph(join(installedPackage, entry));
      expect(graph.imports.filter((path) => NODE_BUILTINS.has(path)), entry).toEqual([]);
      expect(graph.inputs.filter((path) => NODE_ONLY_SOURCES.test(path)), entry).toEqual([]);
      expect(graph.inputs.map((path) => relative(installedPackage, join(workspace, path))))
        .toEqual([join("dist", entry.slice("dist/".length))]);
    }
  });

  it("exports only the redaction API through import and require", async () => {
    const imported = await import(pathToFileURL(join(installedPackage, "dist/redaction.js")).href) as Record<string, unknown>;
    const required = createRequire(join(workspace, "fixture.js"))(`${PACKAGE_NAME}/redaction`) as Record<string, unknown>;
    for (const loaded of [imported, required]) {
      expect(Object.keys(loaded)).toEqual(["redactOAuthValue"]);
      expect((loaded.redactOAuthValue as (value: unknown) => unknown)("/share#token=test-link-token"))
        .toBe("/share#token=[REDACTED]");
    }
  });

  it("bundles for the browser with esbuild without Node built-ins", async () => {
    expectBrowserSafe(await bundleWithEsbuild("./fixture.js"));
  }, 60_000);

  it("bundles for the browser with Vite without Node built-ins", async () => {
    expectBrowserSafe(await bundleWithVite("./fixture.js"));
  }, 60_000);
});

describe(`${PACKAGE_NAME} root entry`, () => {
  it("still exports the createHash-based PKCE helpers and the redaction API", async () => {
    const root = await import(pathToFileURL(join(installedPackage, "dist/index.js")).href) as {
      generatePkcePair(): { codeVerifier: string; codeChallenge: string; codeChallengeMethod: string };
      redactOAuthValue(value: unknown): unknown;
    };
    const pair = root.generatePkcePair();
    expect(pair.codeChallengeMethod).toBe("S256");
    expect(pair.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(root.redactOAuthValue({ token: "test-link-token" })).toEqual({ token: "[REDACTED]" });
    const graph = await importGraph(join(installedPackage, "dist/index.js"));
    expect(graph.imports).toContain("crypto");
  });

  it("is what the browser checks reject, so they detect a Node built-in", async () => {
    await expect(bundleWithEsbuild("./root-fixture.js")).rejects.toThrow(/crypto/);
    const vite = await bundleWithVite("./root-fixture.js").then(
      (bundle) => `${bundle.text}\n${bundle.warnings.join("\n")}`,
      (error: unknown) => String(error),
    );
    expect(vite).toMatch(/__vite-browser-external|externalized for browser compatibility/);
  }, 60_000);
});
