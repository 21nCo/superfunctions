import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/command.js";
import type { IconFnConfig } from "../src/config.js";
import { generatedBy } from "../src/generate/headers.js";
import { aggregateFixtureSet, fixtureSet, linkIconifyTools } from "./fixtures/icon-set.js";

const definition = { dir: "./icons", license: "LicenseRef-example", author: "Example Brand" };
const io = { log: vi.fn(), error: vi.fn() };
let project: string;
let icons: string;
let configPath: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-custom-"));
  icons = join(project, "icons");
  configPath = join(project, "iconfn.config.json");
  mkdirSync(icons);
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(project, { recursive: true, force: true });
});

function config(overrides: Partial<IconFnConfig> = {}): void {
  writeFileSync(configPath, JSON.stringify({
    icons: ["brand:mark"],
    targets: [{ framework: "svg", outDir: "svg" }],
    custom: { brand: definition },
    ...overrides,
  }));
}

function source(file: string, body: string, props = "", viewBox = "0 0 12 16"): void {
  writeFileSync(join(icons, file), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" ${props}>${body}</svg>`);
}

function run(...args: string[]): Promise<number> {
  return runCli(["generate", "--config", configPath, ...args], io);
}

function read(path: string): string {
  return readFileSync(join(project, path), "utf8");
}

describe("local SVG sets", () => {
  it("generates all shipped targets, tracks the declared license and reports skipped entries", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<path fill="#8c86ff" d="M0 0h10v10z"/>');
    source("multi.svg", '<path fill="#8c86ff" d="M0 0h10v10z"/><path fill="#5368ff" d="M1 1h8v8z"/>');
    mkdirSync(join(icons, "nested"));
    writeFileSync(join(icons, "README.txt"), "Fixture notes");
    symlinkSync(join(icons, "Mark.svg"), join(icons, "linked.svg"), "file");
    config({
      icons: ["brand:mark", "brand:multi"],
      targets: (["svg", "react", "svelte"] as const).map((framework) => ({ framework, outDir: framework })),
      custom: { brand: { ...definition, monochrome: true } },
    });
    expect(await run()).toBe(0);
    expect(io.error.mock.calls.flat()).toEqual([
      expect.stringMatching(/Skipping non-SVG file.*README\.txt/),
      expect.stringMatching(/Skipping symbolic link.*linked\.svg/),
      expect.stringMatching(/Skipping subdirectory.*nested/),
    ]);
    expect(JSON.parse(read("svg/iconfn-licenses.json")).icons).toEqual([
      expect.objectContaining({ icon: "brand:mark", spdx: "LicenseRef-example", author: "Example Brand", attributionRequired: true }),
      expect.objectContaining({ icon: "brand:multi", spdx: "LicenseRef-example", author: "Example Brand", attributionRequired: true }),
    ]);
    expect(read("svg/ICON-NOTICES.txt")).toContain("License: LicenseRef-example");
    const outputs = ["svg/BrandMark.svg", "svg/BrandMulti.svg", "react/BrandMark.tsx", "svelte/BrandMark.svelte"];
    expect(Object.fromEntries(outputs.map((path) => [path, read(path)]))).toMatchSnapshot();
    expect(read("svg/BrandMark.svg")).toContain('fill="currentColor"');
    expect(read("svg/BrandMulti.svg")).toContain('fill="#5368ff"');
    expect(read("svg/BrandMulti.svg")).toContain('fill="#8c86ff"');
    expect(await run("--check")).toBe(0);
  });

  it("counts an implicit SVG fill as black when comparing colors", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<path d="M0 0h10v10z"/><path fill="#5368ff" d="M1 1h8v8z"/>');
    config({ custom: { brand: { ...definition, monochrome: true } } });
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('fill="#5368ff"');
    expect(read("svg/BrandMark.svg")).not.toContain("currentColor");
  });

  it.each([
    ["referenced line", '<defs><line id="shape" stroke="red" x2="10" y2="10"/></defs><use href="#shape" fill="blue"/>', true],
    ["referenced rectangle", '<defs><rect id="shape" stroke="red" width="10" height="10"/></defs><use href="#shape" fill="blue"/>', false],
    ["straight segment", '<path stroke="red" d="M1 1L10 10"/>', true],
    ["implicit absolute segment", '<path stroke="red" d="M0 0 10 10"/>', true],
    ["implicit relative segment", '<path stroke="red" d="m1 1-4 4"/>', true],
    ["implicit compact decimal segment", '<path stroke="red" d="M0 0.5.6 1"/>', true],
    ["implicit open triangle", '<path stroke="red" d="M1 1 10 10 6 1"/>', false],
    ["open triangle", '<path stroke="red" d="M1 1L10 10L6 1"/>', false],
    ["animated segment", '<path id="shape" stroke="red" d="M1 1L10 10"/><set href="#shape" attributeName="d" to="M1 1L10 10L6 1"/>', false],
  ])("accounts for the painted fill of a %s", async (_label, artwork, monochrome) => {
    linkIconifyTools(project);
    source("mark.svg", artwork);
    config({ custom: { brand: { ...definition, monochrome: true } } });
    expect(await run()).toBe(0);
    const svg = read("svg/BrandMark.svg");
    expect(svg).toContain(monochrome ? 'stroke="currentColor"' : 'stroke="red"');
    if (artwork.includes("<use")) {
      expect(svg).toContain('href="#iconfn-BrandMark-1"');
      expect(svg).toContain('fill="blue"');
    }
  });

  it("rejects inline CSS whose lowercase form shifts token offsets before output", async () => {
    linkIconifyTools(project);
    config();
    source("mark.svg", '<path style="/* İ */ fill:red;" d="M0 0h10v10z"/>');
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringMatching(/mark\.svg.*changes length when lowercased/));
    expect(existsSync(join(project, "svg"))).toBe(false);
    source("mark.svg", '<path style="/* red */ fill:red;" d="M0 0h10v10z"/>');
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('fill="red"');
  });

  it("rejects non-default source fitting before generating any target", async () => {
    linkIconifyTools(project);
    config({ targets: (["svg", "react", "svelte", "sprite"] as const).map((framework) => ({ framework, outDir: framework })) });
    const artwork = '<rect x="1" y="1" width="22" height="10" fill="red"/><path fill="blue" d="M1 1L8 1L8 6z"/>';
    source("mark.svg", artwork, 'width="24" height="24" preserveAspectRatio="none"', "0 0 24 12");
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringMatching(/mark\.svg.*non-default root preserveAspectRatio/));
    for (const target of ["svg", "react", "svelte", "sprite"]) expect(existsSync(join(project, target))).toBe(false);
    source("mark.svg", artwork, 'width="24" height="24" preserveAspectRatio="xMidYMid meet"', "0 0 24 12");
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('viewBox="0 0 24 12"');
    expect(read("svg/BrandMark.svg")).toContain(artwork);
    expect(await run("--check")).toBe(0);
  });

  it("uses currentColor throughout a single-color icon and preserves a gradient", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<path fill="#5368ff" stroke="#5368ff" d="M0 0h10v10z"/>');
    source("Line.svg", '<line stroke="#5368ff" x1="0" y1="0" x2="8" y2="8"/>'
      + '<line fill="#8c86ff" stroke="#5368ff" x1="1" y1="0" x2="9" y2="8"/>');
    source("Gradient.svg", '<defs><linearGradient id="paint"><stop offset="0"/><stop offset="1" stop-color="#5368ff"/></linearGradient></defs>'
      + '<path fill="url(#paint)" d="M0 0h10v10z"/><path fill="#5368ff" d="M1 1h8v8z"/>');
    config({ icons: ["brand:mark", "brand:line", "brand:gradient"], custom: { brand: { ...definition, monochrome: true } } });
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('fill="currentColor" stroke="currentColor"');
    expect(read("svg/BrandLine.svg").match(/stroke="currentColor"/g)).toHaveLength(2);
    expect(read("svg/BrandGradient.svg")).not.toContain("currentColor");
    expect(read("svg/BrandGradient.svg")).toContain('stop-color="#5368ff"');
  });

  it("only counts a group fill when a descendant can paint it", async () => {
    linkIconifyTools(project);
    const line = '<line stroke="#5368ff" x1="0" y1="0" x2="8" y2="8"/>';
    source("Mark.svg", `<g fill="#8c86ff">${line}</g>`);
    source("Mixed.svg", `<g fill="#8c86ff">${line}<rect width="5" height="5"/></g>`);
    const blackLine = line.replace("#5368ff", "#000");
    source("Inherited.svg", `<g fill="#8c86ff">${blackLine}<rect fill=" InHeRiT " width="5" height="5"/></g>`);
    config({ icons: ["brand:mark", "brand:mixed", "brand:inherited"], custom: { brand: { ...definition, monochrome: true } } });
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('stroke="currentColor"');
    expect(read("svg/BrandMixed.svg")).toContain('fill="#8c86ff"');
    expect(read("svg/BrandMixed.svg")).not.toContain("currentColor");
    expect(read("svg/BrandInherited.svg")).toContain('fill="#8c86ff"');
    expect(read("svg/BrandInherited.svg")).toContain('stroke="#000"');
    expect(read("svg/BrandInherited.svg")).not.toContain("currentColor");
  });

  it.each([
    ["script", '<script type="application/json">{}</script>', "", "unsupported element"],
    ["event attribute", "<circle/>", 'onload=""', "unsupported attribute"],
    ["external reference", '<use href="https://example.invalid/asset.svg#shape"/>', "", "local fragment"],
    ["image", '<image href="#shape"/>', "", "unsupported element"],
    ["an escaped CSS property", String.raw`<path style="f\69ll:red" d="M1 1L10 1L10 10z"/>`, "", "CSS escapes are unsupported"],
    ["the CSS all reset", '<path style="all:initial" d="M1 1L10 1L10 10z"/>', "", 'CSS "all" reset is unsupported'],
    ["inline CSS priority", '<path style="fill:red !important; fill:blue" d="M1 1L10 1L10 10z"/>', "", "CSS !important is unsupported"],
    ["inline CSS priority separated by a comment", '<path style="fill:red ! /* priority */ important; fill:blue" d="M1 1L10 1L10 10z"/>', "", "CSS !important is unsupported"],
    ["inline paint order", '<path fill="#f00" stroke="#00f" style="paint-order:stroke" d="M1 1L10 1L10 10z"/>', "", 'unsupported inline SVG property "paint-order" on <path>'],
    ["inline blend mode", '<path style="mix-blend-mode:multiply" d="M1 1L10 1L10 10z"/>', "", 'unsupported inline SVG property "mix-blend-mode" on <path>'],
    ["colour substitution", '<path style="fill:var(--example-color)" d="M1 1L10 1L10 10z"/>', "", "unsupported function var in fill"],
    ["prefixed geometry", '<draw:rect width="5" height="5"/>', 'xmlns:draw="http://www.w3.org/2000/svg"', "unsupported prefixed SVG element"],
  ])("refuses a source with %s before writing any targets", async (_kind, body, props, diagnostic) => {
    linkIconifyTools(project);
    source("Mark.svg", '<path d="M0 0h10v10z"/>');
    source("Unsafe.svg", body, props);
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining("Unsafe.svg"));
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining(diagnostic));
    expect(existsSync(join(project, "svg"))).toBe(false);
  });

  it.each([
    ...[".İcon", "g.wrap path.mark", ".mark, #other"].map((selector) => [selector, selector]),
    ["attribute selector", ".mark[fill]"],
    ["attribute selector containing a brace", '.mark[data-placeholder="{"]'],
    ["attribute selector with a comment and quoted brace", '.mark/* note */[data-placeholder="{"]'],
    ["pseudo-class", ".mark:hover"],
    ["functional pseudo-class", ":is(.mark, path)"],
    ["pseudo-element", ".mark::before"],
    ["child combinator", "g > .mark"],
    ["adjacent sibling combinator", "path + .mark"],
    ["general sibling combinator", "path ~ .mark"],
    ["column combinator", "path || .mark"],
    ["namespace selector", "svg|path"],
    ["universal selector", "*"],
    ["nesting selector", "&"],
    ["escaped selector", String.raw`.\6dark`],
    ["escaped brace in a selector", String.raw`.mark\{other`],
    ["comment within a selector", ".ma/**/rk"],
    ["empty selector list entry", ".mark,"],
    ["empty selector", " "],
  ])("refuses an embedded stylesheet with %s", async (_form, selector) => {
    linkIconifyTools(project);
    source("Mark.svg", `<style><![CDATA[${selector} { stroke: blue }]]></style><path id="shape" class="mark" fill="red" d="M1 1L10 1L10 10z"/>`);
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Mark\.svg.*embedded SVG stylesheets.*Inline the styles/));
    expect(existsSync(join(project, "svg"))).toBe(false);
  });

  it.each([
    ["nested rules", '<style>g { .mark { stroke: blue } }</style><g><path class="mark" d="M1 1L10 1L10 10z"/></g>', ""],
    ["an at-rule", '<style>@media (prefers-color-scheme: dark) { .mark { fill: white } }</style><circle class="mark"/>', ""],
    ["an invalid inline paint value", '<style>.mark { fill: red }</style><path class="mark" style="fill:rgb(0px,0,255)"/>', ""],
    ["an inline comment splitting a paint token", '<style>.mark { fill: red }</style><path class="mark" style="fill:r/**/ed"/>', ""],
    ["a CSS-wide keyword used as a paint fallback", '<style>.mark { fill: red }</style><path class="mark" style="fill:url(#paint) inherit"/>', ""],
    ["non-CSS whitespace in a paint fallback", '<style>.mark { fill: red }</style><path class="mark" style="fill:url(#paint)&#160;red"/>', ""],
    ["non-CSS whitespace in an inline paint property", '<style>.mark { fill: red }</style><path class="mark" style="fill&#160;:red"/>', ""],
    ["a non-ASCII paint keyword", '<style>.mark { fill: blue }</style><path class="mark" style="fill:blacK"/>', ""],
    ...["initial", "unset", "revert", "revert-layer"].map((keyword) => [
      "an overlapping inline " + keyword + " keyword",
      '<style>.mark { fill: red }</style><g fill="blue"><path class="mark" style="fill:' + keyword + '"/></g>',
      "",
    ]),
    ["a priority declaration", '<style>.mark { fill: red !important } path.mark { fill: blue }</style><path class="mark" d="M1 1L10 1L10 10z"/>', ""],
    ["a prefixed style element", '<draw:style>.mark { fill: blue }</draw:style>', 'xmlns:draw="http://www.w3.org/2000/svg"'],
  ])("refuses an unselected SVG with %s before writing either target", async (_form, body, props) => {
    linkIconifyTools(project);
    source("Mark.svg", '<path d="M0 0h10v10z"/>');
    source("Artwork.svg", body, props);
    config({
      targets: [{ framework: "svg", outDir: "svg" }, { framework: "react", outDir: "react" }],
    });
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Artwork\.svg.*embedded SVG stylesheets.*Inline the styles/));
    expect(existsSync(join(project, "svg"))).toBe(false);
    expect(existsSync(join(project, "react"))).toBe(false);
  });

  it("resolves stylesheet selectors against the original tree before applying paint", async () => {
    linkIconifyTools(project);
    source("Mark.svg", [
      '<style type="text/css"><![CDATA[.a.b { stroke: blue } .a { fill: red }',
      'path.a { stroke: green } path.a { stroke: teal } #last { fill: #abcdef } .-special { fill: navy }]]></style>',
      '<path class="a b" fill="yellow" d="M1 1h9v6z"/>',
      '<path class="a" d="M1 9h9v6z"/>',
      '<path class="a b mark&gt;part" style="fill:rgb(0 0 255 / 50%)" d="M1 17h9v6z"/>',
      '<path id="last" class="a" d="M1 25h9v6z"/>',
      '<circle fill="pink" cx="12" cy="12" r="2"/>',
      '<ellipse class="-special" cx="6" cy="6" rx="2" ry="1"/>',
      '<circle class="a" style="fill:hsl(120 50 50);opacity:/* dim */ .5; /* end */" cx="7" cy="7" r="1"/>',
      '<circle class="a" style="opacity:.5; /* before; fill */ fill:teal; /* after fill */" cx="8" cy="7" r="1"/>',
      '<defs><linearGradient id="paint"><stop stop-color="black"/></linearGradient></defs>',
      '<circle class="a" style="fill:url(#paint)red" cx="8" cy="8" r="1"/>',
      '<circle class="a" style="fill:r&#101;d" cx="9" cy="8" r="1"/>',
      "<circle class='a' style='fill:orange' cx='10' cy='8' r='1'/>",
      '<circle class="a" style="fill:&#9;red;opacity:.5;fill:&#9;purple" cx="11" cy="8" r="1"/>',
      '<circle class="a" style="fill:url( &quot;#paint&quot; ) red" cx="12" cy="8" r="1"/>',
    ].join(""));
    config({ targets: [
      { framework: "svg", outDir: "svg" },
      { framework: "react", outDir: "react" },
      { framework: "svelte", outDir: "svelte" },
      { framework: "sprite", outDir: "sprite" },
    ] });
    expect(await run()).toBe(0);
    for (const file of ["svg/BrandMark.svg", "react/BrandMark.tsx", "svelte/BrandMark.svelte", "sprite/sprite.svg"]) {
      const output = read(file).replaceAll(String.fromCharCode(92, 34), '"');
      const paints = [...output.matchAll(/<path\b([^>]+)>/g)].map(([, attributes]) => ({
        fill: /\bfill="([^"]+)"/.exec(attributes)?.[1],
        stroke: /\bstroke="([^"]+)"/.exec(attributes)?.[1],
      }));
      expect(paints, file).toEqual([
        { fill: "red", stroke: "blue" },
        { fill: "red", stroke: "teal" },
        { fill: "rgb(0 0 255 / 50%)", stroke: "blue" },
        { fill: "#abcdef", stroke: "teal" },
      ]);
      expect(output).toContain('fill="pink"');
      expect(output).toContain('fill="navy"');
      expect(output).toContain('fill="hsl(120 50 50)"');
      expect(output).toContain('fill="teal"');
      expect(output).toMatch(/fill="url\(#[^)]*\)red"/);
      expect(output).toMatch(/<circle\b(?=[^>]*\bcx="9")(?=[^>]*\bfill="red")/);
      expect(output).toMatch(/<circle\b(?=[^>]*\bcx="10")(?=[^>]*\bfill="orange")/);
      expect(output).toMatch(/<circle\b(?=[^>]*\bcx="11")(?=[^>]*\bfill="purple")(?=[^>]*\bopacity="\.5")/);
      expect(output).toMatch(/<circle\b(?=[^>]*\bcx="12")(?=[^>]*\bfill="url\([^)]*#)/);
      expect(output).not.toContain('<style');
    }
  });

  it("imports colours declared as inline styles", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<path paint-order="stroke" style="fill:blue;stroke:red" d="M1 1L10 1L10 10z"/>');
    config();
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('fill="blue"');
    expect(read("svg/BrandMark.svg")).toContain('stroke="red"');
    expect(read("svg/BrandMark.svg")).toContain('paint-order="stroke"');
  });

  const maskBody = (paint = "") => `<mask id="stencil"><rect width="12" height="12"${paint}/></mask>`
    + '<path mask="url(#stencil)" fill="red" d="M1 1L10 1L10 10z"/>';

  it.each(['fill="white"', 'style="fill:white"'])("refuses a direct mask inheriting root %s before writing", async (rootPaint) => {
    linkIconifyTools(project);
    source("Mark.svg", maskBody(), rootPaint);
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Mark\.svg.*root SVG paint.*<mask>.*Put the paint on the affected SVG elements/));
    expect(existsSync(join(project, "svg"))).toBe(false);
  });

  it.each([
    ["paint-order", 'paint-order="stroke"'],
    ["transform-origin", 'transform="rotate(90)" transform-origin="6 8"'],
  ])("refuses %s that cleanup would discard from the root", async (property, attrs) => {
    linkIconifyTools(project);
    source("Mark.svg", '<path fill="red" stroke="blue" stroke-width="2" d="M1 1L10 1L10 10z"/>', attrs);
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining(`unsupported root SVG attribute "${property}"`));
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Mark\.svg.*Put presentation attributes on the affected SVG elements/));
    expect(existsSync(join(project, "svg"))).toBe(false);
  });

  it("refuses inherited root colour in a direct gradient", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<linearGradient id="paint"><stop stop-color="currentColor"/></linearGradient>'
      + '<path fill="url(#paint)" d="M1 1L10 1L10 10z"/>', 'color="red"');
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Mark\.svg.*root SVG paint.*<linearGradient>/));
    expect(existsSync(join(project, "svg"))).toBe(false);
  });

  it("preserves the explicit paint of a direct mask", async () => {
    linkIconifyTools(project);
    source("Mark.svg", maskBody(' fill="white"'));
    config();
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('<mask id="iconfn-BrandMark-1"><rect width="12" height="12" fill="white"/>');
    expect(read("svg/BrandMark.svg")).toContain('mask="url(#iconfn-BrandMark-1)" fill="red"');
  });

  it("keeps root paint when all artwork stays within the generated wrapper", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<path d="M1 1L10 1L10 10z"/>', 'style="fill:red" width="12" height="16" role="img" aria-label="Test mark"');
    config();
    expect(await run()).toBe(0);
    expect(read("svg/BrandMark.svg")).toContain('<g fill="red"><path');
  });

  it("reports the original filename when Iconify rejects a source", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<path d="M0 0h10v10z"/>', "", "wrong-box");
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Cannot import custom SVG.*Mark\.svg.*bad viewBox/));
    expect(existsSync(join(project, "svg"))).toBe(false);
  });

  it("reports a rename for a filename outside the icon name grammar", async () => {
    linkIconifyTools(project);
    source("Brand Logo.svg", '<path d="M0 0h10v10z"/>');
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining('"Brand Logo.svg". Rename it to "brand-logo.svg"'));
  });

  it("refuses a custom set shadowing an installed Iconify package", async () => {
    fixtureSet(project, "lucide", "ISC", { icons: {} });
    config({ custom: { lucide: definition } });
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining("would shadow installed package @iconify-json/lucide"));
  });

  it("refuses a custom set shadowing a set inside the aggregate Iconify package", async () => {
    aggregateFixtureSet(project, "brand", { icons: { mark: { body: "<circle/>" } } });
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining("would shadow installed package @iconify/json"));
  });

  it.each(["svg", "react", "svelte"] as const)("protects custom inputs from the %s output target", async (framework) => {
    linkIconifyTools(project);
    const sourceName = join(icons, "Mark.svg");
    const original = `<!-- ${generatedBy}\n-->\n<svg viewBox="0 0 12 16"><path d="M0 0h10v10z"/></svg>`;
    writeFileSync(sourceName, original);
    config({ targets: [{ framework, outDir: "./icons" }] });
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining("shares its source directory with an output target"));
    expect(readFileSync(sourceName, "utf8")).toBe(original);
  });

  it("records an opaque local LicenseRef containing NC without interpreting the identifier", async () => {
    linkIconifyTools(project);
    source("Mark.svg", '<path d="M0 0h10v10z"/>');
    const license = "LicenseRef-NC-ExampleBrand";
    config({ custom: { brand: { ...definition, license } } });
    expect(await run()).toBe(0);
    expect(JSON.parse(read("svg/iconfn-licenses.json")).icons[0]).toMatchObject({ spdx: license, attributionRequired: true });
  });

  it("requires the optional tooling only for custom sets", async () => {
    fixtureSet(project, "fixture", "MIT", { icons: { mark: { body: "<circle/>" } } });
    config({ icons: ["fixture:mark"], custom: {} });
    expect(await run()).toBe(0);
    config();
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining("need @iconify/tools"));
  });

  it("refuses a custom directory symlink to a location outside the config directory", async () => {
    linkIconifyTools(project);
    const outside = mkdtempSync(join(tmpdir(), "iconfn-custom-outside-"));
    try {
      symlinkSync(outside, join(project, "outside"), "junction");
      config({ custom: { brand: { ...definition, dir: "outside" } } });
      expect(await run()).toBe(2);
      expect(io.error).toHaveBeenCalledWith(expect.stringContaining("must stay inside the config directory"));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.each([undefined, "CC-BY-NC-4.0", "Example-Unknown"])("refuses an undeclared or disallowed license (%s)", async (license) => {
    linkIconifyTools(project);
    source("Mark.svg", '<path d="M0 0h10v10z"/>');
    const invalid = { ...definition, license } as typeof definition;
    config({ custom: { brand: invalid } });
    expect(await run()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/license|License/));
    expect(existsSync(join(project, "svg"))).toBe(false);
  });
});
