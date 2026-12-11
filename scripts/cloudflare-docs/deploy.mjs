import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { OG_IMAGE_PATH } from "../fumadocs-next-config.mjs";
import {
  devAccountId,
  docsProducts,
  hasDocsPackage,
  indexNowKey,
  normalizeEnvironment,
  parseProducts,
  repoRoot,
  workerName,
} from "./config.mjs";

const environment = normalizeEnvironment(process.argv[2] ?? "dev");
if (!environment) {
  console.error("Usage: node scripts/cloudflare-docs/deploy.mjs <dev|live> [--products=datafn,searchfn,authfn|all] [--dry-run] [--skip-build]");
  process.exit(1);
}

// Dev docs are pinned to the 21n-dev account (written into the generated
// wrangler config). Refuse to run if the CI-provided account differs, so the
// token and the pinned target can never point at different accounts.
if (environment === "dev") {
  const envAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (envAccountId && envAccountId !== devAccountId) {
    console.error(
      `CLOUDFLARE_ACCOUNT_ID does not match the pinned 21n-dev account (${devAccountId}); refusing to deploy dev docs.`,
    );
    process.exit(1);
  }
}

const products = parseProducts(getArgValue("products") ?? "all", { existingOnly: false, environment });
const dryRun = hasFlag("dry-run");
const skipBuild = hasFlag("skip-build");

for (const productId of products) {
  if (!hasDocsPackage(productId)) {
    throw new Error(`Cannot deploy ${productId} docs because ${docsProducts[productId].docsDir}/package.json does not exist.`);
  }

  const product = docsProducts[productId];
  const docsDir = path.join(repoRoot, product.docsDir);
  const name = workerName(productId, environment);

  if (!skipBuild) {
    // A failed build must not leave an earlier build's marker behind.
    fs.rmSync(environmentMarker(product, docsDir), { force: true });
    buildDocs(product, docsDir, environment);
  } else {
    // The build bakes in the indexing policy, so never upload one built for another environment.
    const marker = environmentMarker(product, docsDir);
    const built = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "";
    if (built !== environment) {
      throw new Error(`${productId} docs were built for ${built || "an unknown environment"}, not ${environment}; rebuild without --skip-build.`);
    }
  }
  if (product.kind === "sveltekit-cloudflare" && !dryRun) {
    // Exercise the generated SvelteKit server before uploading it, including its
    // indexing policy, also when uploading an earlier build (--skip-build).
    run(process.execPath, [path.join(repoRoot, "scripts/docs-site/check-built-site.mjs")], {
      cwd: docsDir,
      env: { DOCS_SITE_ENVIRONMENT: environment },
    });
  }
  if (!skipBuild) fs.writeFileSync(environmentMarker(product, docsDir), `${environment}\n`);

  if (product.kind === "next-static") {
    deployNextStatic(productId, docsDir, name);
  } else if (product.kind === "sveltekit-cloudflare") {
    deploySvelteKitCloudflare(productId, docsDir, name);
  } else {
    throw new Error(`Unsupported docs deployment kind: ${product.kind}`);
  }
}

function environmentMarker(product, docsDir) {
  return path.join(docsDir, product.kind === "next-static" ? ".next" : ".svelte-kit", "docs-site-environment");
}

// Only live docs may be indexed. Static assets skip the Worker (and its
// X-Robots-Tag), so non-live uploads add a noindex rule to the Cloudflare
// _headers file, keeping whatever the build wrote there (SvelteKit's asset caching).
function writeIndexingHeaders(assetsDir) {
  if (environment === "live") return;
  const noindexRule = "/*\n  X-Robots-Tag: noindex, nofollow\n";
  const file = path.join(assetsDir, "_headers");
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (existing.includes(noindexRule)) return;
  fs.writeFileSync(file, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${noindexRule}`);
}

// Live docs serve their IndexNow key at /docs/<key>.txt, so pings for /docs/* URLs verify.
function writeIndexNowKey(assetsDir, product) {
  if (environment !== "live") return;
  const key = indexNowKey(product.hosts.live);
  fs.mkdirSync(path.join(assetsDir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, "docs", `${key}.txt`), `${key}\n`);
}

function buildDocs(product, docsDir, environment) {
  const assetsOrigin = product.kind === "sveltekit-cloudflare"
    ? `https://${product.hosts[environment]}`
    : `https://${product.hosts[environment]}/docs`;

  run("npx", ["turbo", "run", "build", `--filter=${product.packageName}...`, "--env-mode=loose"], {
    cwd: repoRoot,
    env: {
      CLOUDFLARE_DOCS_DEPLOY: "1",
      CLOUDFLARE_DOCS_ASSETS_ORIGIN: assetsOrigin,
      CLOUDFLARE_DOCS_PUBLIC_ORIGIN: `https://${product.hosts[environment]}`,
      // Only live builds may be indexed; every other build is noindex.
      VITE_SITE_ENVIRONMENT: environment,
      NEXT_PUBLIC_SITE_URL: `https://${product.hosts[environment]}`,
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  });
}

function deployNextStatic(productId, docsDir, name) {
  const outDir = path.join(docsDir, "out");
  const docsIndex = path.join(outDir, "docs", "index.html");
  assertFile(docsIndex, `${productId} docs static export did not produce ${path.relative(repoRoot, docsIndex)}`);

  const stageDir = path.join(docsDir, ".cloudflare-docs-assets");
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  copyDir(outDir, stageDir);

  for (const name of ["llms.txt", "llms-full.txt"]) {
    // Sites whose SEO step generates the llms files (scripts/fumadocs-static-seo.mjs --llms)
    // already export them under /docs; the others publish them at the export root.
    if (fs.existsSync(path.join(outDir, "docs", name))) continue;
    const source = path.join(outDir, name);
    assertFile(source, `Missing generated docs artifact: ${source}`);
    fs.mkdirSync(path.join(stageDir, "docs"), { recursive: true });
    fs.copyFileSync(source, path.join(stageDir, "docs", name));
  }

  const nextAssets = path.join(outDir, "_next");
  if (fs.existsSync(nextAssets)) {
    copyDir(nextAssets, path.join(stageDir, "docs", "_next"));
  }

  // The routes only send /docs* to this Worker, so the site metadata points at a copy
  // of the exported Open Graph image under /docs (OG_IMAGE_PATH).
  // Every next-static site has app/opengraph-image.tsx, so a missing export is a build fault.
  const ogImage = path.join(outDir, "opengraph-image");
  assertFile(ogImage, `Missing exported Open Graph image: ${ogImage}`);
  fs.copyFileSync(ogImage, path.join(stageDir, ...OG_IMAGE_PATH.split("/").filter(Boolean)));

  const apiAssets = path.join(outDir, "api");
  if (fs.existsSync(apiAssets)) {
    copyDir(apiAssets, path.join(stageDir, "docs", "api"));
  }

  writeIndexingHeaders(stageDir);
  writeIndexNowKey(stageDir, docsProducts[productId]);

  const wranglerConfig = writeWranglerConfig(docsDir, {
    name,
    assetsDirectory: ".cloudflare-docs-assets",
  });
  runWranglerDeploy(docsDir, wranglerConfig, name);
}

function deploySvelteKitCloudflare(productId, docsDir, name) {
  const cloudflareOutputDir = path.join(docsDir, ".svelte-kit", "cloudflare");
  const workerEntry = path.join(cloudflareOutputDir, "_worker.js");
  assertFile(workerEntry, `SvelteKit Cloudflare build did not produce ${path.relative(repoRoot, workerEntry)}`);
  fs.writeFileSync(path.join(cloudflareOutputDir, ".assetsignore"), "_worker.js\n");
  writeIndexingHeaders(cloudflareOutputDir);
  writeIndexNowKey(cloudflareOutputDir, docsProducts[productId]);

  const wranglerConfig = writeWranglerConfig(docsDir, {
    name,
    main: ".svelte-kit/cloudflare/_worker.js",
    assetsDirectory: ".svelte-kit/cloudflare",
    compatibilityFlags: ["nodejs_compat"],
  });
  runWranglerDeploy(docsDir, wranglerConfig, name);
}

function writeWranglerConfig(docsDir, options) {
  const configPath = path.join(docsDir, ".cloudflare-docs-wrangler.jsonc");
  const config = {
    name: options.name,
    compatibility_date: "2026-05-18",
    workers_dev: true,
    observability: {
      enabled: true,
    },
    assets: {
      directory: options.assetsDirectory,
    },
  };
  if (environment === "dev") config.account_id = devAccountId;
  if (options.main) config.main = options.main;
  if (options.compatibilityFlags) config.compatibility_flags = options.compatibilityFlags;

  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return configPath;
}

function runWranglerDeploy(cwd, configPath, name) {
  run(resolveWranglerBin(), [
    "deploy",
    "--config",
    configPath,
    ...(dryRun ? ["--dry-run"] : []),
  ], { cwd });
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

function assertFile(filePath, message) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(message);
  }
}

function resolveWranglerBin() {
  const extension = process.platform === "win32" ? ".cmd" : "";
  const localBin = path.join(repoRoot, "node_modules", ".bin", `wrangler${extension}`);
  if (fs.existsSync(localBin)) return localBin;
  return "wrangler";
}

function run(command, args, options = {}) {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      ...(options.env ?? {}),
    },
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function getArgValue(name) {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}
