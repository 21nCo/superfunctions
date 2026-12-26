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

  // A known limit, documented under "Component size and stroke".
  it.each([
    ["a group that holds a use", definitions],
    ["another use", `<defs>${path}<use id="g" href="#p"/></defs>${reference}`],
    ["a group that holds the path", `<defs><g id="g">${path}</g></defs>${reference}`],
    ["a symbol", `<defs><symbol id="g">${path}</symbol></defs>${reference}`],
  ])("are absent from both bodies beside a second inheriting path, through %s", (_name, artwork) => {
    expect(prepare(artwork + inheriting).component.tokenStroke).toBe(true);
    for (const result of Object.values(prepare(artwork + inheriting + inheriting))) {
      expect(result.tokenStroke).toBe(false);
      expect(result.scopedStroke).toBe(false);
      expect(result.body).toContain('stroke="currentColor" stroke-width="2"/>');
      expect(result.body).not.toMatch(/--iconfn|--uifn/);
    }
  });
});
