import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { generate } from "../src/generate/core.js";
import { fixtureSet } from "./fixtures/icon-set.js";

it("generates ordered native button states while keeping the single-symbol path", async () => {
  const project = mkdtempSync(join(realpathSync(tmpdir()), "iconfn-interaction-"));
  try {
    const base = { body: "<path/>", width: 16, height: 16 };
    fixtureSet(project, "fixture", "MIT", { icons: {
      outline: base, fill: { body: "<circle/>" }, bold: { body: "<rect/>", width: 24, height: 24 },
    } }, "1.0.0");
    const config = join(project, "iconfn.config.json");
    const settings = {
      icons: [{ name: "Bookmark", default: "regular", variants: {
        regular: "fixture:outline", fill: "fixture:fill", bold: "fixture:bold",
      } }, "fixture:outline"],
      spriteUrl: "/assets/sprite.svg",
      targets: ["react", "svelte", "sprite"].map((framework) => ({ framework, outDir: framework })),
    };
    writeFileSync(config, JSON.stringify(settings));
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
        selected: string, hover?: string, active?: string, viewBox?: string) =>
        { flags: string; layers: Array<{ symbol: string; viewBox: string }> } | undefined;
      renderInlineStates: (variants: Record<string, { viewBox: string; parts: string[] }>,
        selected: { viewBox: string; parts: string[] }, hover: string, active: string,
        namespace: string, viewBox?: string, preserveAspectRatio?: string) =>
        { markup: string; aspectRatio: number | undefined } | undefined;
    };
    const sizes = { bookmark: base, "bookmark--fill": base, "bookmark--bold": { width: 24, height: 24 } };
    expect(spriteStates(sizes, "bookmark")).toBeUndefined();
    const sprite = spriteStates(sizes, "bookmark", "bookmark--fill", "bookmark--bold")!;
    expect(sprite.flags).toBe("hover active");
    const css = read("sprite/iconfn-interaction.css");
    expect(css).toContain("@layer iconfn-layout {");
    expect(css).toContain('svg[data-iconfn-interaction] > svg[data-iconfn-state]{width:100%;height:100%}');
    expect(css).toContain('svg[data-iconfn-interaction] > [data-iconfn-state]:where(:not([data-iconfn-state="base"])){display:none}');
    expect(css.indexOf('button:focus-visible:where(:enabled) > svg[data-iconfn-interaction~="hover"]')).toBeGreaterThan(0);
    const hover = css.indexOf("button:hover:where(:enabled) > svg");
    expect(hover).toBeGreaterThan(0);
    expect(css.indexOf('button:is(:active:where(:enabled),[aria-pressed="true"])')).toBeGreaterThan(hover);
    expect(sprite.layers.map(({ symbol, viewBox }) => [symbol, viewBox])).toEqual([
      ["bookmark", "0 0 16 16"], ["bookmark--fill", "0 0 16 16"], ["bookmark--bold", "0 0 24 24"],
    ]);
    expect(spriteStates(sizes, "bookmark", "bookmark--fill", "bookmark--bold", "10 10 25 50")?.layers
      .map(({ viewBox }) => viewBox)).toEqual([undefined, undefined, undefined]);
    const part = { viewBox: "0 0 16 16", parts: ['<path id="', 'a"/>'] };
    const implicit = renderInlineStates({ fill: part, bold: part }, part, "fill", "bold", "test-")!;
    expect(implicit.aspectRatio).toBe(1);
    expect(implicit.markup.match(/overflow="visible" viewBox="0 0 16 16"/g)).toHaveLength(3);
    const { markup, aspectRatio } = renderInlineStates({ fill: part, bold: part }, part, "fill", "bold", "test-", "10 10 25 50", "none")!;
    expect(aspectRatio).toBeUndefined();
    expect(markup.match(/<g /g)).toHaveLength(3);
    expect(markup).not.toContain("viewBox");
    expect(markup).not.toContain("preserveAspectRatio");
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
    const authoredCss = ".icon { color: red; }\n";
    writeFileSync(join(project, "sprite/app.css"), authoredCss);
    writeFileSync(config, JSON.stringify({ ...settings, icons: ["fixture:outline"] }));
    await expect(generate(config, { check: true })).resolves.toContain(join(project, "sprite/iconfn-interaction.css"));
    await generate(config);
    expect(existsSync(join(project, "sprite/iconfn-interaction.css"))).toBe(false);
    expect(read("sprite/app.css")).toBe(authoredCss);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
