import { describe, expect, it } from "vitest";
import { prepareIconBody } from "../src/generate/body.js";

const definitions = '<defs><path id="p" stroke="currentColor" stroke-width="2"/><g id="g"><use href="#p"/></g></defs>'
  + '<use href="#g" display="none"/>';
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
  it("are absent from both bodies beside a second inheriting path", () => {
    for (const result of Object.values(prepare(definitions + inheriting + inheriting))) {
      expect(result.tokenStroke).toBe(false);
      expect(result.scopedStroke).toBe(false);
      expect(result.body).toContain('stroke="currentColor" stroke-width="2"/>');
      expect(result.body).not.toMatch(/--iconfn|--uifn/);
    }
  });
});
