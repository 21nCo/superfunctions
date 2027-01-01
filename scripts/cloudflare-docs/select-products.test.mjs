import { pnpmPackageGraph, readPnpmLock } from "../workspace-lock.mjs";
// A dev docs deployment covers every push since the last deployed one, so a waiting run can be replaced by a newer one.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { docsProducts, existingProductIds, jsonArray } from "./config.mjs";
import { sitePackages, sitesAffectedByRootFiles } from "./site-packages.mjs";

const script = path.join(import.meta.dirname, "select-products.mjs");

/** Three pushes to dev, one docs change each, and GitHub answering with the given deployed commits. */
async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "docs-products-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const push = (file, text = "changed\n") => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
    git("add", "-A");
    git("commit", "--quiet", "-m", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "--initial-branch=dev");
  const commits = [push("README.md"), push("datafn/docs/page.md"), push("authfn/docs/page.md"), push("mailfn/docs/page.md")];
  const answer = { status: 200, body: {} };
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(new URL(request.url, "http://localhost"));
    response.statusCode = answer.status;
    response.end(JSON.stringify(answer.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  const select = (deployed, env = {}) => {
    Object.assign(answer, Array.isArray(deployed) ? { status: 200, body: { workflow_runs: deployed.map((head_sha) => ({ head_sha })) } } : { status: deployed, body: {} });
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], { cwd: root, stdio: ["ignore", "pipe", "inherit"], env: { PATH: process.env.PATH, EVENT_NAME: "push", REF_TYPE: "branch", REF_NAME: "dev", GITHUB_REPOSITORY: "21nCo/superfunctions", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, ...env } });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("close", (code) => (code === 0 ? resolve(Object.fromEntries(stdout.trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)))) : reject(new Error(`exit ${code}`))));
    });
  };
  return { commits, git, push, requests, select };
}

test("a dev push deploys what changed since the last deployed push, replaced runs included", async (t) => {
  const { commits, git, requests, select } = await fixture(t);
  assert.deepEqual(await select([commits[2], commits[1]]), { environment: "dev", products: '["mailfn"]' });
  // The runs of the two pushes before this one were replaced: their changes come along.
  assert.deepEqual(JSON.parse((await select([commits[0]])).products).sort(), ["authfn", "datafn", "mailfn"]);
  // Deploying the same commit again repeats its changes, and a commit that is not behind it is no starting point.
  assert.equal((await select([commits[3], commits[2]])).products, '["mailfn"]');
  git("checkout", "--quiet", commits[1]);
  assert.equal((await select([commits[3], commits[0]])).products, '["datafn"]');
  assert.equal(requests[0].pathname, "/repos/21nCo/superfunctions/actions/workflows/superfunctions-docs-cloudflare-deploy.yml/runs");
  assert.deepEqual(["branch", "event", "status"].map((name) => requests[0].searchParams.get(name)), ["dev", "push", "success"]);
});

test("a site changed and changed back, or losing a page to another site, is deployed again", async (t) => {
  const { commits, git, push, select } = await fixture(t);
  // A failed run can have deployed the change in between.
  push("authfn/docs/page.md", "in between\n");
  push("authfn/docs/page.md");
  assert.equal((await select([commits[3]])).products, '["authfn"]');
  const from = git("rev-parse", "HEAD");
  mkdirSync(path.dirname(path.join(git("rev-parse", "--show-toplevel"), "secfn/docs/page.md")), { recursive: true });
  git("mv", "authfn/docs/page.md", "secfn/docs/page.md");
  git("commit", "--quiet", "-m", "move");
  assert.deepEqual(JSON.parse((await select([from])).products).sort(), ["authfn", "secfn"]);
});

test("without a known deployed push every dev product is deployed", async (t) => {
  const { select } = await fixture(t);
  for (const deployed of [[], ["1".repeat(40)], 502]) assert.equal((await select(deployed)).products, jsonArray(existingProductIds("dev")), String(deployed));
});

test("live tags and manual runs do not look at earlier deployments", async (t) => {
  const { requests, select } = await fixture(t);
  assert.deepEqual(await select(502, { REF_TYPE: "tag", REF_NAME: "superfunctions-docs-datafn-live-1" }), { environment: "live", products: '["datafn"]' });
  assert.deepEqual(await select(502, { EVENT_NAME: "workflow_dispatch", INPUT_PRODUCT: "authfn" }), { environment: "dev", products: '["authfn"]' });
  assert.equal(requests.length, 0);
});

test("only a dev push's first attempt shares the waiting place, and dev pushes deploy the tip of dev", () => {
  const workflow = readFileSync(path.join(import.meta.dirname, "../../.github/workflows/superfunctions-docs-cloudflare-deploy.yml"), "utf8");
  const devPush = "github.event_name == 'push' && github.ref == 'refs/heads/dev'";
  assert.ok(workflow.includes(`\nconcurrency:\n  group: superfunctions-docs-deploy-\${{ ${devPush} && github.run_attempt == 1 && 'dev' || github.run_id }}\n  cancel-in-progress: false\n`));
  const checkouts = workflow.split("- uses: actions/checkout@").slice(1).map((step) => step.split("\n\n")[0]);
  assert.equal(checkouts.length, 2);
  for (const checkout of checkouts) assert.ok(checkout.includes(`\n          ref: \${{ ${devPush} && 'refs/heads/dev' || '' }}`), checkout);
  assert.match(checkouts[0], /^ {10}fetch-depth: 0$/m);
});

test("the nightly run deploys every dev site at the tip of dev", async (t) => {
  const { requests, select } = await fixture(t);
  assert.deepEqual(await select(502, { EVENT_NAME: "schedule" }), { environment: "dev", products: jsonArray(existingProductIds("dev")) });
  assert.equal(requests.length, 0);
  const workflow = readFileSync(path.join(import.meta.dirname, "../../.github/workflows/superfunctions-docs-cloudflare-deploy.yml"), "utf8");
  assert.match(workflow, /^ {2}schedule:\n {4}- cron: "\d+ \d+ \* \* \*"$/m);
  assert.match(workflow.split(/^ {2}deploy:$/m)[1], /- uses: actions\/checkout@.*\n(?:.*\n){4}(?: +#.*\n)?.*\n {8}if: github\.event_name == 'schedule'\n {8}run: git fetch --depth=1 origin refs\/heads\/dev && git checkout --detach FETCH_HEAD\n/);
});

/** A root with every docs site; authfn's also uses the workspace package authfn/core, which is built with tsup. */
function rootFiles() {
  const packages = {
    "": { devDependencies: { turbo: "^2.0.0" }, workspaces: ["*/docs", "*/core"] },
    "node_modules/turbo": { version: "2.0.0" },
    "node_modules/wrangler": { version: "4.0.0", dependencies: { workerd: "1.0.0" } },
    "node_modules/workerd": { version: "1.0.0" },
    "node_modules/vite": { version: "7.0.0", optionalDependencies: { "vite-native": "1.0.0" } },
    "node_modules/next": { version: "15.0.0", dependencies: { postcss: "8.0.0" } },
    "node_modules/postcss": { version: "9.0.0" },
    "node_modules/next/node_modules/postcss": { version: "8.0.0" },
    "node_modules/tsup": { version: "8.0.0" },
    "node_modules/unused": { version: "1.0.0" },
    "node_modules/@authfn/core": { resolved: "authfn/core", link: true },
    "authfn/core": { name: "@authfn/core", version: "1.0.0", devDependencies: { tsup: "^8.0.0" } },
    "node_modules/@devfn/core": { resolved: "devfn/core", link: true },
    "devfn/core": { name: "@devfn/core", version: "1.0.0" },
  };
  for (const product of existingProductIds()) {
    const { docsDir, kind, packageName } = docsProducts[product];
    packages[docsDir] = { name: packageName, dependencies: { ...(kind === "next-static" ? { next: "^15.0.0" } : { vite: "^7.0.0" }), ...(product === "authfn" ? { "@authfn/core": "1.0.0" } : {}) } };
  }
  return {
    "package-lock.json": { lockfileVersion: 3, packages },
    "package.json": { name: "root", scripts: { test: "turbo run test" }, devDependencies: { turbo: "^2.0.0" } },
    "turbo.json": { globalDependencies: ["scripts/**"], tasks: { build: { dependsOn: ["^build"] }, "@authfn/core#build": { inputs: ["src/**"] }, "@devfn/core#build": { cache: false } } },
  };
}

test("a change of the root files deploys only the sites that use what changed", async (t) => {
  const { git, push, select } = await fixture(t);
  const all = [...existingProductIds("dev")].sort();
  const nextSites = all.filter((product) => docsProducts[product].kind === "next-static");
  const pushRoot = (files) => { for (const [file, value] of Object.entries(files)) push(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 1)}\n`); };
  pushRoot(rootFiles());
  const start = git("rev-parse", "HEAD");
  const affected = async (file, edit) => {
    git("checkout", "--quiet", "--detach", start);
    const value = rootFiles()[file];
    push(file, `${JSON.stringify(edit(value) ?? value, null, 1)}\n`);
    return JSON.parse((await select([start])).products).sort();
  };
  const lock = (edit) => affected("package-lock.json", ({ packages, ...rest }) => { edit(packages); return { ...rest, packages }; });
  const change = (at) => lock((packages) => { packages[at].version += "-changed"; });

  assert.deepEqual(await change("node_modules/unused"), [], "no site uses it");
  assert.deepEqual(await change("devfn/core"), [], "a workspace package no site uses");
  assert.deepEqual(await change("authfn/core"), ["authfn"], "a workspace package");
  assert.deepEqual(await change("node_modules/tsup"), ["authfn"], "what builds a workspace package");
  assert.deepEqual(await change("node_modules/next/node_modules/postcss"), nextSites, "a nested package");
  assert.deepEqual(await change("node_modules/postcss"), [], "a copy that no site resolves to");
  assert.deepEqual(await change("node_modules/workerd"), all, "the upload tool");
  assert.deepEqual(await change("node_modules/turbo"), all, "a package of the root");
  assert.deepEqual(await lock((packages) => { delete packages["node_modules/next/node_modules/postcss"]; }), nextSites, "a package now resolved elsewhere");
  assert.deepEqual(await lock((packages) => { packages["node_modules/vite-native"] = { version: "1.0.0" }; }), all.filter((product) => !nextSites.includes(product)), "an optional package that appears");
  assert.deepEqual(await lock((packages) => { delete packages["node_modules/@authfn/core"]; }), ["authfn"], "a package that cannot be found");
  assert.deepEqual(await affected("package-lock.json", () => ({ lockfileVersion: 3 })), all, "a lockfile that cannot be read");

  assert.deepEqual(await affected("package.json", (manifest) => { manifest.scripts.test = "changed"; }), []);
  assert.deepEqual(await affected("package.json", (manifest) => { manifest.scripts.postinstall = "changed"; }), all);
  assert.deepEqual(await affected("package.json", (manifest) => { manifest.type = "module"; }), all);
  assert.deepEqual(await affected("turbo.json", (turbo) => { turbo.globalDependencies.push("!scripts/x"); }), []);
  assert.deepEqual(await affected("turbo.json", (turbo) => { turbo.tasks["@devfn/core#build"].cache = true; }), []);
  assert.deepEqual(await affected("turbo.json", (turbo) => { turbo.tasks["@authfn/core#build"].inputs = []; }), ["authfn"]);
  assert.deepEqual(await affected("turbo.json", (turbo) => { turbo.tasks.build.cache = false; }), all);

  // A task of a package outside the site's npm dependencies: it cannot be worked out, whatever changed.
  assert.deepEqual(await affected("turbo.json", (turbo) => { turbo.tasks["@authfn/core#build"].dependsOn = ["@devfn/core#build"]; }), ["authfn"]);

  // Changed and changed back: a failed run can have deployed the change in between.
  git("checkout", "--quiet", "--detach", start);
  const changed = rootFiles()["package-lock.json"];
  changed.packages["authfn/core"].version = "2.0.0";
  pushRoot({ "package-lock.json": changed });
  pushRoot({ "package-lock.json": rootFiles()["package-lock.json"] });
  assert.equal((await select([start])).products, '["authfn"]');
});

test("a site that copies packages from other sites' folders counts theirs, and only those sites copy", () => {
  const { "package-lock.json": lockfile } = rootFiles();
  const root = path.join(import.meta.dirname, "../..");
  for (const product of existingProductIds()) {
    const { docsDir } = docsProducts[product];
    let script = "";
    try { script = readFileSync(path.join(root, docsDir, "scripts/ensure-docs-deps.mjs"), "utf8"); } catch {}
    const copiedFrom = existingProductIds().filter((other) => other !== product && script.includes(`join(repoRoot, '${other}', 'docs')`));
    const used = sitePackages(lockfile, docsDir);
    assert.deepEqual(existingProductIds().filter((other) => other !== product && used.has(docsProducts[other].docsDir)), copiedFrom, product);
  }
});

test("a copied package counts the dependencies it finds where it lands", () => {
  const { "package-lock.json": lockfile } = rootFiles();
  Object.assign(lockfile.packages, {
    "datafn/docs/node_modules/fumadocs-mdx": { version: "11.0.0", dependencies: { "lru-cache": "^11.0.0" } },
    "datafn/docs/node_modules/lru-cache": { version: "11.0.0" },
    "node_modules/lru-cache": { version: "10.0.0" },
  });
  lockfile.packages["datafn/docs"].dependencies["fumadocs-mdx"] = "^11.0.0";
  const uses = (product) => sitePackages(lockfile, docsProducts[product].docsDir).has("node_modules/lru-cache");
  assert.deepEqual(["billfn", "hostfn", "datafn", "authfn"].map(uses), [true, true, false, false]);
});

test("every docs site's packages can be worked out from the lockfile", () => {
  const lockfile = pnpmPackageGraph(readPnpmLock(path.join(import.meta.dirname, "../..")));
  for (const product of existingProductIds()) {
    const used = sitePackages(lockfile, docsProducts[product].docsDir);
    for (const at of [docsProducts[product].docsDir, lockfile.packages[""].targets.turbo, lockfile.packages[""].targets.wrangler]) assert.ok(used.has(at), `${product}: ${at}`);
  }
});

test("an unchanged pnpm graph keeps docs with injected workspaces out of the deployment", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const sites = new Map(existingProductIds().map((product) => [product, docsProducts[product].docsDir]));
  assert.deepEqual(sitesAffectedByRootFiles({ before: read, after: read, sites }), []);
});

test("the Superfunctions site deploys to live by its own tag", async (t) => {
  const { select } = await fixture(t);
  const dedicatedTag = { REF_TYPE: "tag", REF_NAME: "superfunctions-docs-superfunctions-live-1" };
  const liveDispatch = { ...dedicatedTag, EVENT_NAME: "workflow_dispatch", INPUT_ENVIRONMENT: "live" };
  const selection = { environment: "live", products: '["superfunctions"]' };

  assert.ok(JSON.parse((await select([], { EVENT_NAME: "schedule" })).products).includes("superfunctions"));
  assert.ok(!JSON.parse((await select([], { REF_TYPE: "tag", REF_NAME: "superfunctions-docs-live-1" })).products).includes("superfunctions"));
  assert.deepEqual(await select([], dedicatedTag), selection);
  assert.deepEqual(await select([], { ...liveDispatch, INPUT_PRODUCT: "superfunctions" }), selection);
  for (const product of ["all", "datafn"]) {
    await assert.rejects(select([], { ...liveDispatch, INPUT_PRODUCT: product }), /exit 1/);
  }
  await assert.rejects(select([], {
    ...liveDispatch, REF_NAME: "superfunctions-docs-datafn-live-1", INPUT_PRODUCT: "superfunctions",
  }), /exit 1/);
  assert.deepEqual(docsProducts.superfunctions.hosts, { dev: "superfunctions.21n.site", live: "superfunctions.com" });
});

test("a dev push that changes only what the Superfunctions site shows deploys that site", async (t) => {
  const { git, push, select } = await fixture(t);
  const workflow = readFileSync(path.join(import.meta.dirname, "../../.github/workflows/superfunctions-docs-cloudflare-deploy.yml"), "utf8");
  for (const [file, trigger] of [["docs/content/docs/index.md", "docs/**"], ["README.md"], ["release-packages.json"], ["superfunctions.owners.json"]]) {
    const before = git("rev-parse", "HEAD");
    push(file, "a new version\n");
    assert.equal((await select([before])).products, '["superfunctions"]', file);
    assert.ok(workflow.includes(`\n      - ${trigger ?? file}\n`), file);
  }
});
