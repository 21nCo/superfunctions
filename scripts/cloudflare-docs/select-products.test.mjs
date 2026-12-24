// A dev docs deployment covers every push since the last deployed one, so a waiting run can be replaced by a newer one.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { existingProductIds, jsonArray } from "./config.mjs";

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
