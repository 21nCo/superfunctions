import { generatedBy } from "../generate/headers.js";
import { sizeLookup, strokeLookup, strokeProperty } from "../component-tokens.js";

export const reactSpriteComponent = (hasFamilies: boolean) => `// ${generatedBy}
import * as React from "react";
import { iconSizes, spriteUrl${hasFamilies ? "" : ", type IconName"} } from "./index.js";${hasFamilies ? '\nimport { findSymbol, type IconVariant } from "./variants.js";\nimport { layoutFlags, spriteStates } from "./iconfn-interaction.js";' : ""}

export type IconProps = Omit<React.SVGProps<SVGSVGElement>, "name" | "children" | "dangerouslySetInnerHTML" | "ref"> & {${hasFamilies ? "" : "\n  name: IconName;"}
  size?: string | number;
  title?: string;
  children?: never;
  dangerouslySetInnerHTML?: never;
}${hasFamilies ? " & IconVariant" : ""};

${sizeLookup}
${strokeLookup}

export const Icon = /* @__PURE__ */ React.forwardRef<SVGSVGElement, IconProps>(function RenderIcon(
  { name, ${hasFamilies ? "variant, hoverVariant, activeVariant, " : ""}size = "1em", width, height, stroke, title, tabIndex, children: _children, dangerouslySetInnerHTML: _html, ...props },
  ref,
) {
${hasFamilies ? "  const symbol = findSymbol(name, variant) ?? name;\n" : ""}  const icon = iconSizes[${hasFamilies ? "symbol" : "name"}];
  const viewBox = icon && "0 0 " + icon.width + " " + icon.height;
  const iconSize = resolveSize(size);
  const strokeToken = resolveStroke(stroke);
${hasFamilies ? "  const interaction = spriteStates(iconSizes, symbol, findSymbol(name, hoverVariant), findSymbol(name, activeVariant), props.viewBox);\n" : ""}  const tokenWidth = ${hasFamilies ? "(interaction?.tokenStroke ?? icon?.tokenStroke)" : "icon?.tokenStroke"} ? strokeToken : undefined;
  return (
    <svg
      {...props}
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      viewBox={${hasFamilies ? "props.viewBox ?? (interaction ? undefined : viewBox)" : "props.viewBox ?? viewBox"}}${hasFamilies ? "\n      data-iconfn-interaction={interaction?.flags}\n      data-iconfn-ratio={interaction?.aspectRatio}\n      data-iconfn-auto={interaction && layoutFlags(width ?? iconSize, height ?? iconSize)}\n      preserveAspectRatio={interaction && props.viewBox == null ? undefined : props.preserveAspectRatio}" : ""}
      width={width === undefined ? iconSize : width}
      height={height === undefined ? iconSize : height}
      stroke={strokeToken ? undefined : stroke}
      strokeWidth={${hasFamilies ? "(interaction ? undefined : tokenWidth)" : "tokenWidth"} ?? props.strokeWidth}
      style={tokenWidth ? { ...props.style, "${strokeProperty}": tokenWidth } as React.CSSProperties : props.style}
      role={title ? "img" : props.role}
      aria-hidden={title ? props["aria-hidden"] : true}
      focusable={title ? props.focusable : "false"}
      tabIndex={title ? tabIndex : undefined}
    >
      {title ? <title>{title}</title> : null}
${hasFamilies ? `      {interaction ? interaction.layers.map((layer) => {
        const Layer = layer.viewBox === undefined ? "g" : "svg";
        return (
          <Layer key={layer.state} aria-hidden="true" focusable="false" data-iconfn-state={layer.state}
            overflow={layer.viewBox === undefined ? undefined : "visible"} viewBox={layer.viewBox}
            preserveAspectRatio={layer.viewBox === undefined ? undefined : props.preserveAspectRatio} display={layer.state === "base" ? undefined : "none"}
            strokeWidth={layer.tokenStroke ? "var(${strokeProperty}, inherit)" : undefined}>
            <use href={spriteUrl + "#" + layer.symbol} width={layer.width} height={layer.height} />
          </Layer>
        );
      }) : <use href={spriteUrl + "#" + symbol} width={icon?.width} height={icon?.height} />}`
    : '      <use href={spriteUrl + "#" + name} width={icon?.width} height={icon?.height} />'}
    </svg>
  );
});
`;
