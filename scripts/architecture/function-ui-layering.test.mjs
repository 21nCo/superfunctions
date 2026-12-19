import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function run(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), "function-ui-layering-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root, timeout: 10_000 });
  execFileSync("git", ["add", "-A"], { cwd: root, timeout: 10_000 });
  const script = fileURLToPath(new URL("./function-ui-layering.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, root], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout;
}

const root = { "package.json": JSON.stringify({ name: "test-root", private: true, workspaces: ["demofn/*"] }) };

test("flags UIfn in dependencies, a required peer, an import outside src/ui and a raw colour", (t) => {
  const out = run(t, {
    ...root,
    "demofn/svelte/package.json": JSON.stringify({
      name: "@demofn/svelte",
      dependencies: { "@uifn/components-svelte": "0.0.33" },
      peerDependencies: { "@uifn/theme": "*" },
    }),
    "demofn/svelte/src/index.ts": 'import { Button } from "@uifn/components-svelte";\nexport { Button };\n',
    "demofn/svelte/src/ui/Screen.svelte": '<script>import { Card } from "@uifn/components-svelte";</script>\n<Card style="color: #ff0000" />\n',
  });
  assert.match(out, /^FLAG demofn\/svelte\/package\.json: @demofn\/svelte lists @uifn\/components-svelte in dependencies/m);
  assert.match(out, /^FLAG demofn\/svelte\/package\.json: @demofn\/svelte lists peer @uifn\/theme without peerDependenciesMeta optional/m);
  assert.match(out, /^FLAG demofn\/svelte\/src\/index\.ts:1: imports @uifn\/components-svelte outside src\/ui\//m);
  assert.match(out, /^FLAG demofn\/svelte\/src\/ui\/Screen\.svelte:2: raw colour literal/m);
  assert.match(out, /^FLAG demofn\/svelte\/package\.json: @demofn\/svelte imports UIfn but has no \.\/ui export/m);
  assert.match(out, /ARCHITECTURE_REPORT function-ui-layering flag/);
});

test("passes a package that follows the layering", (t) => {
  const out = run(t, {
    ...root,
    "demofn/svelte/package.json": JSON.stringify({
      name: "@demofn/svelte",
      exports: { ".": "./dist/index.js", "./ui": "./dist/ui/index.js" },
      peerDependencies: { "@uifn/components-svelte": ">=0.0.33 <0.1.0" },
      peerDependenciesMeta: { "@uifn/components-svelte": { optional: true } },
    }),
    "demofn/svelte/src/index.ts": "export const client = 1;\n",
    "demofn/svelte/src/ui/Screen.svelte": '<script>import { Card } from "@uifn/components-svelte";</script>\n<Card style="color: var(--uifn-color-text)" />\n',
  });
  assert.match(out, /ARCHITECTURE_REPORT function-ui-layering pass/);
});
