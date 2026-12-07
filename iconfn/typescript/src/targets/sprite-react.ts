import { generatedBy } from "../generate/headers.js";

export const reactSpriteComponent = `// ${generatedBy}
import * as React from "react";
import { iconSizes, spriteUrl, type IconName } from "./index.js";

export type IconProps = Omit<React.SVGProps<SVGSVGElement>, "name" | "children" | "dangerouslySetInnerHTML" | "ref"> & {
  name: IconName;
  size?: string | number;
  title?: string;
  children?: never;
  dangerouslySetInnerHTML?: never;
};

export const Icon = /* @__PURE__ */ React.forwardRef<SVGSVGElement, IconProps>(function RenderIcon(
  { name, size = "1em", width = size, height = size, title, tabIndex, children: _children, dangerouslySetInnerHTML: _html, ...props },
  ref,
) {
  const icon = iconSizes[name];
  const viewBox = icon && "0 0 " + icon.width + " " + icon.height;
  return (
    <svg
      {...props}
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      viewBox={props.viewBox ?? viewBox}
      width={width}
      height={height}
      role={title ? "img" : props.role}
      aria-hidden={title ? props["aria-hidden"] : true}
      focusable={title ? props.focusable : "false"}
      tabIndex={title ? tabIndex : undefined}
    >
      {title ? <title>{title}</title> : null}
      <use href={spriteUrl + "#" + name} width={icon?.width} height={icon?.height} />
    </svg>
  );
});
`;
