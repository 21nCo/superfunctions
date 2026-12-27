const assert = require("node:assert/strict");

const token = "var(--uifn-icon-stroke-strong, 2.25)";

function declaration(element, name) {
  const values = (element.getAttribute("style") ?? "").split(";").map((entry) => entry.split(/:(.*)/s))
    .filter(([property]) => property.trim() === name);
  return values.at(-1)?.[1].replace("!important", "").trim();
}

/** Resolve private properties and inheritance, which jsdom leaves uncomputed. */
function strokeWidth(element) {
  const svg = element.closest("svg");
  const ancestors = [];
  for (let current = element; current && ancestors.at(-1) !== svg; current = current.parentElement) ancestors.push(current);
  if (element.localName === "use") ancestors.unshift(svg.querySelector(element.getAttribute("href")));
  const rules = svg.querySelector("style")?.textContent ?? "";

  function substitute(value, index, layered) {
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

/** Check inherited, literal and fixed-colour geometry in artwork rendered with a strong token. */
exports.assertStrokeWidths = (svg, callerWidth, name) => {
  const expected = { inherited: callerWidth === undefined ? token : String(callerWidth), literal: token, fixed: "6" };
  const elements = Array.from(svg.querySelectorAll("[class]"));
  assert.ok(elements.length > 1, `${name} has no geometry to check`);
  assert.deepEqual(
    elements.map((element) => [element.getAttribute("class"), strokeWidth(element)]),
    elements.map((element) => [element.getAttribute("class"), expected[element.getAttribute("class")]]),
    `${name} with the caller width ${callerWidth}`,
  );
};
