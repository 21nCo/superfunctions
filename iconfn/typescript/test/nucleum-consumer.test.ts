import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkIcons } from "../src/check.js";
import { generate } from "../src/generate/core.js";
import { createNucleumConsumer, renderNucleumConsumer } from "./fixtures/nucleum-consumer.js";

it("combines logical names, set selection, interaction and secondary paint in a local consumer", async () => {
  const project = mkdtempSync(join(tmpdir(), "iconfn-nucleum-"));
  try {
    const { configPath, spriteUrl, writeConfig } = createNucleumConsumer(project);
    const read = (path: string) => readFileSync(join(project, path), "utf8");
    await generate(configPath);
    const clean = { missing: [], unknown: [], unused: [] };
    expect(checkIcons(configPath)).toEqual(clean);
    expect(await generate(configPath, { check: true })).toEqual([]);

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
    const switched = await renderNucleumConsumer(project);
    expect(switched.html).toMatch(/viewBox="0 0 16 24"[^>]*><title>Default bookmark<\/title><rect/);
    expect(switched.html.match(/<use href="([^"]+)"/g)).toEqual(html.match(/<use href="([^"]+)"/g));

    const legacy = join(project, "legacy.config.json");
    writeFileSync(legacy, JSON.stringify({ icons: ["lucide:heart"], targets: [{ framework: "svg", outDir: "legacy" }] }));
    await generate(legacy);
    expect(read("legacy/LucideHeart.svg")).toContain('<path d="M2 2h12v10l-6 2-6-2z" fill="currentColor"/>');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
