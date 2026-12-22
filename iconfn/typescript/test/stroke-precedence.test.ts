import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareIconBody } from "../src/generate/body.js";
import {
  callerWidths, generateStrokeArtwork, renderStrokeArtwork, strokeArtwork, type StrokeArtwork, type StrokeRendering,
} from "./fixtures/stroke-precedence.js";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new (source: string) => { window: Window } };
const token = "var(--uifn-icon-stroke-strong, 2.25)";
// The two bodies from the original revealed-stroke fixtures.
const revealedFixtures = {
  RevealedMark: '<path display="none" stroke="currentColor"/><path stroke="red" stroke-width="6"/>',
  RevealedBoth: '<path stroke="currentColor"/><path stroke="red" stroke-width="6"/><path display="none" stroke="currentColor"/>',
};
let project: string;

beforeAll(async () => {
  project = mkdtempSync(join(tmpdir(), "iconfn-stroke-precedence-"));
  await generateStrokeArtwork(project, { ...strokeArtwork, ...revealedFixtures });
});
afterAll(() => rmSync(project, { recursive: true, force: true }));

function declaration(element: Element, name: string): string | undefined {
  const values = (element.getAttribute("style") ?? "").split(";").map((entry) => entry.split(/:(.*)/s))
    .filter(([property]) => property.trim() === name);
  return values.at(-1)?.[1].replace("!important", "").trim();
}

/** Resolve private properties and inheritance, which jsdom leaves uncomputed. */
function strokeWidth(element: Element): string {
  const svg = element.closest("svg")!;
  const ancestors: Element[] = [];
  for (let current: Element | null = element; current && ancestors.at(-1) !== svg; current = current.parentElement) ancestors.push(current);
  if (element.localName === "use") ancestors.unshift(svg.querySelector(element.getAttribute("href")!)!);
  const rules = svg.querySelector("style")?.textContent ?? "";

  function substitute(value: string, index: number, layered?: string): string | undefined {
    if (value === "revert-layer") return layered;
    const match = /^var\((--iconfn-[\w-]+)(?:, (.*))?\)$/.exec(value);
    if (!match) return value;
    for (let owner = index; owner < ancestors.length; owner++) {
      const property = declaration(ancestors[owner], match[1]);
      if (property === "initial") break;
      const resolved = property && substitute(property, owner);
      if (resolved) return resolved;
      if (property) break;
    }
    return match[2] === undefined ? undefined : substitute(match[2], index, layered);
  }

  for (const [index, current] of ancestors.entries()) {
    const marker = current.getAttribute("data-iconfn-stroke");
    const rule = marker && rules.split(`[data-iconfn-stroke="${marker}"]{stroke-width:`)[1]?.split("}")[0];
    const attribute = current.getAttribute("stroke-width") ?? undefined;
    const value = declaration(current, "stroke-width") ?? rule ?? attribute;
    const resolved = value && substitute(value, index, attribute);
    if (resolved && resolved !== "inherit") return resolved;
  }
  return "1";
}

describe.each(["react", "svelte"] as const)("%s stroke width precedence", (framework) => {
  let renderings: StrokeRendering[];
  beforeAll(() => { renderings = renderStrokeArtwork(project, framework); });

  it.each((Object.keys(strokeArtwork) as StrokeArtwork[]).flatMap((name) => callerWidths.map((width) => ({ name, width }))))(
    "resolves $name with the caller width $width", ({ name, width }) => {
      const { markup } = renderings.find((entry) => entry.name === name && entry.width === width)!;
      const { document } = new JSDOM(markup).window;
      const widths = Array.from(document.querySelectorAll("svg [class]"), (element) => [element.getAttribute("class"), strokeWidth(element)]);
      const expected = { inherited: width === undefined ? token : String(width), literal: token, fixed: "6" };
      expect(widths.length).toBeGreaterThan(1);
      expect(widths).toEqual(widths.map(([kind]) => [kind, expected[kind as keyof typeof expected]]));
    },
  );

  it("keeps the artwork unchanged when only the caller width changes", () => {
    for (const name of Object.keys(strokeArtwork)) {
      const bodies = renderings.filter((entry) => entry.name === name)
        .map(({ markup }) => markup.slice(markup.indexOf(">", markup.indexOf("<svg"))).replace(/iconfn[-_]\w+?[-_][^"#)]*[-_](?=\d)/g, ""));
      expect(new Set(bodies).size).toBe(1);
    }
  });
});

describe("direct body preparation", () => {
  const options = { strokeTokens: true, secondaryColor: true };
  const source = (name: string, framework: string, extension: string) =>
    readFileSync(join(project, framework, `${name}.${extension}`), "utf8");

  it.each(Object.entries({ ...strokeArtwork, ...revealedFixtures }))("matches the generated components for %s", (name, body) => {
    const component = prepareIconBody(body, "fixture:icon", name, { ...options, stableComponentStrokes: true });
    const parts = [component.instanceParts];
    if (!component.tokenStroke) {
      parts.push(prepareIconBody(body, "fixture:icon", name, { ...options, revealDefinitionWidths: true }).instanceParts);
    }
    for (const instanceParts of parts) {
      const contents = JSON.stringify(instanceParts.length > 1 ? instanceParts : instanceParts[0]);
      expect(source(name, "react", "tsx")).toContain(contents);
      expect(source(name, "svelte", "svelte")).toContain(contents);
    }
  });

  it("uses the generated body by default when visible strokes already have tokens", () => {
    const { body, scopedStroke } = prepareIconBody(revealedFixtures.RevealedBoth, "fixture:icon", "RevealedBoth", options);
    expect(scopedStroke).toBe(false);
    expect(source("RevealedBoth", "react", "tsx")).toContain(JSON.stringify(body));
    expect(source("RevealedBoth", "svelte", "svelte")).toContain(JSON.stringify(body));
  });

  it("keeps a literal definition width when a visible fixed-colour copy shares it", () => {
    const body = '<defs><path id="shared" stroke-width="2"/></defs>'
      + '<use href="#shared" display="none" stroke="currentColor"/><use href="#shared" stroke="red"/>'
      + '<path display="none" stroke="currentColor"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "Shared", { ...options, revealDefinitionWidths: true });
    expect(prepared.scopedStroke).toBe(true);
    expect(prepared.body).toContain('<path id="iconfn-Shared-1" stroke-width="2"/>');
  });
});
