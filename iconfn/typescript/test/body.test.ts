import { describe, expect, it } from "vitest";
import { prepareIconBody } from "../src/generate/body.js";
import { revealedStrokeTargets, type StrokeElement } from "../src/generate/stroke.js";

const prepare = (body: string) => prepareIconBody(body, "fixture:icon", "FixtureIcon").body;

describe("prepareIconBody", () => {
  it.each([
    "<g/>", "<path/>", "<circle/>", "<ellipse/>", "<line/>", "<polyline/>", "<polygon/>", "<rect/>",
    "<defs/>", "<clipPath/>", "<mask/>", "<linearGradient/>", "<radialGradient/>", "<stop/>",
    '<use href="#shape"/>', '<use xlink:href="#shape"/>', "<symbol/>", "<title/>", "<desc/>",
    '<animate attributeName="opacity"/>', '<animateTransform attributeName="transform"/>', '<set attributeName="fill"/>',
  ])("accepts %s", (body) => {
    expect(prepare(body)).toBe(body);
  });

  it.each([
    "<script/>", "<foreignObject/>", "<image/>", "<iframe/>", '<path onload="example"/>',
    '<use href="https://example.com/icon"/>', '<use xlink:href="https://example.com/icon"/>',
    '<path fill="url(https://example.com/icon)"/>', '<path style="fill:url(https://example.com/icon)"/>',
    '<path fill="url(\u00a0#shape)"/>',
    '<animate attributeName="href" to="#shape"/>', '<set attributeName="style" to="fill:red"/>',
    '<g xmlns="https://example.com/namespace"/>', "<path><g></path>", "<?example unsupported?>", "<!DOCTYPE svg>",
  ])("rejects %s and names the icon", (body) => {
    expect(() => prepare(body)).toThrow("Unsafe SVG body for fixture:icon");
  });

  it("deterministically namespaces IDs and SVG fragment references", () => {
    const body = '<defs><path id="shape"/></defs><use href="#shape" style="fill:url(#shape)"/>';
    const expected = '<defs><path id="iconfn-FixtureIcon-1"/></defs>'
      + '<use href="#iconfn-FixtureIcon-1" style="fill:url(#iconfn-FixtureIcon-1)"/>';
    expect(prepare(body)).toBe(expected);
    expect(prepare(body)).toBe(expected);
  });

  it("rewrites SMIL timing references without treating repeat as a CSS function", () => {
    const body = '<animate id="first" attributeName="opacity"/><animate attributeName="opacity" begin="first.repeat(2)"/>';
    expect(prepare(body)).toBe('<animate id="iconfn-FixtureIcon-1" attributeName="opacity"/>'
      + '<animate attributeName="opacity" begin="iconfn-FixtureIcon-1.repeat(2)"/>');
  });

  it("preserves external-to-the-icon fragments in standalone SVG and isolates them for sprites", () => {
    const body = '<defs><path id="shape"/></defs><use href="#shape"/><use href="#host" fill="url(#host-paint)"/>';
    const known = '<defs><path id="iconfn-FixtureIcon-1"/></defs><use href="#iconfn-FixtureIcon-1"/>';
    expect(prepare(body)).toBe(known + '<use href="#host" fill="url(#host-paint)"/>');
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { namespaceMissingReferences: true }).body)
      .toBe(known + '<use href="#iconfn-FixtureIcon-missing-host" fill="url(#iconfn-FixtureIcon-missing-host-paint)"/>');
  });

  it.each([
    ['stroke="currentColor" stroke-width="2"', 'stroke="currentColor" stroke-width="var(--iconfn-stroke-width, 2)"'],
    ['stroke="url(#paint) currentColor" stroke-width="2"',
      'stroke="url(#paint) currentColor" stroke-width="var(--iconfn-stroke-width, 2)"'],
    ['style="stroke:url(#paint) currentColor;stroke-width:2"',
      'style="stroke:url(#paint) currentColor;stroke-width:var(--iconfn-stroke-width, 2)"'],
    ['style="fill:none;stroke: CURRENTCOLOR; stroke-width: 2px !important"',
      'style="fill:none;stroke: CURRENTCOLOR;stroke-width: var(--iconfn-stroke-width, 2px) !important"'],
  ])("gives authored stroke widths a token fallback in component bodies", (source, expected) => {
    const markup = `<path ${source}/>`;
    expect(prepare(markup)).toBe(markup);
    expect(prepareIconBody(markup, "fixture:icon", "FixtureIcon", { strokeTokens: true })).toMatchObject({
      tokenStroke: true, body: `<path ${expected}/>`,
    });
  });

  it.each([
    '<path stroke="red" stroke-width="2"/>',
    '<path stroke="currentColor" style="stroke:red" stroke-width="2"/>',
    '<g stroke="currentColor"><path style="stroke:red !important; stroke:currentColor" stroke-width="2"/></g><line/>',
    '<defs><path id="shape" stroke="red" stroke-width="2"/></defs><use href="#shape" stroke="currentColor"/>',
    '<defs><path stroke="currentColor"/></defs><path stroke="red" stroke-width="2"/>',
    '<use display="none" href="#host-shape" stroke="currentColor"/><path stroke="red" stroke-width="6"/>',
    '<path style="display:none !important; display:inline" stroke="currentColor"/><path stroke="red" stroke-width="2"/>',
    '<path class="revealed" style="display:none !important" stroke="currentColor"/><path stroke="red" stroke-width="6"/>',
    '<defs><g id="shape"><path display="none" stroke="currentColor"/><path stroke="red"/></g></defs><use href="#shape"/>',
    '<g display="none" stroke-width="calc(1px + 2px)"><path stroke="currentColor"/><path stroke="currentColor" stroke-width="inherit"/></g>',
    '<defs><linearGradient id="paint"><stop stop-color="red"/></linearGradient></defs><path stroke="url(#paint) currentColor"/>',
  ])("keeps fixed-color stroke bodies independent of stroke tokens: %s", (body) => {
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true })).toMatchObject({
      tokenStroke: false, body: prepare(body),
    });
  });

  it("detects currentColor inherited from a group", () => {
    const body = '<g style="stroke:currentColor !important; stroke:red"><path stroke="inherit" stroke-width="2"/></g>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.tokenStroke).toBe(true);
    expect(prepared.body).toContain('stroke-width="var(--iconfn-stroke-width, 2)"');
  });

  it.each([
    ['display="none" style="display:bogus"', false],
    ['style="display:none;display:bogus"', false],
    ['display="none" style="display:inline"', true],
    ['display="none" style="display:-webkit-flex"', true],
    ["display=\"none\" style=\"display:grid-lanes\"", true],
    ['style="display:none !important;display:inline"', false],
    ['style="display:none;display:inline !important"', true],
    ['display="none" style="display:bogus !important;display:inline"', true],
  ])("checks valid values before applying the display cascade: %s", (display, tokenStroke) => {
    const body = '<path ' + display + ' stroke="currentColor"/><path stroke="red" stroke-width="6"/>';
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", {
      strokeTokens: true, namespaceMissingReferences: true,
    }).tokenStroke).toBe(tokenStroke);
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon").body).toBe(body);
  });

  it("scopes widths to revealed currentColor paths and leaves expression and fixed-paint siblings alone", () => {
    const body = '<g display="none" stroke="currentColor"><path/><path stroke-width="-0"/>'
      + '<path style="display:none !important"/></g>'
      + '<path stroke="red"/><path stroke="red" stroke-width="6"/>'
      + '<g display="none" stroke-width="calc(1px + 2px)" stroke="currentColor">'
      + '<path style="stroke-width:bogus"/><path style="stroke-width:inherit"/><path style="stroke-width:4px"/></g>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.scopedStroke).toBe(true);
    expect(prepared.body).toContain('<path stroke-width="var(--iconfn-inherited-stroke-width, inherit)"/>');
    expect(prepared.body).toContain('<path stroke-width="var(--iconfn-stroke-width, -0)"/>');
    expect(prepared.body).toContain('<path style="display:none !important"/>');
    expect(prepared.body).toContain('<path stroke="red"/><path stroke="red" stroke-width="6"/>');
    expect(prepared.body).toContain('<path style="stroke-width:bogus"/><path style="stroke-width:inherit"/>');
    expect(prepared.body).toContain('<path style="stroke-width:var(--iconfn-stroke-width, 4px)"/>');
  });

  it("lets a display animation reveal a tokenized standalone path", () => {
    const body = '<path display="none" stroke="currentColor" stroke-width="2"><set attributeName="display" to="inline"/></path>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.body).toContain('stroke-width="var(--iconfn-stroke-width, 2)"');
    expect(prepared.body).toContain('<set attributeName="display" to="inline"/>');
  });

  it("adds a token to a hidden local use without changing its shared definition or fixed copy", () => {
    const body = '<defs><path id="shared"/><path id="fixed" stroke="currentColor" stroke-width="6"/></defs>'
      + '<use href="#shared" display="none" stroke="currentColor"/><use href="#shared" stroke="red"/>'
      + '<use href="#fixed" display="none"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.body).toBe('<defs><path id="iconfn-FixtureIcon-1"/><path id="iconfn-FixtureIcon-2" stroke="currentColor" stroke-width="6"/></defs>'
      + '<use href="#iconfn-FixtureIcon-1" display="none" stroke="currentColor" stroke-width="var(--iconfn-inherited-stroke-width, inherit)"/>'
      + '<use href="#iconfn-FixtureIcon-1" stroke="red"/><use href="#iconfn-FixtureIcon-2" display="none"/>');
  });

  it("applies a token to a local use revealed by its display animation", () => {
    const body = '<defs><path id="shared" stroke="currentColor"/></defs>'
      + '<use href="#shared" display="none"><set attributeName="display" to="inline"/></use>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.scopedStroke).toBe(true);
    expect(prepared.body).toContain('display="none" stroke-width="var(--iconfn-inherited-stroke-width, inherit)"');
  });

  it("uses the reveal token for hidden geometry inside a visible use", () => {
    const body = '<defs><g id="shape"><path display="none" stroke="currentColor" stroke-width="2"/></g></defs>'
      + '<use href="#shape"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true, stableComponentStrokes: true });
    expect(prepared.scopedStroke).toBe(true);
    expect(prepared.visibleScopedStroke).toBeUndefined();
    expect(prepared.body).toMatch(/--iconfn-use-scope-\d+:var\(--iconfn-inherited-stroke-width\)/);
    expect(prepared.body).not.toContain("var(--iconfn-stroke-width)");
  });

  it("keeps masked visible strokes eligible when another reference scopes the artwork", () => {
    const body = '<defs><mask id="mask"><rect/></mask><g id="shape"><path/></g></defs>'
      + '<path mask="url(#mask)" stroke="currentColor" stroke-width="2"/><use href="#shape" stroke="currentColor"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true, stableComponentStrokes: true });
    expect(prepared.visibleScopedStroke).toBe(true);
    expect(prepared.body).toContain('mask="url(#iconfn-FixtureIcon-1)" stroke="currentColor" stroke-width="var(--iconfn-stroke-width, 2)"');
  });

  it.each([
    '<defs><path id="leaf"/><g id="copy"><use href="#leaf"/></g></defs><use href="#copy" display="none"/>',
    '<defs><path id="leaf"/><mask id="mask"><use href="#leaf" stroke="white"/></mask></defs>',
    '<g style="display:none !important"><mask id="mask"><path stroke="currentColor"/></mask></g><path mask="url(#mask)"/>',
    '<defs><path id="leaf" stroke="currentColor" stroke-width="2"/></defs><use href="#leaf" display="none"/>',
    '<path stroke="currentColor" stroke-width="2" style="stroke-width:calc(bogus) !important"/>',
    '<path stroke="currentColor" style="stroke-width:revert-layer"/>',
    '<g id="group"><path stroke="currentColor" stroke-width="3"/></g><g style="display:none !important"><use href="#group"/></g>',
    '<defs><path id="leaf" mask="url(#host-mask)"/></defs><use href="#leaf" display="none" stroke="currentColor"/>',
    '<defs><path id="leaf"/></defs><use href="#leaf" display="none"><set href="#host-shape" attributeName="display" to="inline"/></use>',
    '<defs><path id="leaf" stroke-width="6"/></defs><use href="#leaf" stroke="red"/>',
    '<path stroke="red" stroke-width="2"><set attributeName="stroke" to="currentColor"/></path>',
    '<path stroke="currentColor" stroke-width="6" style="stroke:bogus !important"/>',
    '<path stroke="currentColor" stroke-width="6" style="stroke:blacK !important"/>',
    '<path stroke="currentColor" stroke-width="6" style="stroke:&#160;red !important"/>',
    '<path stroke="currentColor" stroke-width="6" style=\'fill:";stroke:red;fill:"\'/>',
    '<path stroke="currentColor" stroke-width="6" style="fill:rgb(calc(1);stroke:red;fill:0)"/>',
  ])("keeps the existing stroke mode for complex references in %s", (references) => {
    const body = references + '<path stroke="currentColor" stroke-width="4"/><path stroke="currentColor" display="none"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.scopedStroke).toBe(false);
    expect(prepared.body).toContain('stroke-width="var(--iconfn-stroke-width, 4)"');
    expect(prepared.body).toContain('<path stroke="currentColor" display="none"/>');
  });

  it("keeps the existing cascade when a referenced definition has a complex width", () => {
    const body = '<defs><path id="leaf" stroke-width="calc(2px * 3)"/></defs><use href="#leaf" stroke="red"/>'
      + '<path display="none" stroke="currentColor"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.scopedStroke).toBe(false);
    expect(prepared.tokenStroke).toBe(false);
    expect(prepared.body).toContain('<path display="none" stroke="currentColor"/>');
  });

  it("reads a reusable definition once for many visible and hidden uses", () => {
    let reads = 0;
    const shared: StrokeElement = {
      element: "path",
      get attributes(): Array<[string, string]> {
        reads++;
        return [["id", "shared"]];
      },
    };
    const roots: StrokeElement[] = [{ element: "defs", attributes: [], children: [shared] }];
    for (let index = 0; index < 60; index++) roots.push({
      element: "g",
      attributes: [["display", index % 2 ? "none" : "inline"]],
      children: [{ element: "use", attributes: [["href", "#shared"], ["stroke", "currentColor"]] }],
    });
    const targets = revealedStrokeTargets(roots, new Map([["shared", shared]]), /url\(#([^)]+)\)/g);
    expect(targets?.size).toBe(60);
    expect(reads).toBeLessThan(12);
  });

  it("detects an inherited currentColor stroke in a referenced symbol", () => {
    const body = '<defs><symbol id="shape"><path stroke-width="2"/></symbol></defs><use href="#shape" stroke="currentColor"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.tokenStroke).toBe(true);
    expect(prepared.body).toContain('stroke-width="var(--iconfn-stroke-width, 2)"');
  });

  it.each(["2dvw", "1cqw", "1.25rch", "2px"])("applies stroke tokens with a %s fallback", (width) => {
    const body = `<path stroke="currentColor" stroke-width="${width}" style="stroke:12px"/>`;
    expect(prepare(body)).toBe(body);
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true })).toMatchObject({
      body: body.replace(`stroke-width="${width}"`, `stroke-width="var(--iconfn-stroke-width, ${width})"`),
      tokenStroke: true,
    });
  });

  it("finds visible geometry referenced from a display-none parent", () => {
    const body = '<g display="none"><path id="shape" stroke-width="2"/></g><use href="#shape" stroke="currentColor"/>';
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true })).toMatchObject({
      tokenStroke: true,
      body: '<g display="none"><path id="iconfn-FixtureIcon-1" stroke-width="var(--iconfn-stroke-width, 2)"/></g>'
        + '<use href="#iconfn-FixtureIcon-1" stroke="currentColor"/>',
    });
  });

  it("applies stroke tokens to host-provided geometry only in the standalone target", () => {
    const body = '<use href="#host-shape" stroke="currentColor" stroke-width="2"/>';
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true })).toMatchObject({
      tokenStroke: true,
      body: '<use href="#host-shape" stroke="currentColor" stroke-width="var(--iconfn-stroke-width, 2)"/>',
    });
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true, namespaceMissingReferences: true })).toMatchObject({
      tokenStroke: false,
      body: '<use href="#iconfn-FixtureIcon-missing-host-shape" stroke="currentColor" stroke-width="2"/>',
    });
  });

  it.each(["bogus", "calc(1px + 1px)"])("preserves the authored inline width %s", (width) => {
    const body = `<path stroke="currentColor" stroke-width="2" style="stroke-width:${width}"/>`;
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.body).toBe(`<path stroke="currentColor" stroke-width="var(--iconfn-stroke-width, 2)" style="stroke-width:${width}"/>`);
  });
});
