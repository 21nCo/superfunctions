import { generatedBy } from "../generate/headers.js";
import { sizeLookup, strokeLookup, strokeProperty, svelteStrokeStyle } from "../component-tokens.js";

export const svelteSpriteComponent = (hasFamilies: boolean) => `<!-- ${generatedBy}
-->
<script lang="ts">
  import type { SVGAttributes } from "svelte/elements";
  import { iconSizes, spriteUrl${hasFamilies ? "" : ", type IconName"} } from "./index.js";${hasFamilies ? '\n  import { findSymbol, type IconVariant } from "./variants.js";\n  import { layoutStyleText, spriteStates } from "./iconfn-interaction.js";' : ""}

  type IconProps = Omit<SVGAttributes<SVGSVGElement>, "name" | "children"> & {${hasFamilies ? "" : "\n    name: IconName;"}
    size?: string | number;
    title?: string;
    children?: never;
  }${hasFamilies ? " & IconVariant" : ""};

${sizeLookup.replace(/^/gm, "  ")}
${strokeLookup.replace(/^/gm, "  ")}

  let { name, ${hasFamilies ? "variant, hoverVariant, activeVariant, " : ""}size = "1em", title, class: classValue, className, width, height, stroke, tabindex, children: _children, ...rest }: IconProps = $props();
${hasFamilies ? "  const symbol = $derived(findSymbol(name, variant) ?? name);\n" : ""}  const icon = $derived(iconSizes[${hasFamilies ? "symbol" : "name"}]);
  const viewBox = $derived(icon && "0 0 " + icon.width + " " + icon.height);
  const iconSize = $derived(resolveSize(size));
  const strokeToken = $derived(resolveStroke(stroke));
${hasFamilies ? "  const interaction = $derived(spriteStates(iconSizes, symbol, findSymbol(name, hoverVariant), findSymbol(name, activeVariant), rest.viewBox));\n  const componentStyle = $derived(layoutStyleText(interaction?.aspectRatio, width ?? iconSize, height ?? iconSize, rest.style));\n" : ""}  const tokenWidth = $derived(${hasFamilies ? "(interaction?.tokenStroke ?? icon?.tokenStroke)" : "icon?.tokenStroke"} ? strokeToken : undefined);
</script>

<svg
  {...{ ...rest, tabindex: title ? tabindex : undefined }}
  xmlns="http://www.w3.org/2000/svg"
  class={classValue ?? className}
  viewBox={${hasFamilies ? "interaction ? undefined : rest.viewBox ?? viewBox" : "rest.viewBox ?? viewBox"}}${hasFamilies ? "\n  data-iconfn-interaction={interaction?.flags}\n  preserveAspectRatio={interaction ? undefined : rest.preserveAspectRatio}" : ""}
  width={width ?? iconSize}
  height={height ?? iconSize}
  stroke={strokeToken ? undefined : stroke}
  stroke-width={${hasFamilies ? "(interaction ? undefined : tokenWidth)" : "tokenWidth"} ?? rest["stroke-width"]}
  ${svelteStrokeStyle("tokenWidth", hasFamilies ? "componentStyle" : "rest.style")}
  role={title ? "img" : rest.role}
  aria-hidden={title ? rest["aria-hidden"] : true}
  focusable={title ? rest.focusable : "false"}
>
  {#if title}<title>{title}</title>{/if}
${hasFamilies ? `  {#if interaction}
    {#each interaction.layers as layer (layer.state)}
      <svg aria-hidden="true" focusable="false" overflow="visible" data-iconfn-state={layer.state}
        viewBox={layer.viewBox} preserveAspectRatio={rest.preserveAspectRatio} display={layer.state === "base" ? undefined : "none"}
        stroke-width={layer.tokenStroke ? "var(${strokeProperty}, inherit)" : undefined}>
        <use href={spriteUrl + "#" + layer.symbol} width={layer.width} height={layer.height} />
      </svg>
    {/each}
  {:else}
    <use href={spriteUrl + "#" + symbol} width={icon?.width} height={icon?.height} />
  {/if}`
    : '  <use href={spriteUrl + "#" + name} width={icon?.width} height={icon?.height} />'}
</svg>
`;
