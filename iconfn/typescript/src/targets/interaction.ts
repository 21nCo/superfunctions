import { strokeProperty } from "../component-tokens.js";
import { generatedBy } from "../generate/headers.js";
import type { PreparedIcon } from "./index.js";

function stateRules(host: string, state: "hover" | "active") {
  const parent = host + ' > svg[data-iconfn-interaction~="' + state + '"] > ';
  const layer = '[data-iconfn-state="' + state + '"]';
  return parent + '[data-iconfn-state]:where(:not(' + layer + ')){display:none}'
    + parent + layer + '{display:inline}';
}

const statesCss = [
  'svg[data-iconfn-interaction] > svg[data-iconfn-state]{width:100%;height:100%}',
  'svg[data-iconfn-interaction] > [data-iconfn-state]:where(:not([data-iconfn-state="base"])){display:none}',
  stateRules("button:focus-visible:where(:enabled)", "hover"),
  "@media (hover:hover){" + stateRules("button:hover:where(:enabled)", "hover") + "}",
  stateRules('button:is(:active:where(:enabled),[aria-pressed="true"])', "active"),
].join("\n");

export function interactionFiles(icons: readonly PreparedIcon[]) {
  const ratios = new Set(icons.flatMap(({ family }) => Object.values(family?.variants ?? {}).map(({ icon }) => icon.width / icon.height)));
  const css = [
    "/* " + generatedBy + " */",
    statesCss,
    "@layer iconfn-layout {",
    ':where(svg[data-iconfn-auto~="width"]){width:auto}',
    ':where(svg[data-iconfn-auto~="height"]){height:auto}',
    ...[...ratios].filter(Number.isFinite).sort((a, b) => a - b).map((ratio) =>
      ':where(svg[data-iconfn-ratio="' + ratio + '"]){aspect-ratio:' + ratio + '}'),
    "}",
    "",
  ].join("\n");
  return [{ path: "iconfn-interaction.css", contents: css }, interactionModule];
}

const interactionModule = {
  path: "iconfn-interaction.ts",
  contents: `// ${generatedBy}
type State = "base" | "hover" | "active";
type Artwork = { parts: readonly string[]; viewBox: string; tokenStroke?: boolean };
type Dimensions = { width: number; height: number; tokenStroke?: boolean };

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function iconStates<T>(selected: T, hover?: T, active?: T) {
  if (hover === undefined && active === undefined) return undefined;
  const layers: Array<{ state: State; artwork: T }> = [{ state: "base", artwork: selected }];
  if (hover !== undefined) layers.push({ state: "hover", artwork: hover });
  if (active !== undefined) layers.push({ state: "active", artwork: active });
  return { flags: layers.slice(1).map(({ state }) => state).join(" "), layers };
}

function aspectRatio(viewBox: string): number | undefined {
  const parts = viewBox.trim().split(/[\\s,]+/).map(Number);
  if (parts.length !== 4) return undefined;
  const [, , width = 0, height = 0] = parts;
  const ratio = width / height;
  return width > 0 && height > 0 && Number.isFinite(ratio) ? ratio : undefined;
}

type Size = string | number | null | undefined;

export function layoutFlags(width: Size, height: Size): string | undefined {
  return [width === "auto" ? "width" : "", height === "auto" ? "height" : ""].filter(Boolean).join(" ") || undefined;
}

export function findVariant<T>(variants: Readonly<Record<string, T>>, name?: string): T | undefined {
  return name !== undefined && Object.prototype.hasOwnProperty.call(variants, name) ? variants[name] : undefined;
}

export function renderInlineStates(
  variants: Readonly<Record<string, Artwork>>, selected: Artwork, hover: string | undefined,
  active: string | undefined, namespace: string, viewBox?: string | null, preserveAspectRatio?: string | null,
) {
  const states = iconStates(selected, findVariant(variants, hover), findVariant(variants, active));
  if (!states) return undefined;
  const markup = states.layers.map(({ state, artwork }) => {
    const display = state === "base" ? "" : ' display="none"';
    const width = artwork.tokenStroke ? ' stroke-width="var(${strokeProperty}, inherit)"' : "";
    const attributes = ' aria-hidden="true" focusable="false" data-iconfn-state="' + state + '"' + display + width;
    const body = artwork.parts.join(namespace + state + "-");
    if (viewBox != null) return "<g" + attributes + ">" + body + "</g>";
    const aspect = preserveAspectRatio == null ? "" : ' preserveAspectRatio="' + escapeXml(preserveAspectRatio) + '"';
    return '<svg' + attributes + ' overflow="visible" viewBox="' + escapeXml(artwork.viewBox) + '"'
      + aspect + '>' + body + '</svg>';
  }).join("");
  return {
    flags: states.flags, markup, aspectRatio: viewBox == null ? aspectRatio(selected.viewBox) : undefined,
    tokenStroke: states.layers.some(({ artwork }) => artwork.tokenStroke),
  };
}

export function spriteStates(sizes: Readonly<Record<string, Dimensions | undefined>>,
  selected: string, hover: string | undefined, active: string | undefined, viewBox?: string | null,
) {
  const states = iconStates(selected, hover, active);
  if (!states) return undefined;
  const layers = states.layers.map(({ state, artwork: symbol }) => {
    const { width, height, tokenStroke } = sizes[symbol] ?? { width: 0, height: 0 };
    return { state, symbol, width, height, tokenStroke, viewBox: viewBox == null ? "0 0 " + width + " " + height : undefined };
  });
  return {
    flags: states.flags, layers, aspectRatio: aspectRatio(layers[0]?.viewBox ?? ""),
    tokenStroke: layers.some(({ tokenStroke }) => tokenStroke),
  };
}
`,
};
