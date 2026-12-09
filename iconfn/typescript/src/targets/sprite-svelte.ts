import { generatedBy } from "../generate/headers.js";
import { sizeLookup, strokeLookup, strokeProperty, svelteStrokeStyle } from "../component-tokens.js";

export const svelteSpriteComponent = (hasFamilies: boolean) => `<!-- ${generatedBy}
-->
<script lang="ts">
  import type { SVGAttributes } from "svelte/elements";
  import { iconSizes, spriteUrl${hasFamilies ? "" : ", type IconName"} } from "./index.js";${hasFamilies ? '\n  import { findSymbol, type IconVariant } from "./variants.js";\n  import { layoutFlags, spriteStates } from "./iconfn-interaction.js";' : ""}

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
${hasFamilies ? "  const interaction = $derived(spriteStates(iconSizes, symbol, findSymbol(name, hoverVariant), findSymbol(name, activeVariant), rest.viewBox));\n" : ""}  const tokenWidth = $derived(${hasFamilies ? "(interaction?.tokenStroke ?? icon?.tokenStroke)" : "icon?.tokenStroke"} ? strokeToken : undefined);
</script>

<svg
  {...{ ...rest, tabindex: title ? tabindex : undefined }}
  xmlns="http://www.w3.org/2000/svg"
  class={classValue ?? className}
  viewBox={${hasFamilies ? "rest.viewBox ?? (interaction ? undefined : viewBox)" : "rest.viewBox ?? viewBox"}}${hasFamilies ? "\n  data-iconfn-interaction={interaction?.flags}\n  data-iconfn-ratio={interaction?.aspectRatio}\n  data-iconfn-auto={interaction && layoutFlags(width ?? iconSize, height ?? iconSize)}\n  preserveAspectRatio={interaction && rest.viewBox == null ? undefined : rest.preserveAspectRatio}" : ""}
  width={width ?? iconSize}
  height={height ?? iconSize}
  stroke={strokeToken ? undefined : stroke}
  stroke-width={${hasFamilies ? "(interaction ? undefined : tokenWidth)" : "tokenWidth"} ?? rest["stroke-width"]}
  ${svelteStrokeStyle("tokenWidth")}
  role={title ? "img" : rest.role}
  aria-hidden={title ? rest["aria-hidden"] : true}
  focusable={title ? rest.focusable : "false"}
>
  {#if title}<title>{title}</title>{/if}
${hasFamilies ? `  {#if interaction}
    {#each interaction.layers as layer (layer.state)}
      <svelte:element this={layer.viewBox === undefined ? "g" : "svg"} xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true" focusable="false" data-iconfn-state={layer.state}
        overflow={layer.viewBox === undefined ? undefined : "visible"} viewBox={layer.viewBox}
        preserveAspectRatio={layer.viewBox === undefined ? undefined : rest.preserveAspectRatio} display={layer.state === "base" ? undefined : "none"}
        stroke-width={layer.tokenStroke ? "var(${strokeProperty}, inherit)" : undefined}>
        <use href={spriteUrl + "#" + layer.symbol} width={layer.width} height={layer.height} />
      </svelte:element>
    {/each}
  {:else}
    <use href={spriteUrl + "#" + symbol} width={icon?.width} height={icon?.height} />
  {/if}`
    : '  <use href={spriteUrl + "#" + name} width={icon?.width} height={icon?.height} />'}
</svg>
`;
