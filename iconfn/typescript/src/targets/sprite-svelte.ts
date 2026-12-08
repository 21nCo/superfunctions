import { generatedBy } from "../generate/headers.js";
import { sizeLookup, strokeLookup, strokeProperty } from "../component-tokens.js";

export const svelteSpriteComponent = `<!-- ${generatedBy}
-->
<script lang="ts">
  import type { SVGAttributes } from "svelte/elements";
  import { iconSizes, spriteUrl, type IconName } from "./index.js";

  type IconProps = Omit<SVGAttributes<SVGSVGElement>, "name" | "children"> & {
    name: IconName;
    size?: string | number;
    title?: string;
    children?: never;
  };

${sizeLookup.replace(/^/gm, "  ")}
${strokeLookup.replace(/^/gm, "  ")}

  let { name, size = "1em", title, class: classValue, className, width, height, stroke, tabindex, children: _children, ...rest }: IconProps = $props();
  const icon = $derived(iconSizes[name]);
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
  style={tokenWidth ? "${strokeProperty}: " + tokenWidth + "; " + (rest.style ?? "") : rest.style}
  role={title ? "img" : rest.role}
  aria-hidden={title ? rest["aria-hidden"] : true}
  focusable={title ? rest.focusable : "false"}
>
  {#if title}<title>{title}</title>{/if}
  <use href={spriteUrl + "#" + name} width={icon?.width} height={icon?.height} />
</svg>
`;
