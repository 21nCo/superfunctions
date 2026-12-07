import { generatedBy } from "../generate/headers.js";

export const reactSpriteComponent = `// ${generatedBy}
import * as React from "react";
import { iconViewBoxes, spriteUrl, type IconName } from "./index.js";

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
  return (
    <svg
      {...props}
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      viewBox={props.viewBox ?? iconViewBoxes[name]}
      width={width}
      height={height}
      role={title ? "img" : props.role}
      aria-hidden={title ? props["aria-hidden"] : true}
      focusable={title ? props.focusable : "false"}
      tabIndex={title ? tabIndex : undefined}
    >
      {title ? <title>{title}</title> : null}
      <use href={spriteUrl + "#" + name} />
    </svg>
  );
});
`;
