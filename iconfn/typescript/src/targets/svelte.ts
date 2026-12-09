import { attribution, generatedBy } from "../generate/headers.js";
import { componentFile } from "./component-file.js";
import { familyComponentData } from "./family.js";
import { interactionFiles } from "./interaction.js";
import { sizeLookup, strokeLookup, svelteStrokeStyle } from "../component-tokens.js";
import type { Emitter, PreparedIcon } from "./index.js";

function component({ name, icon, license, instanceParts, tokenStroke, family }: PreparedIcon): string {
  const styles = family && familyComponentData(family);
  const details = (styles?.attribution ?? [attribution(license)]).join("\n").replace(/-(?=-)/g, "- ");
  const hasIds = styles?.hasIds ?? instanceParts.length > 1;
  const hasTokenStroke = styles?.hasTokenStroke ?? tokenStroke;
  const tokenWidth = styles ? "tokenWidth" : "strokeToken";
  return [
    `<!-- ${generatedBy}\n${details}\n-->`,
    '<script lang="ts">',
    '  import type { SVGAttributes } from "svelte/elements";',
    ...(styles ? ['  import { layoutStyleText, renderInlineStates } from "./iconfn-interaction.js";'] : []),
    "",
    '  type IconProps = Omit<SVGAttributes<SVGSVGElement>, "children"> & {',
    "    size?: string | number;",
    "    title?: string;",
    ...(styles ? styles.props.map((prop) => `    ${prop}`) : []),
    ...(hasIds ? ["    idNamespace?: string;"] : []),
    "    children?: never;",
    "  };",
    "",
    sizeLookup.replace(/^/gm, "  "),
    strokeLookup.replace(/^/gm, "  "),
    "",
    `  let { ${styles ? `variant = ${styles.default}, hoverVariant, activeVariant, ` : ""}size = "1em", title, class: classValue, className, width, height, stroke, tabindex,${hasIds ? " idNamespace," : ""} children: _children, ...rest }: IconProps = $props();`,
    "  const iconSize = $derived(resolveSize(size));",
    "  const strokeToken = $derived(resolveStroke(stroke));",
    ...(styles ? [`  ${styles.declaration}`, `  const selected = $derived(${styles.selection});`] : []),
    ...(hasIds ? [
      '  const encode = (value: string) => value.replace(/[^a-z0-9]/gi, character => "_" + character.charCodeAt(0).toString(16) + "_");',
      "  const instanceId = $props.id();",
      "  const instance = encode(instanceId);",
      '  const namespace = $derived(idNamespace ? encode(idNamespace) + "-" : "");',
      `  const body = $derived(${styles ? "selected.parts" : JSON.stringify(instanceParts)}.join("iconfn-${name}-" + namespace + instance + "-"));`,
    ] : [styles ? "  const body = $derived(selected.parts[0]);" : `  const body = ${JSON.stringify(icon.body)};`]),
    ...(styles ? [
      `  const interaction = $derived(renderInlineStates(artwork, selected, hoverVariant, activeVariant, ${hasIds ? `"iconfn-${name}-" + namespace + instance + "-"` : '""'}, rest.viewBox, rest.preserveAspectRatio));`,
      "  const componentStyle = $derived(layoutStyleText(interaction?.aspectRatio, width ?? iconSize, height ?? iconSize, rest.style));",
      ...(hasTokenStroke ? ["  const tokenWidth = $derived((interaction?.tokenStroke ?? selected.tokenStroke) ? strokeToken : undefined);"] : []),
    ] : []),
    "</script>",
    "",
    "<svg",
    "  {...{ ...rest, tabindex: title ? tabindex : undefined }}",
    '  xmlns="http://www.w3.org/2000/svg"',
    ...((styles?.hasXlink ?? icon.body.includes("xlink:href=")) ? ['  xmlns:xlink="http://www.w3.org/1999/xlink"'] : []),
    "  class={classValue ?? className}",
    `  viewBox={${styles ? "interaction ? undefined : rest.viewBox ?? selected.viewBox" : `rest.viewBox ?? "0 0 ${icon.width} ${icon.height}"`}}`,
    ...(styles ? [
      "  data-iconfn-interaction={interaction?.flags}",
      "  preserveAspectRatio={interaction ? undefined : rest.preserveAspectRatio}",
    ] : []),
    "  width={width ?? iconSize}",
    "  height={height ?? iconSize}",
    "  stroke={strokeToken ? undefined : stroke}",
    ...(hasTokenStroke ? [
      `  stroke-width={${styles ? "(interaction ? undefined : tokenWidth)" : tokenWidth} ?? rest["stroke-width"]}`,
      `  ${svelteStrokeStyle(tokenWidth, styles ? "componentStyle" : "rest.style")}`,
    ] : styles ? ["  style={componentStyle}"] : []),
    '  role={title ? "img" : rest.role}',
    '  aria-hidden={title ? rest["aria-hidden"] : true}',
    '  focusable={title ? rest.focusable : "false"}',
    ">",
    "  {#if title}<title>{title}</title>{/if}",
    `  {@html ${styles ? "interaction?.markup ?? body" : "body"}}`,
    "</svg>",
    "",
  ].join("\n");
}

export const emitSvelte: Emitter = (icons) => [
  ...icons.map((icon) => ({ path: componentFile("svelte", icon.name), contents: component(icon) })),
  ...(icons.some(({ family }) => family) ? interactionFiles : []),
  {
    path: "index.ts",
    contents: [
      `// ${generatedBy}`,
      ...icons.map(({ name }) => `export { default as ${name} } from "./${name}.svelte";`),
      `export type IconName = ${icons.map(({ name }) => JSON.stringify(name)).join(" | ") || "never"};`,
      "",
    ].join("\n"),
  },
];
