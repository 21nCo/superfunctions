import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkIcons } from "../src/check.js";
import { generate } from "../src/generate/core.js";
import { linkFixturePackage } from "./fixtures/icon-set.js";
import { createNucleumConsumer, renderNucleumConsumer } from "./fixtures/nucleum-consumer.js";

function checkConsumerTypes(project: string) {
  for (const dependency of ["react", "@types/react"]) linkFixturePackage(project, dependency);
  const variants = join(project, "variants.tsx");
  writeFileSync(variants, [
    'import { Heart } from "./react/index.js";',
    'import { Icon } from "./sprite/Icon.js";',
    'void <Heart variant="duotone" />;',
    'void <Icon name="heart" hoverVariant="duotone" />;',
    "// @ts-expect-error Heart only provides its duotone variant.",
    'void <Heart variant="micro" />;',
    "// @ts-expect-error The sprite wrapper must also reject Bookmark-only variants for Heart.",
    'void <Icon name="heart" hoverVariant="micro" />;',
  ].join("\n"));
  const require = createRequire(import.meta.url);
  const result = spawnSync(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--noEmit", "--strict", "--skipLibCheck", "--target", "es2022",
    "--module", "node16", "--jsx", "react-jsx", "App.tsx", variants,
  ], { cwd: project, encoding: "utf8", timeout: 10_000 });
  if (result.error) throw result.error;
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

it("combines logical names, set selection, interaction and secondary paint in a local consumer", async () => {
  const project = mkdtempSync(join(tmpdir(), "iconfn-nucleum-"));
  try {
    const { configPath, spriteUrl, writeConfig } = createNucleumConsumer(project);
    const read = (path: string) => readFileSync(join(project, path), "utf8");
    await generate(configPath);
    const clean = { missing: [], unknown: [], unused: [] };
    expect(checkIcons(configPath)).toEqual(clean);
    expect(await generate(configPath, { check: true })).toEqual([]);
    checkConsumerTypes(project);

    const sprite = read("sprite/sprite.svg");
    const { html, css, imports } = await renderNucleumConsumer(project);
    expect(new Set(imports)).toEqual(new Set(["react", "react/jsx-runtime"]));
    expect(html).toContain('style="--iconfn-secondary-color:red"');
    const uses = [...html.matchAll(/<use href="([^"]+)"/g)].map(([, href]) => href);
    expect(uses).toEqual(["bookmark", "bookmark--duotone", "bookmark--micro", "heart"].map((id) => spriteUrl + "#" + id));
    expect(css.indexOf("button:focus-visible")).toBeGreaterThanOrEqual(0);
    expect(css.indexOf("aria-pressed=")).toBeGreaterThan(css.indexOf("button:focus-visible"));
    expect(html).toContain("fill=\"var(--iconfn-secondary-color, inherit)\"");
    expect(sprite).toMatch(/<symbol id="heart"[^>]*><g fill="currentColor" opacity="\.5"><path[^>]*fill="var\(--iconfn-secondary-color, inherit\)"/);
    expect(sprite).toContain('<symbol id="bookmark--micro" viewBox="0 0 8 8"');
    expect(html).toMatch(/viewBox="0 0 12 12"[^>]*><title>Mini bookmark<\/title><circle/);
    expect(html).toMatch(/<title>Solid bookmark<\/title><path[^>]*fill="currentColor"/);
    expect(html).toMatch(/<title>Default bookmark<\/title><path[^>]*fill="none"/);

    const exports = read("react/index.ts");
    const override = read("react/Heart.tsx");
    writeConfig("lucide");
    await generate(configPath);
    expect(checkIcons(configPath)).toEqual(clean);
    expect(read("react/index.ts")).toBe(exports);
    expect(read("react/Heart.tsx")).toBe(override);
    expect(read("sprite/sprite.svg")).toMatch(/<symbol id="bookmark" viewBox="0 0 16 24"[^>]*><rect/);
    const switched = await renderNucleumConsumer(project);
    expect(switched.html).toMatch(/viewBox="0 0 16 24"[^>]*><title>Default bookmark<\/title><rect/);
    expect(switched.html.match(/<use href="([^"]+)"/g)).toEqual(html.match(/<use href="([^"]+)"/g));

    const legacy = join(project, "legacy.config.json");
    writeFileSync(legacy, JSON.stringify({ icons: ["lucide:heart"], targets: [{ framework: "svg", outDir: "legacy" }] }));
    await generate(legacy);
    expect(read("legacy/LucideHeart.svg")).toContain('<path d="M8 14 2 8Q0 2 5 2l3 3 3-3q5 0 3 6Z" fill="currentColor"/>');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}, 20_000);
