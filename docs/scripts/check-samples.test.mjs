import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("./check-samples.mjs", import.meta.url));

test("rejects and accepts calls against a package export and lists justified skips", () => {
  const root = mkdtempSync(join(tmpdir(), "docs-samples-"));
  try {
    const content = join(root, "content");
    const fixture = join(root, "node_modules", "example-library");
    mkdirSync(content);
    mkdirSync(fixture, { recursive: true });
    writeFileSync(join(fixture, "package.json"), JSON.stringify({
      name: "example-library",
      exports: { "./api": { types: "./api.d.ts" } },
    }));
    writeFileSync(join(fixture, "api.d.ts"), "export declare function check(value: number): number;\n");

    const page = join(content, "example.md");
    const run = (argument, skip = "skip-check: Needs a live host", sideEffect = "example-library/api") => {
      writeFileSync(page, [
        "---", "title: Example", "---", "", "```ts",
        'import { check } from "example-library/api";', `const result = check(${argument});`, "```", "",
        "- A nested sample", "", "  ~~~tsx",
        `  import "${sideEffect}";`, "  const result: number = 42;", "  ~~~", "",
        `\`\`\`ts ${skip}`, "missingHost();", "```", "",
        "````sh", "```ts", "notTypeScript()", "```", "````", "",
      ].join("\n"));
      return spawnSync(process.execPath, [checker, content], { encoding: "utf8", timeout: 30_000 });
    };

    const wrong = run('"wrong"');
    assert.equal(wrong.status, 1, wrong.stderr);
    assert.match(wrong.stderr, /example\.md:7 TS2345: Argument of type 'string'/);

    const fixed = run("42");
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.match(fixed.stdout, /Skipped .*example\.md:17 \(Needs a live host\)/);
    assert.match(fixed.stdout, /2 checked, 1 skipped, 0 errors/);

    const missing = run("42", undefined, "example-library/missing");
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /example\.md:13 TS\d+: Cannot find module[^\n]*'example-library\/missing'/);

    const unexplained = run("42", "skip-check:");
    assert.equal(unexplained.status, 1, unexplained.stderr);
    assert.match(unexplained.stderr, /example\.md:17 skip-check requires a reason/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
