import { attribution, generatedBy } from "../generate/headers.js";
import { componentFile } from "./component-file.js";
import { familyComponentData } from "./family.js";
import { interactionFiles } from "./interaction.js";
import { componentIdPrefix, sizeLookup, strokeDeclarations, strokeLookup, svelteStrokeStyle } from "../component-tokens.js";
import type { Emitter, PreparedIcon } from "./index.js";

function component({
  name, icon, license, instanceParts, tokenStroke, scopedStroke, revealedParts, visibleScopedStroke, rootWidth, timedIds = false, family,
}: PreparedIcon): string {
  const styles = family && familyComponentData(family);
  const details = (styles?.attribution ?? [attribution(license)]).join("\n").replace(/-(?=-)/g, "- ");
  const revealed = !styles && scopedStroke;
  const legacyRevealed = !styles && revealedParts;
  const scoped = revealed || !!legacyRevealed;
  const hasIds = styles?.hasIds ?? instanceParts.length > 1;
  const hasTokenStroke = styles?.hasTokenStroke ?? (tokenStroke || scoped);
  const tokenWidth = styles || scoped ? "tokenWidth" : "strokeToken";
  const rootStroke = styles
    ? '(interaction ? undefined : tokenWidth) ?? rest["stroke-width"]' : 'rest["stroke-width"] ?? strokeToken';
  const declarations = scoped
    ? strokeDeclarations(legacyRevealed ? "legacy" : visibleScopedStroke ? "visible" : "revealed", rootWidth) : undefined;
  const idPrefix = componentIdPrefix(name, timedIds);
  const separator = timedIds ? "_" : "-";
  const parts = styles ? "selected.parts" : legacyRevealed
    ? `(tokenWidth ? ${JSON.stringify(legacyRevealed)} : ${JSON.stringify(instanceParts)})`
    : JSON.stringify(instanceParts);
  return [
    `<!-- ${generatedBy}\n${details}\n-->`,
    '<script lang="ts">',
    '  import type { SVGAttributes } from "svelte/elements";',
    ...(styles ? ['  import { layoutFlags, renderInlineStates } from "./iconfn-interaction.js";'] : []),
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
    ...(scoped ? [
      visibleScopedStroke
        ? "  const tokenWidth = $derived(strokeToken);" : "  const tokenWidth = $derived(rest.style == null ? strokeToken : undefined);",
    ] : []),
    ...(styles ? [`  ${styles.declaration}`, `  const selected = $derived(${styles.selection});`] : []),
    ...(hasIds ? [
      '  const encode = (value: string) => value.replace(/[^a-z0-9]/gi, character => "_" + character.charCodeAt(0).toString(16) + "_");',
      "  const instanceId = $props.id();",
      "  const instance = encode(instanceId);",
      `  const namespace = $derived(idNamespace ? encode(idNamespace) + "${separator}" : "");`,
      `  const body = $derived(${parts}.join("${idPrefix}" + namespace + instance + "${separator}"));`,
    ] : [styles || legacyRevealed ? `  const body = $derived(${parts}[0]);` : `  const body = ${JSON.stringify(icon.body)};`]),
    ...(styles ? [
      `  const interaction = $derived(renderInlineStates(artwork, selected, hoverVariant, activeVariant, ${hasIds ? `"iconfn-${name}-" + namespace + instance + "-"` : '""'}, rest.viewBox, rest.preserveAspectRatio));`,
      ...(hasTokenStroke ? ["  const tokenWidth = $derived((interaction?.tokenStroke ?? selected.tokenStroke) ? strokeToken : undefined);"] : []),
    ] : []),
    "</script>",
    "",
    "<svg",
    "  {...{ ...rest, tabindex: title ? tabindex : undefined }}",
    '  xmlns="http://www.w3.org/2000/svg"',
    ...((styles?.hasXlink ?? icon.body.includes("xlink:href=")) ? ['  xmlns:xlink="http://www.w3.org/1999/xlink"'] : []),
    "  class={classValue ?? className}",
    `  viewBox={${styles ? "rest.viewBox ?? (interaction ? undefined : selected.viewBox)" : `rest.viewBox ?? "0 0 ${icon.width} ${icon.height}"`}}`,
    ...(styles ? [
      "  data-iconfn-interaction={interaction?.flags}",
      "  data-iconfn-ratio={interaction?.aspectRatio}",
      "  data-iconfn-auto={interaction && layoutFlags(width ?? iconSize, height ?? iconSize)}",
      "  preserveAspectRatio={interaction && rest.viewBox == null ? undefined : rest.preserveAspectRatio}",
    ] : []),
    "  width={width ?? iconSize}",
    "  height={height ?? iconSize}",
    "  stroke={strokeToken ? undefined : stroke}",
    ...(hasTokenStroke ? [
      // Revealed artwork scopes the token, so the root keeps the caller width.
      ...(scoped ? [] : [`  stroke-width={${rootStroke}}`]),
      `  ${svelteStrokeStyle(tokenWidth, declarations)}`,
    ] : []),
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
  ...(icons.some(({ family }) => family) ? interactionFiles(icons) : []),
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
