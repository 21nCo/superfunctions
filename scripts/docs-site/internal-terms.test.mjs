import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findInternalTerms, PENDING_SITES as PENDING, scanInternalTerms } from "./internal-terms.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));


/** Every product directory with a docs content tree. */
function docsSites() {
  return readdirSync(repoRoot)
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .filter((name) => {
      try {
        return statSync(join(repoRoot, name, "docs", "content")).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

test("flags maintainer and internal wording", () => {
  const ids = (text) => findInternalTerms(text).map((finding) => finding.id);
  assert.deepEqual(ids("Run `npm run gate:mailfn-release` first."), ["release-gate"]);
  assert.deepEqual(ids("npx turbo run build --filter=@logfn/core..."), ["turbo"]);
  assert.deepEqual(ids("npm pack --workspace @watchfn/core"), ["workspace-flag"]);
  assert.deepEqual(ids("npm -w @watchfn/core pack"), ["workspace-flag"]);
  assert.deepEqual(ids("npm run build --workspaces"), ["workspace-flag"]);
  assert.deepEqual(ids("npm run gate:plugfn-provider-github"), ["release-gate"]);
  assert.deepEqual(ids("npm --prefix langfn/typescript test"), ["repo-prefix"]);
  assert.deepEqual(ids("npm --prefix ./langfn/typescript test"), ["repo-prefix"]);
  assert.deepEqual(ids('npm --prefix "langfn/typescript" test'), ["repo-prefix"]);
  assert.deepEqual(ids("npm --prefix datafn run build"), ["repo-prefix"]);
  assert.deepEqual(ids('npm --prefix "datafn"'), ["repo-prefix"]);
  assert.deepEqual(ids("git clone https://github.com/21nCo/super-functions.git"), ["old-repo"]);
  assert.deepEqual(ids("Ported from 21nCo/super-functions.next at abc."), ["next-repo"]);
  assert.deepEqual(ids("See https://github.com/21nCo/super-functions/tree/dev"), ["old-repo"]);
  assert.deepEqual(ids("Open https://mailfn.21n.co/docs"), ["old-domain"]);
  assert.deepEqual(ids("Tracked in LANG-12."), ["issue-key"]);
  assert.deepEqual(ids("Python remains fail-closed until then."), ["fail-closed"]);
  assert.deepEqual(ids("Python stays fail-closed until the provider is released."), ["fail-closed"]);
  assert.deepEqual(ids("Python stays fail-closed pending the next release."), ["fail-closed"]);
  assert.deepEqual(findInternalTerms("fine\r\nnpx turbo run build").map((f) => f.line), [2]);
  assert.deepEqual(ids("Phase 2 currently ships:"), ["phase"]);
  assert.deepEqual(ids("Manage it from the Super Console."), ["super-console"]);
  assert.deepEqual(ids("features: { memotron: true }"), ["internal-product"]);
  assert.deepEqual(ids("audiences: ['nucleum-datafn']"), ["internal-product"]);
  assert.deepEqual(ids("The Nucleus plan"), ["internal-product"]);
});

test("leaves ordinary product wording alone", () => {
  for (const text of [
    "Guards are fail-closed by design: a failed read rejects the request.",
    "See https://github.com/21nCo/superfunctions/tree/dev/logfn",
    "Open https://mailfn.com/docs",
    "The value runs to the next `&`.",
    "The next build starts automatically.",
    "Run wrangler dev -w to watch files.",
    "npm --prefix ./my-app install",
    "npm --prefix datafn/examples/todo-app/server run dev",
    "The service remains fail-closed when the authorization store is unavailable.",
    "The service remains fail-closed until the authorization store recovers.",
    "Inbound delivery remains fail-closed\nuntil the operator releases the message from quarantine.",
    "```sh\nnpm install @mailfn/cloudflare\ncurl -w \"%{http_code}\" https://example.com\n```",
    // A fence nested in a list item, and an indented code block, are read line by line.
    "1. Setup\n\n    ```sh\n    npm install @mailfn/cloudflare\n    curl -w \"%{http_code}\" https://example.com\n    ```",
    "Run:\n\n    npm install @mailfn/cloudflare\n    curl -w \"%{http_code}\" https://example.com",
    // A fence marker followed by text does not close the block.
    "```sh\necho start\n```text\nnpm install @mailfn/cloudflare\ncurl -w \"%{http_code}\" https://example.com\n```",
    "Cut a release\n\ngates are not mentioned here.",
    "Use SHA-256 for the digest and UTF-8 for text.",
    "npm install @mailfn/cloudflare wrangler",
    // FileFn's public API and MdFn's contentfn package keep these names.
    "policies: createNucleusPolicies(),",
    "renderProfile: \"nucleus\",",
    "npm install @mdfn/contentfn",
  ]) {
    assert.deepEqual(findInternalTerms(text), [], text);
  }
});

test("reports the line of each finding", () => {
  assert.deepEqual(findInternalTerms("fine\nnpx turbo run build"), [
    { line: 2, id: "turbo", match: "turbo run", hint: "monorepo build commands belong in the repo README" },
  ]);
});

test("--site refuses a product with no docs content", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./internal-terms.mjs", import.meta.url)), "--site", "no-such-product"], { encoding: "utf8" });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /no docs content/);
});

test("cleaned docs sites carry no internal text", async () => {
  const sites = docsSites();
  assert.ok(sites.length >= 20, `expected the docs sites, found ${sites.length}`);
  for (const site of sites) {
    const findings = await scanInternalTerms([join(repoRoot, site, "docs", "content")]);
    if (PENDING.has(site)) {
      assert.ok(findings.length > 0, `${site} is clean now: remove it from PENDING_SITES in internal-terms.mjs`);
      continue;
    }
    const lines = findings.map((f) => `${f.file.slice(repoRoot.length)}:${f.line} [${f.id}] "${f.match}": ${f.hint}`);
    assert.deepEqual(lines, [], `${site} docs carry internal text`);
  }
});

test("only the Superfunctions site can refer to Super Console", () => {
  const text = "Open Super Console. See SFNS-1.";
  assert.deepEqual(findInternalTerms(text, { site: "superfunctions" }).map(({ id }) => id), ["issue-key"]);
  assert.deepEqual(findInternalTerms(text, { site: "iconfn" }).map(({ id }) => id), ["super-console", "issue-key"]);
  assert.deepEqual(findInternalTerms("Open SuperConsole.", { site: "superfunctions" }).map(({ id }) => id), ["super-console"]);
  const site = spawnSync(process.execPath, [fileURLToPath(new URL("./internal-terms.mjs", import.meta.url)), "--site", "superfunctions"], { encoding: "utf8" });
  assert.equal(site.status, 0, site.stderr);
});

test("only the Superfunctions site can use the lowercase superconsole package name", () => {
  const matches = (text, site) => findInternalTerms(text, { site }).map(({ id, match }) => [id, match]);
  for (const text of [
    "Run `npm install superconsole`.",
    "See the superconsole directory.",
    "[Source and installation guide](https://github.com/21nCo/superfunctions/tree/dev/superconsole#readme)",
  ]) {
    assert.deepEqual(matches(text, "superfunctions"), [], text);
    assert.deepEqual(matches(text, "iconfn"), [["super-console", "superconsole"]], text);
    assert.deepEqual(matches(text), [["super-console", "superconsole"]], text);
  }
  for (const name of [
    "SuperConsole", "Superconsole", "SUPERCONSOLE", "superconsole-internal", "internal-superconsole",
    "superconsole.internal", "superconsole..internal", "superconsole_internal", "@example/superconsole",
  ]) {
    assert.deepEqual(matches(`Open ${name}.`, "superfunctions"), [["super-console", name]]);
    // The allowed name earlier on the line does not hide a wrong one after it.
    assert.deepEqual(matches(`Install superconsole, then open ${name}.`, "superfunctions"), [["super-console", name]]);
  }
});
