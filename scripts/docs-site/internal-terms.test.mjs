import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findInternalTerms, scanInternalTerms } from "./internal-terms.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Sites whose docs still carry internal text. Each one comes off this list in the change that cleans
 * it; the last test fails when a listed site is already clean, so the list only shrinks.
 */
const PENDING = new Set([
  "apifn", "authfn", "billfn", "botfn", "clifn", "datafn", "devfn", "extfn", "filefn", "hostfn", "iconfn",
  "mcpfn", "mdfn", "memoryfn", "reviewfn", "searchfn", "secfn", "sendfn",
]);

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
  assert.deepEqual(ids("Ported from 21nCo/super-functions.next at abc."), ["next-repo"]);
  assert.deepEqual(ids("See https://github.com/21nCo/super-functions/tree/dev"), ["old-repo"]);
  assert.deepEqual(ids("Open https://mailfn.21n.co/docs"), ["old-domain"]);
  assert.deepEqual(ids("Tracked in LANG-12."), ["issue-key"]);
  assert.deepEqual(ids("Python remains fail-closed until then."), ["fail-closed"]);
  assert.deepEqual(ids("Phase 2 currently ships:"), ["phase"]);
  assert.deepEqual(ids("Manage it from the Super Console."), ["super-console"]);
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
    "Use SHA-256 for the digest and UTF-8 for text.",
    "npm install @mailfn/cloudflare wrangler",
  ]) {
    assert.deepEqual(findInternalTerms(text), [], text);
  }
});

test("reports the line of each finding", () => {
  assert.deepEqual(findInternalTerms("fine\nnpx turbo run build"), [
    { line: 2, id: "turbo", match: "turbo run", hint: "monorepo build commands belong in the repo README" },
  ]);
});

test("cleaned docs sites carry no internal text", async () => {
  const sites = docsSites();
  assert.ok(sites.length >= 20, `expected the docs sites, found ${sites.length}`);
  for (const site of sites) {
    const findings = await scanInternalTerms([join(repoRoot, site, "docs", "content")]);
    if (PENDING.has(site)) {
      assert.ok(findings.length > 0, `${site} is clean now: remove it from PENDING in internal-terms.test.mjs`);
      continue;
    }
    const lines = findings.map((f) => `${f.file.slice(repoRoot.length)}:${f.line} [${f.id}] "${f.match}": ${f.hint}`);
    assert.deepEqual(lines, [], `${site} docs carry internal text`);
  }
});
