import { strokeProperty } from "../component-tokens.js";
import { generatedBy } from "../generate/headers.js";

const host = "button";
const root = " > svg [data-iconfn-interaction]";

function stateRules(hostSelector: string, state: "hover" | "active") {
  const parent = hostSelector + root + '[data-iconfn-' + state + '] > ';
  const layer = '[data-iconfn-state="' + state + '"]';
  return parent + '[data-iconfn-state]:not(' + layer + '){display:none}' + parent + layer + '{display:inline}';
}

const css = [
  stateRules(host + ':focus-visible', "hover"),
  '@media (hover:hover){' + stateRules(host + ':hover', "hover") + '}',
  stateRules(host + ':is(:active,[aria-pressed="true"])', "active"),
].join("");

export const interactionModule = {
  path: "iconfn-interaction.ts",
  contents: `// ${generatedBy}
type State = "base" | "hover" | "active";
type Layer = { viewBox: string; markup: string; tokenStroke?: boolean; scopedStroke?: boolean };
type Artwork = Omit<Layer, "markup"> & { parts: readonly string[] };
type Symbol = { width: number; height: number; tokenStroke?: boolean };

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderStates<T>(
  selected: T, hover: T | undefined, active: T | undefined, stroke: string | undefined,
  render: (value: T, state: State) => Layer,
): string | undefined {
  if (hover === undefined && active === undefined) return;
  const layer = (value: T, state: State) => {
    const { viewBox, markup, tokenStroke, scopedStroke } = render(value, state);
    const style = tokenStroke && stroke
      ? ' style="${strokeProperty}:' + escapeXml(stroke) + '"' : "";
    const width = tokenStroke && stroke && !scopedStroke ? ' stroke-width="' + escapeXml(stroke) + '"' : "";
    const display = state === "base" ? "" : ' display="none"';
    return '<svg aria-hidden="true" focusable="false" data-iconfn-state="' + state + '" viewBox="'
      + escapeXml(viewBox) + '"' + display + style + width + '>' + markup + '</svg>';
  };
  return '<g data-iconfn-interaction=""'
    + (hover === undefined ? "" : ' data-iconfn-hover=""') + (active === undefined ? "" : ' data-iconfn-active=""')
    + '><style>${css}</style>' + layer(selected, "base")
    + (hover === undefined ? "" : layer(hover, "hover"))
    + (active === undefined ? "" : layer(active, "active")) + '</g>';
}

export function findVariant<T>(variants: Readonly<Record<string, T>>, name?: string): T | undefined {
  return name !== undefined && Object.prototype.hasOwnProperty.call(variants, name) ? variants[name] : undefined;
}

export function renderInlineStates(
  variants: Readonly<Record<string, Artwork>>, selected: Artwork, hover: string | undefined,
  active: string | undefined, stroke: string | undefined, namespace: string,
): string | undefined {
  return renderStates(selected, findVariant(variants, hover), findVariant(variants, active), stroke, (variant, state) => ({
    ...variant, markup: variant.parts.join(namespace + state + "-"),
  }));
}

export function renderSpriteStates(
  sizes: Readonly<Record<string, Symbol | undefined>>, url: string, selected: string,
  hover: string | undefined, active: string | undefined, stroke: string | undefined,
): string | undefined {
  return renderStates(selected, hover, active, stroke, (symbol) => {
    const { width, height, tokenStroke } = sizes[symbol] ?? { width: 0, height: 0 };
    return {
      tokenStroke, viewBox: "0 0 " + width + " " + height,
      markup: '<use href="' + escapeXml(url + "#" + symbol) + '" width="' + width + '" height="' + height + '"/>',
    };
  });
}
`,
};
