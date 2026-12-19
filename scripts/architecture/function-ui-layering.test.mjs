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
      devDependencies: { "@uifn/components-svelte": "0.0.33" },
    }),
    "demofn/svelte/src/index.ts": "export const client = 1;\n",
    "demofn/svelte/src/ui/Screen.svelte": '<script>import { Card } from "@uifn/components-svelte";</script>\n<Card style="color: var(--uifn-color-text)" />\n',
  });
  assert.match(out, /ARCHITECTURE_REPORT function-ui-layering pass/);
});

test("flags a root entry that reaches screens, an alias or optional UIfn install, a stylesheet import and an empty ./ui export", (t) => {
  const out = run(t, {
    ...root,
    "demofn/react/package.json": JSON.stringify({
      name: "@demofn/react",
      exports: { ".": "./dist/index.js", "./ui": {} },
      dependencies: { "ui-kit": "npm:@uifn/components-react@0.0.1" },
      optionalDependencies: { "@uifn/theme": "0.0.1" },
    }),
    "demofn/react/src/index.ts": 'export * from "./ui/index.js";\n',
    "demofn/react/src/ui/index.ts": 'export { Card } from "@uifn/components-react";\n',
    "demofn/react/src/styles.css": '@import "@uifn/components/styles.css";\n',
  });
  assert.match(out, /^FLAG demofn\/react\/package\.json: @demofn\/react lists @uifn\/components-react in dependencies/m);
  assert.match(out, /^FLAG demofn\/react\/package\.json: @demofn\/react lists @uifn\/theme in optionalDependencies/m);
  assert.match(out, /^FLAG demofn\/react\/src\/index\.ts:1: imports \.\/ui\/index\.js from src\/ui\//m);
  assert.match(out, /^FLAG demofn\/react\/src\/styles\.css:1: imports @uifn\/components\/styles\.css outside src\/ui\//m);
  assert.match(out, /^FLAG demofn\/react\/package\.json: @demofn\/react imports UIfn but has no \.\/ui export that resolves to a file/m);
});

test("finds a UIfn import that sits only in a Svelte file, and ignores colour-like text that is not a colour", (t) => {
  const out = run(t, {
    ...root,
    "demofn/svelte/package.json": JSON.stringify({ name: "@demofn/svelte", exports: { ".": "./dist/index.js" } }),
    "demofn/svelte/src/ui/Screen.svelte": [
      '<script>import { Card } from "@uifn/components-svelte";</script>',
      "<!-- #fff in a comment -->",
      '<footer>&#169; <a href="#add">Add</a></footer>',
      "<style>",
      "  /* color: #ff0000;",
      "     still a comment */",
      "  #add-key { color: var(--uifn-color-text); }",
      "  .box {",
      "    padding:",
      "      1rem;",
      "    background: url(https://example.test/a.png#abc);",
      "  }",
      "</style>",
    ].join("\n"),
  });
  assert.match(out, /^FLAG demofn\/svelte\/package\.json: @demofn\/svelte imports UIfn but has no \.\/ui export/m);
  assert.doesNotMatch(out, /raw colour literal/);
  assert.match(out, /^WARN demofn\/svelte\/src\/ui\/Screen\.svelte:9: raw size literal/m);
});

test("flags a quoted hex colour in a TSX style object, accepts token mixing, and flags an undeclared UIfn peer", (t) => {
  const out = run(t, {
    ...root,
    "demofn/react/package.json": JSON.stringify({
      name: "@demofn/react",
      exports: { ".": "./dist/index.js", "./ui": "./dist/ui/index.js" },
      peerDependencies: { "@uifn/components-react": ">=0.0.1 <0.1.0" },
      peerDependenciesMeta: { "@uifn/components-react": { optional: true } },
    }),
    "demofn/react/src/ui/Screen.tsx": [
      'import { Card } from "@uifn/components-react";',
      'import { pattern } from "@uifn/sf";',
      'export const a = <Card style={{ color: "#ff0000" }} />;',
      'export const b = <Card style={{ background: "color-mix(in srgb, var(--uifn-color-accent) 20%, transparent)" }} />;',
    ].join("\n"),
  });
  assert.match(out, /^FLAG demofn\/react\/src\/ui\/Screen\.tsx:3: raw colour literal/m);
  assert.doesNotMatch(out, /^FLAG demofn\/react\/src\/ui\/Screen\.tsx:4: raw colour literal/m);
  assert.match(out, /^FLAG demofn\/react\/package\.json: @demofn\/react imports @uifn\/sf but does not list it as an optional peer/m);
  assert.match(out, /^WARN demofn\/react\/package\.json: @demofn\/react imports @uifn\/components-react but does not list it in devDependencies/m);
});

test("flags an SVG fill colour, reads an upper-case @import and warns about an aliased peer with no range", (t) => {
  const out = run(t, {
    ...root,
    "demofn/svelte/package.json": JSON.stringify({
      name: "@demofn/svelte",
      exports: { ".": "./dist/index.js", "./ui": "./dist/ui/index.js" },
      peerDependencies: { kit: "npm:@uifn/components-svelte@*" },
      peerDependenciesMeta: { kit: { optional: true } },
      devDependencies: { kit: "npm:@uifn/components-svelte@0.0.33" },
    }),
    "demofn/svelte/src/ui/Icon.svelte": '<svg><path fill="#ff0000" /></svg>\n',
    "demofn/svelte/src/theme.css": '@IMPORT "@uifn/components/styles.css";\n',
  });
  assert.match(out, /^FLAG demofn\/svelte\/src\/ui\/Icon\.svelte:1: raw colour literal/m);
  assert.match(out, /^FLAG demofn\/svelte\/src\/theme\.css:1: imports @uifn\/components\/styles\.css outside src\/ui\//m);
  assert.match(out, /^WARN demofn\/svelte\/package\.json: peer kit has no explicit range/m);
});
