import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareIconBody } from "../src/generate/body.js";
import {
  callerWidths, generateStrokeArtwork, renderStrokeArtwork, strokeArtwork, type StrokeArtwork, type StrokeRendering,
} from "./fixtures/stroke-precedence.js";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (source: string) => { window: Window } };
const { assertStrokeWidths } = require("./fixtures/stroke-widths.cjs") as {
  assertStrokeWidths(svg: Element, callerWidth: StrokeRendering["width"], name: string): void;
};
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

describe.each(["react", "svelte"] as const)("%s stroke width precedence", (framework) => {
  let renderings: StrokeRendering[];
  beforeAll(() => { renderings = renderStrokeArtwork(project, framework); });

  it.each((Object.keys(strokeArtwork) as StrokeArtwork[]).flatMap((name) => callerWidths.map((width) => ({ name, width }))))(
    "resolves $name with the caller width $width", ({ name, width }) => {
      const { markup } = renderings.find((entry) => entry.name === name && entry.width === width)!;
      const { document } = new JSDOM(markup).window;
      assertStrokeWidths(document.querySelector("svg")!, width, name);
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

  it("scopes a shared literal definition width to its currentColor copy", () => {
    const body = '<defs><path id="shared" stroke-width="2"/></defs>'
      + '<use href="#shared" display="none" stroke="currentColor"/><use href="#shared" stroke="red"/>'
      + '<path display="none" stroke="currentColor"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "Shared", { ...options, revealDefinitionWidths: true });
    expect(prepared.scopedStroke).toBe(true);
    expect(prepared.body).toContain('<path id="iconfn-Shared-1" stroke-width="var(--iconfn-definition-stroke-width, 2)"/>');
    expect(prepared.body).toContain('stroke="currentColor" style="--iconfn-definition-stroke-width:var(--iconfn-stroke-width)"/>');
    expect(prepared.body).toContain('<use href="#iconfn-Shared-1" stroke="red"/>');
  });
});
