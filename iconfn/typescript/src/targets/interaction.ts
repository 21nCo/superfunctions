import { strokeProperty } from "../component-tokens.js";
import { generatedBy } from "../generate/headers.js";

function stateRules(host: string, state: "hover" | "active") {
  const parent = host + ' > svg[data-iconfn-interaction~="' + state + '"] > ';
  const layer = '[data-iconfn-state="' + state + '"]';
  return parent + '[data-iconfn-state]:where(:not(' + layer + ')){display:none}'
    + parent + layer + '{display:inline}';
}

const css = [
  'svg[data-iconfn-interaction] > [data-iconfn-state]:where(:not([data-iconfn-state="base"])){display:none}',
  stateRules("button:focus-visible", "hover"),
  "@media (hover:hover){" + stateRules("button:hover", "hover") + "}",
  stateRules('button:is(:active,[aria-pressed="true"])', "active"),
].join("\n");

export const interactionFiles = [{
  path: "iconfn-interaction.css",
  contents: "/* " + generatedBy + " */\n" + css + "\n",
}, {
  path: "iconfn-interaction.ts",
  contents: `// ${generatedBy}
type State = "base" | "hover" | "active";
type Artwork = { parts: readonly string[]; viewBox: string; tokenStroke?: boolean; scopedStroke?: boolean };
type Dimensions = { width: number; height: number; tokenStroke?: boolean };

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function iconStates<T>(selected: T, hover?: T, active?: T) {
  if (hover === undefined && active === undefined) return;
  const layers: Array<{ state: State; artwork: T }> = [{ state: "base", artwork: selected }];
  if (hover !== undefined) layers.push({ state: "hover", artwork: hover });
  if (active !== undefined) layers.push({ state: "active", artwork: active });
  return { flags: layers.slice(1).map(({ state }) => state).join(" "), layers };
}

export function findVariant<T>(variants: Readonly<Record<string, T>>, name?: string): T | undefined {
  return name !== undefined && Object.prototype.hasOwnProperty.call(variants, name) ? variants[name] : undefined;
}

export function renderInlineStates(
  variants: Readonly<Record<string, Artwork>>, selected: Artwork, hover: string | undefined,
  active: string | undefined, namespace: string, viewBox?: string | null, preserveAspectRatio?: string | null,
) {
  const states = iconStates(selected, findVariant(variants, hover), findVariant(variants, active));
  if (!states) return;
  const markup = states.layers.map(({ state, artwork }) => {
    const display = state === "base" ? "" : ' display="none"';
    const width = artwork.tokenStroke && !artwork.scopedStroke ? ' stroke-width="var(${strokeProperty}, inherit)"' : "";
    const aspect = preserveAspectRatio == null ? "" : ' preserveAspectRatio="' + escapeXml(preserveAspectRatio) + '"';
    return '<svg aria-hidden="true" focusable="false" data-iconfn-state="' + state + '" viewBox="'
      + escapeXml(viewBox ?? artwork.viewBox) + '"' + aspect + display + width + '>'
      + artwork.parts.join(namespace + state + "-") + '</svg>';
  }).join("");
  return { flags: states.flags, markup, tokenStroke: states.layers.some(({ artwork }) => artwork.tokenStroke) };
}

export function spriteStates(sizes: Readonly<Record<string, Dimensions | undefined>>,
  selected: string, hover: string | undefined, active: string | undefined, viewBox?: string | null,
) {
  const states = iconStates(selected, hover, active);
  if (!states) return;
  const layers = states.layers.map(({ state, artwork: symbol }) => {
    const { width, height, tokenStroke } = sizes[symbol] ?? { width: 0, height: 0 };
    return { state, symbol, width, height, tokenStroke, viewBox: viewBox ?? "0 0 " + width + " " + height };
  });
  return { flags: states.flags, layers, tokenStroke: layers.some(({ tokenStroke }) => tokenStroke) };
}
`,
}];
