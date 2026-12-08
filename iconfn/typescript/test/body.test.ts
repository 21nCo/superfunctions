import { describe, expect, it } from "vitest";
import { prepareIconBody } from "../src/generate/body.js";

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

  it.each([
    '<path display="none" stroke="currentColor" stroke-width="2"><set attributeName="display" to="inline"/></path>',
    '<g id="shape" display="none"><path stroke="currentColor" stroke-width="2"/></g><set href="#shape" attributeName="display" to="inline"/>',
  ])("applies a stroke token when a display animation reveals geometry", (body) => {
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared.tokenStroke).toBe(true);
    expect(prepared.body).toContain('stroke-width="var(--iconfn-stroke-width, 2)"');
  });

  it.each([
    ['<path class="revealed" display="none" stroke="currentColor" stroke-width="2"/>', 'stroke-width="2"', 'stroke-width="var(--iconfn-stroke-width, 2)"'],
    ['<path display="none" stroke="currentColor" stroke-width="2"/>', 'stroke-width="2"', 'stroke-width="var(--iconfn-stroke-width, 2)"'],
    ['<path display="none" stroke="currentColor" stroke-width="inherit"/>', 'stroke-width="inherit"', 'stroke-width="var(--iconfn-stroke-width, inherit)"'],
    ['<g display="none"><path stroke="currentColor"/></g>', '<path stroke="currentColor"/>', '<path stroke="currentColor" stroke-width="var(--iconfn-stroke-width, inherit)"/>'],
  ])("keeps widths local when host styles reveal a hidden standalone stroke", (hidden, original, tokenized) => {
    const visible = '<path stroke="red" stroke-width="6"/><path stroke="red"/>';
    const body = hidden + visible;
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true })).toMatchObject({
      tokenStroke: true, rootStroke: false, body: hidden.replace(original, tokenized) + visible,
    });
    expect(prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true, namespaceMissingReferences: true })).toMatchObject({
      tokenStroke: false, rootStroke: false, body,
    });
  });

  it("leaves a shared definition's width intact when a hidden use can be revealed", () => {
    const body = '<defs><path id="shape" stroke-width="6"/></defs>'
      + '<use display="none" href="#shape" stroke="currentColor"/>'
      + '<use href="#shape" stroke="red"/>';
    const prepared = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(prepared).toMatchObject({
      tokenStroke: true,
      rootStroke: false,
      body: '<defs><path id="iconfn-FixtureIcon-1" stroke-width="6"/></defs>'
        + '<use display="none" href="#iconfn-FixtureIcon-1" stroke="currentColor" stroke-width="var(--iconfn-stroke-width, inherit)"/>'
        + '<use href="#iconfn-FixtureIcon-1" stroke="red"/>',
    });
  });

  it.each([
    ["currentColor", "", true],
    ["red", ' stroke="currentColor"', false],
  ])("checks the referenced %s paint before assigning a hidden use's token", (paint, stroke, eligible) => {
    const body = `<defs><symbol id="shape"><path stroke="${paint}"/></symbol></defs>`
      + `<use display="none" href="#shape" class="reveal"${stroke}/>`;
    const { rootStroke, tokenStroke, body: output } = prepareIconBody(body, "fixture:icon", "FixtureIcon", { strokeTokens: true });
    expect(rootStroke).toBe(false);
    expect(tokenStroke).toBe(eligible);
    expect(output).toBe(eligible
      ? prepare(body).replace('class="reveal"/>', 'class="reveal" stroke-width="var(--iconfn-stroke-width, inherit)"/>')
      : prepare(body));
  });

  it("shares the eligibility of many hidden fixed-color uses without changing their bodies", () => {
    const markup = '<defs><symbol id="shape">' + '<path stroke="red"/>'.repeat(256) + '</symbol></defs>'
      + '<use display="none" href="#shape" stroke="currentColor"/>'.repeat(256);
    expect(prepareIconBody(markup, "fixture:icon", "FixtureIcon", { strokeTokens: true })).toMatchObject({
      tokenStroke: false,
      rootStroke: false,
      body: prepare(markup),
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
