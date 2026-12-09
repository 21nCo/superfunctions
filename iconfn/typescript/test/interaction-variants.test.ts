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
    const { spriteStates, renderInlineStates } = output.exports as {
      spriteStates: (sizes: Record<string, { width: number; height: number }>,
        selected: string, hover?: string, active?: string) =>
        { flags: string; layers: Array<{ symbol: string; viewBox: string }> } | undefined;
      renderInlineStates: (variants: Record<string, { viewBox: string; parts: string[] }>,
        selected: { viewBox: string; parts: string[] }, hover: string, active: string,
        namespace: string, viewBox?: string) => { markup: string } | undefined;
    };
    const sizes = { bookmark: base, "bookmark--fill": base, "bookmark--bold": { width: 24, height: 24 } };
    expect(spriteStates(sizes, "bookmark")).toBeUndefined();
    const sprite = spriteStates(sizes, "bookmark", "bookmark--fill", "bookmark--bold")!;
    expect(sprite.flags).toBe("hover active");
    const css = read("sprite/iconfn-interaction.css");
    expect(css.indexOf('button:focus-visible > svg[data-iconfn-interaction~="hover"]')).toBeGreaterThan(0);
    expect(css.indexOf("button:hover > svg")).toBeGreaterThan(0);
    expect(css.indexOf('button:is(:active,[aria-pressed="true"])')).toBeGreaterThan(css.indexOf("button:hover > svg"));
    expect(sprite.layers.map(({ symbol, viewBox }) => [symbol, viewBox])).toEqual([
      ["bookmark", "0 0 16 16"], ["bookmark--fill", "0 0 16 16"], ["bookmark--bold", "0 0 24 24"],
    ]);
    const part = { viewBox: "0 0 16 16", parts: ['<path id="', 'a"/>'] };
    const { markup } = renderInlineStates({ fill: part, bold: part }, part, "fill", "bold", "test-", "0 0 25 25")!;
    expect([...markup.matchAll(/viewBox="([^"]+)"/g)].map(([, viewBox]) => viewBox)).toEqual(Array(3).fill("0 0 25 25"));
    expect([...markup.matchAll(/<path id="([^"]+)"/g)].map(([, id]) => id)).toEqual([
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
    expect(read("sprite/Icon.tsx")).not.toContain("dangerouslySetInnerHTML={{");
    expect(read("sprite/sprite.svg").match(/id="bookmark--(?:bold|fill)"/g)).toHaveLength(2);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
