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
let commit;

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
  commit = git(["rev-parse", "HEAD"]);
  products = await productsSinceLastDeployment(commit);
}

console.log(`environment=${environment}`);
console.log(`products=${jsonArray(products)}`);
if (commit) console.log(`commit=${commit}`);

// A waiting run can have been replaced by this one, so the changes to deploy start at the last push to dev whose run
// succeeded, not at the previous push. When that push cannot be found, every dev product is deployed.
async function productsSinceLastDeployment(after) {
  let deployed;
  try {
    deployed = await lastDeployedCommit(after);
  } catch (error) {
    console.error(`Cannot read the earlier deployments: ${error.message}`);
  }
  console.error(deployed ? `Changes since ${deployed}, the last deployed push.` : "No earlier deployed push found: every product.");
  return deployed ? productsFromChangedFiles(deployed, after) : existingProductIds("dev");
}

async function lastDeployedCommit(after) {
  const { GITHUB_API_URL = "https://api.github.com", GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
  const query = "branch=dev&event=push&status=success&per_page=50";
  const response = await fetch(
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/workflows/superfunctions-docs-cloudflare-deploy.yml/runs?${query}`,
    {
      headers: { accept: "application/vnd.github+json", ...(GITHUB_TOKEN ? { authorization: `Bearer ${GITHUB_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  const { workflow_runs: runs } = await response.json();
  // Deploying the same commit again repeats its changes; a commit that is not behind this one says nothing about it.
  return runs.map((run) => run.head_sha).find((sha) => sha !== after && isAncestor(sha, after));
}

function isAncestor(commit, of) {
  return spawnSync("git", ["merge-base", "--is-ancestor", commit, of], { stdio: "ignore" }).status === 0;
}

// Every commit's own files, not the net change: a failed deployment can have published a change that was reverted since.
function productsFromChangedFiles(before, after) {
  const log = ["log", "--first-parent", "-m", "--no-renames", "--name-only", "--format=", `${before}..${after}`];
  const changedFiles = [...new Set(git(log).split("\n").filter(Boolean))];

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
