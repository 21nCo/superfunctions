import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { generate } from "../src/generate/core.js";
import { fixtureSet } from "./fixtures/icon-set.js";

it("generates ordered native button states while keeping the single-symbol path", async () => {
  const project = mkdtempSync(join(tmpdir(), "iconfn-interaction-"));
  try {
    const base = { body: "<path/>", width: 16, height: 16 };
    fixtureSet(project, "fixture", "MIT", { icons: {
      outline: base, fill: { body: "<circle/>" }, bold: { body: "<rect/>", width: 24, height: 24 },
    } }, "1.0.0");
    const config = join(project, "iconfn.config.json");
    writeFileSync(config, JSON.stringify({
      icons: [{ name: "Bookmark", default: "regular", variants: {
        regular: "fixture:outline", fill: "fixture:fill", bold: "fixture:bold",
      } }, "fixture:outline"],
      spriteUrl: "/assets/sprite.svg",
      targets: ["react", "svelte", "sprite"].map((framework) => ({ framework, outDir: framework })),
    }));
    await generate(config);
    const read = (path: string) => readFileSync(join(project, path), "utf8");
    const moduleSource = read("sprite/iconfn-interaction.ts");
    const generated = ts.transpileModule(moduleSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const output = { exports: {} };
    const load = new Function("module", "exports", generated.outputText);
    load(output, output.exports);
    const { renderSpriteStates, renderInlineStates } = output.exports as {
      renderSpriteStates: (sizes: Record<string, { width: number; height: number }>, url: string,
        selected: string, hover?: string, active?: string) => string | undefined;
      renderInlineStates: (variants: Record<string, { viewBox: string; parts: string[] }>,
        selected: { viewBox: string; parts: string[] }, hover: string, active: string,
        stroke: undefined, namespace: string) => string | undefined;
    };
    const sizes = { bookmark: base, "bookmark--fill": base, "bookmark--bold": { width: 24, height: 24 } };
    expect(renderSpriteStates(sizes, "/assets/sprite.svg", "bookmark")).toBeUndefined();
    const sprite = renderSpriteStates(sizes, "/assets/sprite.svg", "bookmark", "bookmark--fill", "bookmark--bold")!;
    expect(sprite.indexOf("button:focus-visible > svg")).toBeGreaterThan(0);
    expect(sprite.indexOf("button:hover > svg")).toBeGreaterThan(0);
    expect(sprite.indexOf('button:is(:active,[aria-pressed="true"])')).toBeGreaterThan(sprite.indexOf("button:hover > svg"));
    expect([...sprite.matchAll(/<use href="([^"]+)"/g)].map(([, href]) => href)).toEqual([
      "/assets/sprite.svg#bookmark", "/assets/sprite.svg#bookmark--fill", "/assets/sprite.svg#bookmark--bold",
    ]);
    expect(sprite).toMatch(/data-iconfn-state="active" viewBox="0 0 24 24" display="none"/);
    const part = { viewBox: "0 0 16 16", parts: ['<path id="', 'a"/>'] };
    const markup = renderInlineStates({ fill: part, bold: part }, part, "fill", "bold", undefined, "test-");
    expect([...markup!.matchAll(/<path id="([^"]+)"/g)].map(([, id]) => id)).toEqual([
      "test-base-a", "test-hover-a", "test-active-a",
    ]);
    for (const file of ["react/Bookmark.tsx", "svelte/Bookmark.svelte", "sprite/Icon.tsx", "sprite/Icon.svelte"]) {
      const component = read(file);
      expect(component).toContain("hoverVariant");
      expect(component).toContain("activeVariant");
      expect(component).toContain("<title>");
      expect(component).toContain("aria-hidden");
    }
    expect(read("react/FixtureOutline.tsx")).not.toContain("hoverVariant");
    expect(read("svelte/FixtureOutline.svelte")).not.toContain("activeVariant");
    expect(read("sprite/sprite.svg").match(/id="bookmark--(?:bold|fill)"/g)).toHaveLength(2);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
