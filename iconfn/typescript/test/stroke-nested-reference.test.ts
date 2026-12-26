import { describe, expect, it } from "vitest";
import { prepareIconBody } from "../src/generate/body.js";

const path = '<path id="p" stroke="currentColor" stroke-width="2"/>';
const reference = '<use href="#g" display="none"/>';
const definitions = `<defs>${path}<g id="g"><use href="#p"/></g></defs>${reference}`;
const inheriting = '<path display="none" stroke="currentColor"/>';

// The options `generate()` passes for a standalone component body and for its fallback.
const options = { strokeTokens: true, secondaryColor: true };
const prepare = (body: string) => ({
  component: prepareIconBody(body, "fixture:icon", "FixtureIcon", {
    ...options, scopeRevealedStrokes: false, stableComponentStrokes: true,
  }),
  fallback: prepareIconBody(body, "fixture:icon", "FixtureIcon", { ...options, revealDefinitionWidths: true }),
});

function expectNoToken(artwork: string) {
  for (const result of Object.values(prepare(artwork))) {
    expect(result.tokenStroke).toBe(false);
    expect(result.scopedStroke).toBe(false);
    expect(result.body).toContain('stroke="currentColor" stroke-width="2"');
    expect(result.body).not.toMatch(/--iconfn|--uifn/);
  }
}

describe("stroke tokens for a nested use copy", () => {
  it("reach the copy beside one inheriting path", () => {
    const { component } = prepare(definitions + inheriting);

    expect(component.scopedStroke).toBe(true);
    expect(component.body).toContain(
      'stroke="currentColor" stroke-width="var(--iconfn-use-stroke-width-1, 2)"/>',
    );
    expect(component.body).toContain('<use href="#iconfn-FixtureIcon-2" display="none" style="'
      + '--iconfn-use-stroke-width-1:var(--iconfn-use-scope-2);'
      + '--iconfn-use-scope-2:var(--iconfn-inherited-stroke-width)"/>');
    expect(component.rootWidth?.source).toBe("--iconfn-inherited-stroke-width");
  });

  // Known limits, documented under "Component size and stroke".
  it.each([
    ["a group that holds a use", definitions],
    ["another use", `<defs>${path}<use id="g" href="#p"/></defs>${reference}`],
    ["a group that holds the path", `<defs><g id="g">${path}</g></defs>${reference}`],
    ["a symbol", `<defs><symbol id="g">${path}</symbol></defs>${reference}`],
  ])("are absent from both bodies beside a second inheriting path, through %s", (_name, artwork) => {
    expect(prepare(artwork + inheriting).component.tokenStroke).toBe(true);
    expectNoToken(artwork + inheriting + inheriting);
  });

  const shared = definitions.replace("<defs>", '<defs><path id="q" stroke="red"/>');
  it.each([
    ["fixed-colour shapes", definitions, '<path stroke="red"/>'],
    ["use copies of one shape", shared, '<use href="#q"/>'],
    ["hidden use copies of one shape", shared, '<use href="#q" display="none"/>'],
  ])("reach the copy beside one and are absent beside two %s", (_name, artwork, inheritor) => {
    expect(prepare(artwork + inheritor).component.scopedStroke).toBe(true);
    expectNoToken(artwork + inheritor + inheritor);
  });

  it.each([
    ["shapes in a mask", definitions + '<mask id="m"><path stroke="white"/><path stroke="black"/></mask>'],
    ["shapes in a clip path", definitions + '<clipPath id="c"><path stroke="red"/><path stroke="red"/></clipPath>'],
    ["unused definitions", definitions.replace("<defs>", '<defs><path stroke="red"/><path stroke="red"/>')],
  ])("do not count inherited widths of %s", (_name, artwork) => {
    expect(prepare(artwork).component.scopedStroke).toBe(true);
  });

  it.each([
    ["a displayed path", definitions + inheriting + inheriting + '<path stroke="currentColor"/>'],
    ["a use of an ID outside the SVG", definitions + inheriting + inheriting + '<use href="#host" stroke="currentColor"/>'],
    ["a copy hidden only by visibility", definitions.replace('display="none"', 'visibility="hidden"') + inheriting + inheriting],
    ["a copy hidden only by opacity", definitions.replace('display="none"', 'opacity="0"') + inheriting + inheriting],
    ["a copy hidden only by host CSS", definitions.replace('display="none"', 'class="hidden"') + inheriting + inheriting],
  ])("reach the copy beside two inheriting paths with %s", (_name, artwork) => {
    expect(prepare(artwork).component.body).toContain('stroke-width="var(--iconfn-stroke-width, 2)"/>');
  });
});

describe("stroke tokens for a direct use copy beside two inheriting paths", () => {
  const direct = (extra = "") => `<defs>${path}${extra}</defs><use href="#p" display="none"/>${inheriting}${inheriting}`;

  it("reach the fallback body", () => {
    expect(prepare(direct()).fallback.scopedStroke).toBe(true);
  });

  it.each([
    ["a mask", direct('<mask id="m"><path/></mask>')],
    ["a clip path", direct('<clipPath id="c"><path/></clipPath>')],
    ["a gradient", direct('<linearGradient id="l"/>')],
    ["a symbol", direct('<symbol id="s"><path/></symbol>')],
    ["a group in defs", direct("<g><path/></g>")],
    ["a mask outside defs", direct() + '<mask id="m"><path/></mask>'],
    ["a use of a shape outside defs", `${path.replace("/>", ' display="none"/>')}<use href="#p" display="none"/>${inheriting}${inheriting}`],
  ])("are absent from both bodies with %s", (_name, artwork) => {
    expectNoToken(artwork);
  });
});
