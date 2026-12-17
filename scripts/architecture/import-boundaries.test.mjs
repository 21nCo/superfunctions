import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("legacy workspace metadata imports warn and remain in the architecture graph", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "architecture-import-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    "package.json": JSON.stringify({ name: "test-root", private: true, workspaces: ["datafn/*", "plugfn/*"] }),
    "datafn/client/package.json": JSON.stringify({ name: "@datafn/client" }),
    "datafn/client/src/index.ts": 'import "@plugfn/cli/package.json";\n',
    "plugfn/cli/package.json": JSON.stringify({ name: "@plugfn/cli" }),
    "plugfn/cli/src/index.ts": 'import "@datafn/client";\n',
  };
  for (const [file, content] of Object.entries(files)) {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root, timeout: 10_000 });
  execFileSync("git", ["add", "-A"], { cwd: root, timeout: 10_000 });

  const report = fileURLToPath(new URL("./import-boundaries.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [report, root], { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /^WARN datafn\/client\/src\/index\.ts:1: legacy package subpath unsupported, not checked \(@plugfn\/cli\/package\.json\)$/m);
  assert.doesNotMatch(result.stdout, /^FLAG .*@plugfn\/cli\/package\.json/m);
  assert.match(result.stdout, /^FLAG Source dependency cycle: @datafn\/client -> @plugfn\/cli -> @datafn\/client$/m);
});
