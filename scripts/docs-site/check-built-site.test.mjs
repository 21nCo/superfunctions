import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const checker = fileURLToPath(new URL("./check-built-site.mjs", import.meta.url));

test("rejects every undeclared search argument before importing a generated server", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-built-admission-"));
  try {
    for (const input of ["", "/", "http://external.invalid/", "@external.invalid/search.json", "//external.invalid/", "/docs/search.json?url=external", "/docs/%73earch.json", "../search.json", "/docs/search.json#fragment", "/docs/search.json\n"]) {
      const result = spawnSync(process.execPath, [checker, input], { cwd: dir, encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Expected \/docs\/search.json or \/search.json/);
      assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test("declared search endpoints reach native artifact loading instead of argument rejection", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-built-admitted-"));
  try {
    for (const args of [[], ["/docs/search.json"], ["/search.json"]]) {
      const result = spawnSync(process.execPath, [checker, ...args], { cwd: dir, encoding: "utf8" });
      assert.match(result.stderr, /ERR_MODULE_NOT_FOUND/);
      assert.doesNotMatch(result.stderr, /Expected \/docs\/search.json/);
    }
  } finally { rmSync(dir, { recursive: true }); }
});

function fakeBuiltSite(dir, { rootRedirect, childTitle }) {
  const output = join(dir, ".svelte-kit/output/server");
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "manifest.js"), "export const manifest = {};\n");
  writeFileSync(join(output, "index.js"), `
const page = (title, status = 200) => new Response('<title>' + title + '</title><meta name="description" content="d">', { status, headers: { "content-type": "text/html" } });
export class Server {
  async init() {}
  async respond(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") return ${rootRedirect ? 'new Response(null, { status: 307, headers: { location: "/docs" } })' : 'page("Home")'};
    if (path === "/docs") return page("Example docs");
    if (path === "/docs/search.json") return Response.json({ documents: [{ path: "/docs/start", title: "Start" }] });
    if (path === "/docs/start") return page(${JSON.stringify(childTitle)});
    return page("Not found", 404);
  }
}
`);
}

test("accepts the Rails root redirect and page titles with the site name", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-built-rails-"));
  try {
    fakeBuiltSite(dir, { rootRedirect: true, childTitle: "Start: Example docs" });
    const result = spawnSync(process.execPath, [checker], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /"location":"\/docs"/);
  } finally { rmSync(dir, { recursive: true }); }
});

test("still rejects a child page that keeps the layout title", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-built-title-"));
  try {
    fakeBuiltSite(dir, { rootRedirect: false, childTitle: "Example docs" });
    const result = spawnSync(process.execPath, [checker], { cwd: dir, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Child title must override the layout fallback/);
  } finally { rmSync(dir, { recursive: true }); }
});
