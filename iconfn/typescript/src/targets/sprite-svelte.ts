import { generatedBy } from "../generate/headers.js";

export const svelteSpriteComponent = `<!-- ${generatedBy}
-->
<script lang="ts">
  import type { SVGAttributes } from "svelte/elements";
  import { iconViewBoxes, spriteUrl, type IconName } from "./index.js";

  type IconProps = Omit<SVGAttributes<SVGSVGElement>, "name" | "children"> & {
    name: IconName;
    size?: string | number;
    title?: string;
    children?: never;
  };

  let { name, size = "1em", title, class: classValue, className, width, height, tabindex, children: _children, ...rest }: IconProps = $props();
</script>

<svg
  {...{ ...rest, tabindex: title ? tabindex : undefined }}
  xmlns="http://www.w3.org/2000/svg"
  class={classValue ?? className}
  viewBox={rest.viewBox ?? iconViewBoxes[name]}
  width={width ?? size}
  height={height ?? size}
  role={title ? "img" : rest.role}
  aria-hidden={title ? rest["aria-hidden"] : true}
  focusable={title ? rest.focusable : "false"}
>
  {#if title}<title>{title}</title>{/if}
  <use href={spriteUrl + "#" + name} />
</svg>
`;
