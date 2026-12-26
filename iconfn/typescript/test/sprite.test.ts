import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/command.js";
import { fixtureSet, linkFixturePackage, linkIconifyTools } from "./fixtures/icon-set.js";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (source: string, options: { contentType: string }) => { window: Window };
};

let project: string;
let config: string;
let directory: string;
const io = { log: vi.fn(), error: vi.fn() };
const icons = ["lucide:arrow-right", "ph:heart-fill", "brand:mark", "brand:stamp"];
const targets = [{ framework: "sprite", outDir: "generated" }];
const custom = { brand: { dir: "icons", license: "LicenseRef-example", author: "Example Brand" } };

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-sprite-"));
  config = join(project, "iconfn.config.json");
  directory = join(project, "generated");
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(project, { recursive: true, force: true });
});

function generate(...args: string[]) {
  return runCli(["generate", "--config", config, ...args], io);
}

function read(name: string): string {
  return readFileSync(join(directory, name), "utf8");
}

describe("sprite target", () => {
  it.each([false, true])("writes compact, type-safe tables (style families: %s)", async (withFamilies) => {
    const names = Array.from({ length: 40 }, (_, index) => `mark-${index}`);
    fixtureSet(project, "fixture", "MIT", {
      icons: Object.fromEntries([...names, "alternate"].map((name) => [name, { body: "<circle/>" }])),
    });
    const entries = names.map((name, index) => withFamilies ? {
      name: `Mark${index}`, default: "outline", variants: { outline: `fixture:${name}`, solid: "fixture:alternate" },
    } : `fixture:${name}`);
    writeFileSync(config, JSON.stringify({ icons: entries, targets }));
    expect(await generate()).toBe(0);
    expect(await generate("--check")).toBe(0);

    const tables = [["index.ts", "sizes"], ...(withFamilies ? [["variants.ts", "variants"]] : [])];
    const program = ts.createProgram(tables.map(([file]) => join(directory, file)), {
      noEmit: true, strict: true, target: ts.ScriptTarget.ES2022, types: [],
    });
    expect(ts.getPreEmitDiagnostics(program).map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n")))
      .toEqual([]);

    for (const [file, name] of tables) {
      const contents = read(file);
      const table = new RegExp(`^const ${name} = (.+) as const;$`, "m");
      expect(contents).toMatch(table);
      const oldLayout = contents.replace(table, (_, json: string) =>
        `const ${name} = ${JSON.stringify(JSON.parse(json), null, 2)} as const;`);
      writeFileSync(join(directory, file), oldLayout);
      io.error.mockClear();
      expect(await generate("--check")).toBe(1);
      expect(io.error).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`output is stale:[\\s\\S]*${file}`)));
      expect(read(file)).toBe(oldLayout);
      writeFileSync(join(directory, file), contents);
    }
  }, 15_000);

  it("emits stable symbols for installed and local SVGs, then checks the generated files", async () => {
    for (const prefix of ["lucide", "ph"]) linkFixturePackage(project, `@iconify-json/${prefix}`);
    linkIconifyTools(project);
    mkdirSync(join(project, "icons"));
    const source = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 16">'
      + '<defs><linearGradient id="paint"><stop offset="0" stop-color="red"/></linearGradient></defs>'
      + '<path fill="url(#paint)" d="M0 0h12v12z"/></svg>';
    for (const name of ["mark", "stamp"]) writeFileSync(join(project, "icons", `${name}.svg`), source);
    writeFileSync(config, JSON.stringify({ icons, targets, custom }));
    expect(await generate()).toBe(0);
    expect(readdirSync(directory).sort()).toEqual([
      "ICON-NOTICES.txt", "Icon.svelte", "Icon.tsx", "iconfn-licenses.json", "index.ts", "sprite.svg",
    ]);
    const sprite = read("sprite.svg");
    const { window } = new JSDOM(sprite, { contentType: "image/svg+xml" });
    try {
      const symbols = Array.from(window.document.querySelectorAll("symbol"));
      expect(symbols.map((symbol) => [symbol.id, symbol.getAttribute("viewBox"), symbol.getAttribute("overflow")])).toEqual([
        ["brand-mark", "0 0 20 16", "visible"],
        ["brand-stamp", "0 0 20 16", "visible"],
        ["lucide-arrow-right", "0 0 24 24", "visible"],
        ["ph-heart-fill", "0 0 256 256", "visible"],
      ]);
      expect(symbols.slice(2).every((symbol) => symbol.querySelector("path") !== null)).toBe(true);
      expect(symbols[2].querySelector('[stroke-width]')?.getAttribute('stroke-width')).toBe('var(--iconfn-stroke-width, 2)');
      expect(symbols[3].querySelector('[stroke-width]')).toBeNull();
      const ids = symbols.slice(0, 2).map((symbol) => {
        const id = symbol.querySelector("linearGradient")?.id;
        expect(id).toBeTruthy();
        expect(symbol.querySelector("path")?.getAttribute("fill")).toBe(`url(#${id})`);
        return id;
      });
      expect(new Set(ids).size).toBe(2);
    } finally {
      window.close();
    }
    expect(read("index.ts")).toContain('spriteUrl = "./sprite.svg"');
    expect(read("index.ts")).toContain("export type IconName = keyof typeof sizes;");
    expect(JSON.parse(read("iconfn-licenses.json")).icons.map((entry: { spdx: string }) => entry.spdx))
      .toEqual(["LicenseRef-example", "LicenseRef-example", "ISC", "MIT"]);
    writeFileSync(config, JSON.stringify({ icons: [...icons].reverse(), targets, custom }));
    expect(await generate()).toBe(0);
    expect(read("sprite.svg")).toBe(sprite);
    expect(await generate("--check")).toBe(0);
    const stale = sprite.replace('viewBox="0 0 20 16"', 'viewBox="0 0 30 16"');
    writeFileSync(join(directory, "sprite.svg"), stale);
    expect(await generate("--check")).toBe(1);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining("sprite.svg"));
    expect(read("sprite.svg")).toBe(stale);
  });

  it.each(["fixture-second", "iconfn-FixtureFirst-1"])("isolates the unresolved fragment %s before rewriting IDs", async (fragment) => {
    fixtureSet(project, "fixture", "MIT", { icons: {
      first: { body: '<defs><path id="shape"/></defs>'
        + `<use xlink:href="#${fragment}" fill="url(#${fragment})"/>` },
      second: { body: "<circle/>" },
    } });
    writeFileSync(config, JSON.stringify({
      icons: ["fixture:first", "fixture:second"], targets: [...targets, { framework: "svg", outDir: "standalone" }],
    }));
    expect(await generate()).toBe(0);
    const svg = read("sprite.svg");
    expect(svg).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
    expect(svg).toContain('<symbol id="fixture-second"');
    expect(svg).toContain('id="iconfn-FixtureFirst-1"');
    const missing = `iconfn-FixtureFirst-missing-${fragment}`;
    expect(svg).toContain(`xlink:href="#${missing}" fill="url(#${missing})"`);
    expect(readFileSync(join(project, "standalone", "FixtureFirst.svg"), "utf8"))
      .toContain(`xlink:href="#${fragment}" fill="url(#${fragment})"`);
  });

  it("refuses component names that would become the same sprite symbol ID", async () => {
    writeFileSync(config, JSON.stringify({
      icons: [{ icon: "lucide:arrow-left", name: "UIArrow" }, { icon: "lucide:arrow-right", name: "UiArrow" }],
      targets,
    }));
    expect(await generate()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/duplicate component name "UiArrow"/));
    expect(existsSync(directory)).toBe(false);
  });

  it("generates an empty sprite target with an explicit HTTP(S) URL", async () => {
    const spriteUrl = "https://assets.example.invalid/icons.svg?v=2";
    writeFileSync(config, JSON.stringify({ icons: [], targets, spriteUrl }));
    expect(await generate()).toBe(0);
    expect(read("sprite.svg")).not.toContain("<symbol");
    expect(read("index.ts")).toContain(`export const spriteUrl = ${JSON.stringify(spriteUrl)};`);
    expect(read("index.ts")).toContain("const sizes = {} as const;");
    expect(await generate("--check")).toBe(0);
  });

  it.each(["?v=2", "https:", "https:asset", "javascript:example", "data:image/svg+xml,example", "/assets/icons.svg#mark", "/assets/svg file.svg",
    `https://${["test-user", "test-password"].join(":")}@example.invalid/sprite.svg`, "//assets.example.invalid/sprite.svg"])("refuses an unsupported sprite URL %s", async (spriteUrl) => {
    writeFileSync(config, JSON.stringify({ icons: [], targets, spriteUrl }));
    expect(await generate()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining("$/spriteUrl"));
    expect(existsSync(directory)).toBe(false);
  });
});
