import { attribution, generatedBy } from "../generate/headers.js";
import { componentFile } from "./component-file.js";
import { sizeLookup, strokeLookup, strokeProperty } from "../component-tokens.js";
import type { Emitter, PreparedIcon } from "./index.js";

function component({ name, icon, license, instanceParts, tokenStroke }: PreparedIcon): string {
  const details = attribution(license).replace(/-(?=-)/g, "- ");
  const hasIds = instanceParts.length > 1;
  return [
    `<!-- ${generatedBy}\n${details}\n-->`,
    '<script lang="ts">',
    '  import type { SVGAttributes } from "svelte/elements";',
    "",
    '  type IconProps = Omit<SVGAttributes<SVGSVGElement>, "children"> & {',
    "    size?: string | number;",
    "    title?: string;",
    ...(hasIds ? ["    idNamespace?: string;"] : []),
    "    children?: never;",
    "  };",
    "",
    sizeLookup.replace(/^/gm, "  "),
    strokeLookup.replace(/^/gm, "  "),
    "",
    `  let { size = "1em", title, class: classValue, className, width, height, stroke, tabindex,${hasIds ? " idNamespace," : ""} children: _children, ...rest }: IconProps = $props();`,
    "  const iconSize = $derived(resolveSize(size));",
    "  const strokeToken = $derived(resolveStroke(stroke));",
    ...(hasIds ? [
      '  const encode = (value: string) => value.replace(/[^a-z0-9]/gi, character => "_" + character.charCodeAt(0).toString(16) + "_");',
      "  const instanceId = $props.id();",
      "  const instance = encode(instanceId);",
      '  const namespace = $derived(idNamespace ? encode(idNamespace) + "-" : "");',
      `  const body = $derived(${JSON.stringify(instanceParts)}.join("iconfn-${name}-" + namespace + instance + "-"));`,
    ] : [`  const body = ${JSON.stringify(icon.body)};`]),
    "</script>",
    "",
    "<svg",
    "  {...{ ...rest, tabindex: title ? tabindex : undefined }}",
    '  xmlns="http://www.w3.org/2000/svg"',
    ...(icon.body.includes("xlink:href=") ? ['  xmlns:xlink="http://www.w3.org/1999/xlink"'] : []),
    "  class={classValue ?? className}",
    `  viewBox={rest.viewBox ?? "0 0 ${icon.width} ${icon.height}"}`,
    "  width={width ?? iconSize}",
    "  height={height ?? iconSize}",
    "  stroke={strokeToken ? undefined : stroke}",
    ...(tokenStroke ? [
      '  stroke-width={strokeToken ?? rest["stroke-width"]}',
      `  style={strokeToken ? "${strokeProperty}: " + strokeToken + "; " + (rest.style ?? "") : rest.style}`,
    ] : []),
    '  role={title ? "img" : rest.role}',
    '  aria-hidden={title ? rest["aria-hidden"] : true}',
    '  focusable={title ? rest.focusable : "false"}',
    ">",
    "  {#if title}<title>{title}</title>{/if}",
    "  {@html body}",
    "</svg>",
    "",
  ].join("\n");
}

export const emitSvelte: Emitter = (icons) => [
  ...icons.map((icon) => ({ path: componentFile("svelte", icon.name), contents: component(icon) })),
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
