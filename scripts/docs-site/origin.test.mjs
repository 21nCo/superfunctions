import { it, expect } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { devAccountId, docsProducts, existingProductIds, hasHost, indexNowKey, parseProducts, routesFor } from "../cloudflare-docs/config.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const consumerPackage = process.env.DOCS_SITE_DIR
  ? join(process.env.DOCS_SITE_DIR, "package.json")
  : process.env.npm_package_json ?? join(process.cwd(), "package.json");
const require = createRequire(consumerPackage);
const pins = JSON.parse(readFileSync(consumerPackage, "utf8")).dependencies;
function put(base, file, text, mode) {
  const target = join(base, file); mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, mode ? { mode } : undefined);
}
function execute(base, args, env = {}) {
  return execFileSync(process.execPath, args, { cwd: base, encoding: "utf8", env: { ...process.env, ...env } });
}

it.each(["extfn", "authfn", "filefn"])("%s generator owns public URLs independently of asset hosts", (product) => {
  const base = mkdtempSync(join(tmpdir(), "docs-origin-"));
  try {
    for (const file of ["package.json", "docsfn.config.ts", "scripts/generate-llms.mjs"]) {
      put(base, `${product}/docs/${file}`, readFileSync(join(root, product, "docs", file)));
    }
    for (const file of ["llms.mjs", "front-matter.mjs"]) {
      put(base, `scripts/docs-site/${file}`, readFileSync(join(root, "scripts/docs-site", file)));
    }
    cpSync(join(root, product, "docs/content"), join(base, product, "docs/content"), { recursive: true });
    mkdirSync(join(base, product, "docs/static"));
    mkdirSync(join(base, product, "docs/node_modules/@docsfn"), { recursive: true });
    const fixturePins = JSON.parse(readFileSync(join(base, product, "docs/package.json"), "utf8")).dependencies;
    for (const dependency of ["core", "provider-fs"]) {
      expect(fixturePins[`@docsfn/${dependency}`]).toBe(pins[`@docsfn/${dependency}`]);
      const directory = dirname(dirname(require.resolve(`@docsfn/${dependency}`)));
      expect(JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).name).toBe(`@docsfn/${dependency}`);
      symlinkSync(directory, join(base, product, "docs/node_modules/@docsfn", dependency), process.platform === "win32" ? "junction" : "dir");
    }
    for (const [deploy, publicOrigin, expected] of [["0", "", `https://${product}.com`], ["1", `https://dev.${product}.com`, `https://dev.${product}.com`], ["1", "https://public.example.test", "https://public.example.test"], ["1", "", `https://${product}.com`]]) {
      execute(base, [`${product}/docs/scripts/generate-llms.mjs`], {
        CLOUDFLARE_DOCS_DEPLOY: deploy, CLOUDFLARE_DOCS_PUBLIC_ORIGIN: publicOrigin,
        CLOUDFLARE_DOCS_ASSETS_ORIGIN: "https://assets.example.test",
      });
      const outputs = ["llms.txt", "llms-full.txt"].map(file => readFileSync(join(base, product, "docs/static", file), "utf8"));
      expect(outputs[0]).toContain(expected + "/docs/");
      for (const output of outputs) {
        expect(output).not.toContain("https://assets.example.test");
        expect(output).not.toMatch(/https:\/\/(?:authfn|filefn)\.superfunctions\.dev/);
      }
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
}, 30_000); // runs the generator in four Node processes, each loading @docsfn/core and the whole content tree

it.skipIf(process.platform === "win32")("actual deploy CLI forwards public targets and Node compatibility for all consumers", () => {
  const base = mkdtempSync(join(tmpdir(), "docs-deploy-origin-"));
  try {
    for (const file of ["scripts/cloudflare-docs/config.mjs", "scripts/cloudflare-docs/deploy.mjs", "scripts/fumadocs-next-config.mjs"]) put(base, file, readFileSync(join(root, file)));
    for (const product of ["extfn", "authfn", "filefn"]) {
      put(base, `${product}/docs/package.json`, readFileSync(join(root, product, "docs/package.json")));
      put(base, `${product}/docs/.svelte-kit/cloudflare/_worker.js`, "// controlled built fixture\n");
    }
    put(base, "bin/npx", '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.BUILD_CAPTURE, JSON.stringify({public:process.env.CLOUDFLARE_DOCS_PUBLIC_ORIGIN,assets:process.env.CLOUDFLARE_DOCS_ASSETS_ORIGIN}));\n', 0o755);
    put(base, "node_modules/.bin/wrangler", '#!/usr/bin/env node\nif (!process.argv.includes("--dry-run")) process.exit(99);\n', 0o755);
    for (const product of ["extfn", "authfn", "filefn"]) for (const environment of ["dev", "live"]) {
      const capture = join(base, "capture.json");
      execute(base, ["scripts/cloudflare-docs/deploy.mjs", environment, `--products=${product}`, "--dry-run"], { PATH: `${join(base, "bin")}:${process.env.PATH}`, BUILD_CAPTURE: capture, CLOUDFLARE_ACCOUNT_ID: environment === "dev" ? devAccountId : "" });
      const host = `https://${docsProducts[product].hosts[environment]}`;
      expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({ public: host, assets: host });
      const config = JSON.parse(readFileSync(join(base, product, "docs/.cloudflare-docs-wrangler.jsonc"), "utf8"));
      expect(config.compatibility_flags).toContain("nodejs_compat");
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it("selects and routes BillFn and HostFn docs at their apex in dev and live", () => {
  for (const product of ["billfn", "hostfn"]) {
    expect(hasHost(product, "dev")).toBe(true);
    expect(hasHost(product, "live")).toBe(true);
    expect(parseProducts("all", { environment: "dev" })).toContain(product);
    expect(parseProducts("all", { environment: "live" })).toContain(product);
    expect(existingProductIds("live")).toContain(product);
    expect(routesFor("live", [product])).toEqual([
      { product, zoneName: `${product}.com`, pattern: `${product}.com/docs*`, script: `superfunctions-${product}-docs-live` },
    ]);
    expect(routesFor("dev", [product])).toEqual([
      { product, zoneName: "21n.site", pattern: `${product}.21n.site/docs*`, script: `superfunctions-${product}-docs-dev` },
    ]);
  }
  expect(parseProducts("all", { environment: "live" })).toContain("datafn");
  expect(parseProducts("billfn,datafn", { environment: "dev" })).toEqual(["billfn", "datafn"]);
});

it("derives a stable, per-host IndexNow key", () => {
  const key = indexNowKey("authfn.com");
  expect(key).toMatch(/^[0-9a-f]{32}$/);
  expect(indexNowKey("authfn.com")).toBe(key);
  expect(indexNowKey("filefn.com")).not.toBe(key);
});
