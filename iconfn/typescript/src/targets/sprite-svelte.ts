import { generatedBy } from "../generate/headers.js";
import { sizeLookup, strokeLookup, svelteStrokeStyle } from "../component-tokens.js";

export const svelteSpriteComponent = (hasFamilies: boolean) => `<!-- ${generatedBy}
-->
<script lang="ts">
  import type { SVGAttributes } from "svelte/elements";
  import { iconSizes, spriteUrl${hasFamilies ? "" : ", type IconName"} } from "./index.js";${hasFamilies ? '\n  import { resolveSymbol, type IconVariant } from "./variants.js";' : ""}

  type IconProps = Omit<SVGAttributes<SVGSVGElement>, "name" | "children"> & {${hasFamilies ? "" : "\n    name: IconName;"}
    size?: string | number;
    title?: string;
    children?: never;
  }${hasFamilies ? " & IconVariant" : ""};

${sizeLookup.replace(/^/gm, "  ")}
${strokeLookup.replace(/^/gm, "  ")}

  let { name, ${hasFamilies ? "variant, " : ""}size = "1em", title, class: classValue, className, width, height, stroke, tabindex, children: _children, ...rest }: IconProps = $props();
${hasFamilies ? "  const symbol = $derived(resolveSymbol(name, variant));\n" : ""}  const icon = $derived(iconSizes[${hasFamilies ? "symbol" : "name"}]);
  const viewBox = $derived(icon && "0 0 " + icon.width + " " + icon.height);
  const iconSize = $derived(resolveSize(size));
  const strokeToken = $derived(resolveStroke(stroke));
  const tokenWidth = $derived(icon?.tokenStroke ? strokeToken : undefined);
</script>

<svg
  {...{ ...rest, tabindex: title ? tabindex : undefined }}
  xmlns="http://www.w3.org/2000/svg"
  class={classValue ?? className}
  viewBox={rest.viewBox ?? viewBox}
  width={width ?? iconSize}
  height={height ?? iconSize}
  stroke={strokeToken ? undefined : stroke}
  stroke-width={tokenWidth ?? rest["stroke-width"]}
  ${svelteStrokeStyle("tokenWidth")}
  role={title ? "img" : rest.role}
  aria-hidden={title ? rest["aria-hidden"] : true}
  focusable={title ? rest.focusable : "false"}
>
  {#if title}<title>{title}</title>{/if}
  <use href={spriteUrl + "#" + ${hasFamilies ? "symbol" : "name"}} width={icon?.width} height={icon?.height} />
</svg>
`;
