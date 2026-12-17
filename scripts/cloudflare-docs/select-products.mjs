import process from "node:process";
import { spawnSync } from "node:child_process";
import {
  existingProductIds,
  hasHost,
  jsonArray,
  normalizeEnvironment,
  parseProducts,
  productIds,
} from "./config.mjs";

const eventName = process.env.EVENT_NAME ?? "";
const inputEnvironment = process.env.INPUT_ENVIRONMENT ?? "dev";
const inputProduct = process.env.INPUT_PRODUCT ?? "all";
const refType = process.env.REF_TYPE ?? "";
const refName = process.env.REF_NAME ?? "";

let environment;
let products;

if (eventName === "workflow_dispatch") {
  environment = normalizeEnvironment(inputEnvironment);
  if (!environment) fail(`Invalid docs environment: ${inputEnvironment}`);
  if (environment === "live") assertLiveTag(refType, refName);
  products = parseProducts(inputProduct, { existingOnly: inputProduct === "all", environment });
} else if (refType === "tag") {
  environment = "live";
  const product = productFromLiveTag(refName);
  if (!product) fail(`Tag '${refName}' does not match a Superfunctions docs deploy target.`);
  products = product === "all" ? existingProductIds("live") : [product];
} else {
  environment = "dev";
  products = productsFromChangedFiles();
}

console.log(`environment=${environment}`);
console.log(`products=${jsonArray(products)}`);

function productsFromChangedFiles() {
  const before = resolveBeforeRef();
  const after = process.env.AFTER ?? "HEAD";
  const changedFiles = git(["diff", "--name-only", before, after]).split("\n").filter(Boolean);

  const selected = new Set();
  const selectExisting = (productId) => {
    if (existingProductIds().includes(productId)) selected.add(productId);
  };

  for (const file of changedFiles) {
    if (/^(package\.json|package-lock\.json|turbo\.json|scripts\/cloudflare-docs\/|scripts\/docs-site\/|\.github\/workflows\/superfunctions-docs-cloudflare-)/.test(file)) {
      return existingProductIds();
    }
    if (/^packages\/docs-theme\//.test(file)) {
      for (const productId of existingProductIds()) selectExisting(productId);
      continue;
    }
    if (/^(apifn\/docsfn|docsfn)\//.test(file)) return existingProductIds();
    // The fumadocs sites (datafn, searchfn, billfn, hostfn) run the SEO generator in their prebuild
    // and share the Next.js export config.
    if (file === "scripts/fumadocs-static-seo.mjs" || file === "scripts/fumadocs-next-config.mjs") {
      for (const productId of ["datafn", "searchfn", "billfn", "hostfn"]) selectExisting(productId);
      continue;
    }
    if (/^datafn\/docs\//.test(file)) selectExisting("datafn");
    if (/^billfn\/docs\//.test(file)) selectExisting("billfn");
    if (/^hostfn\/docs\//.test(file)) selectExisting("hostfn");
    if (/^extfn\/docs\//.test(file)) selectExisting("extfn");
    if (/^reviewfn\/docs\//.test(file)) selectExisting("reviewfn");
    if (/^memoryfn\/docs\//.test(file)) selectExisting("memoryfn");
    if (/^mailfn\/docs\//.test(file)) selectExisting("mailfn");
    if (/^mdfn\/docs\//.test(file)) selectExisting("mdfn");
    if (/^mcpfn\/docs\//.test(file)) selectExisting("mcpfn");
    if (/^clifn\/docs\//.test(file)) selectExisting("clifn");
    if (/^plugfn\/docs\//.test(file)) selectExisting("plugfn");
    if (/^botfn\/docs\//.test(file)) selectExisting("botfn");
    if (/^langfn\/docs\//.test(file)) selectExisting("langfn");
    if (/^secfn\/docs\//.test(file)) selectExisting("secfn");
    if (/^devfn\/docs\//.test(file)) selectExisting("devfn");
    if (/^sendfn\/docs\//.test(file)) selectExisting("sendfn");
    if (/^filefn\/docs\//.test(file)) selectExisting("filefn");
    if (/^searchfn\/docs\//.test(file)) selectExisting("searchfn");
    if (/^authfn\/docs\//.test(file)) selectExisting("authfn");
    if (/^catchfn\/docs\//.test(file)) selectExisting("catchfn");
    if (/^iconfn\/docs\//.test(file)) selectExisting("iconfn");
    if (/^logfn\/docs\//.test(file)) selectExisting("logfn");
    if (/^uifn\/docs\//.test(file)) selectExisting("uifn");
    if (/^watchfn\/docs\//.test(file)) selectExisting("watchfn");
    if (/^apifn\/docs\//.test(file)) selectExisting("apifn");
  }

  return [...selected];
}

function resolveBeforeRef() {
  const before = process.env.BEFORE ?? "";
  if (before && before !== "0000000000000000000000000000000000000000") {
    return before;
  }
  const after = process.env.AFTER ?? "HEAD";
  return git(["rev-parse", `${after}^`]);
}

function productFromLiveTag(tag) {
  if (/^superfunctions-docs-live-/.test(tag)) return "all";

  // Only products with a live host have live tags.
  for (const productId of productIds().filter((id) => hasHost(id, "live"))) {
    const accepted = [
      `superfunctions-docs-${productId}-live-`,
      `superfunctions-${productId}-docs-live-`,
    ];
    if (accepted.some((prefix) => tag.startsWith(prefix))) return productId;
  }

  return null;
}

function assertLiveTag(type, name) {
  if (type !== "tag" || !productFromLiveTag(name)) {
    fail("Live docs deploys must run from a Superfunctions docs live tag.");
  }
}

function git(args) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    fail(result.stderr.trim() || `git ${args.join(" ")} failed`);
  }
  return result.stdout.trim();
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
