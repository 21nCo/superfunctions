import { attribution, generatedBy } from "../generate/headers.js";
import { componentFile } from "./component-file.js";
import { familyComponentData } from "./family.js";
import { interactionFiles } from "./interaction.js";
import { sizeLookup, strokeLookup, strokeProperty } from "../component-tokens.js";
import type { Emitter, PreparedIcon } from "./index.js";

const header = `// ${generatedBy}`;
const types = [
  header,
  'import type { SVGProps } from "react";',
  "",
  'export type IconProps = Omit<SVGProps<SVGSVGElement>, "children" | "dangerouslySetInnerHTML" | "ref"> & {',
  "  size?: string | number;",
  "  title?: string;",
  "  children?: never;",
  "  dangerouslySetInnerHTML?: never;",
  "};",
  "",
].join("\n");

function component({ name, icon, license, instanceParts, tokenStroke, family }: PreparedIcon): string {
  const styles = family && familyComponentData(family);
  const withIds = styles?.hasIds ?? instanceParts.length > 1;
  const hasTokenStroke = styles?.hasTokenStroke ?? tokenStroke;
  const tokenWidth = styles ? "tokenWidth" : "strokeToken";
  const style = styles ? "componentStyle" : "props.style";
  return [
    header,
    ...(styles?.attribution ?? [attribution(license)]).map((detail) => `// ${detail}`),
    'import * as React from "react";',
    'import type { IconProps } from "./types.js";',
    ...(styles ? ['import { layoutStyle, renderInlineStates } from "./iconfn-interaction.js";'] : []),
    "",
    styles?.declaration ?? (withIds
      ? `const bodyParts = ${JSON.stringify(instanceParts)};`
      : `const body = ${JSON.stringify(icon.body)};`),
    ...(styles ? [`type Props = IconProps & { ${styles.props.join(" ")} };`] : []),
    "",
    sizeLookup,
    strokeLookup,
    "",
    `const Component = /* @__PURE__ */ React.forwardRef<SVGSVGElement, ${styles ? "Props" : "IconProps"}>(function renderIcon(`,
    `  { ${styles ? `variant = ${styles.default}, hoverVariant, activeVariant, ` : ""}size = "1em", width, height, stroke, title, tabIndex, children: _children, ...props },`,
    "  ref,",
    ") {",
    ...(styles ? [`  const selected = ${styles.selection};`] : []),
    ...(withIds ? [
      '  const instance = React.useId().replace(/[^a-z0-9]/gi, character => "_" + character.charCodeAt(0).toString(16) + "_");',
      `  const body = ${styles ? "selected.parts" : "bodyParts"}.join("iconfn-${name}-" + instance + "-");`,
    ] : styles ? ["  const body = selected.parts[0];"] : []),
    "  const iconSize = resolveSize(size);",
    "  const strokeToken = resolveStroke(stroke);",
    ...(styles ? [
      `  const interaction = renderInlineStates(artwork, selected, hoverVariant, activeVariant, ${withIds ? `"iconfn-${name}-" + instance + "-"` : '""'}, props.viewBox, props.preserveAspectRatio);`,
      "  const layout = layoutStyle(interaction?.aspectRatio, width ?? iconSize, height ?? iconSize);",
      "  const componentStyle = layout ? { ...layout, ...props.style } : props.style;",
      ...(hasTokenStroke ? ["  const tokenWidth = (interaction?.tokenStroke ?? selected.tokenStroke) ? strokeToken : undefined;"] : []),
    ] : []),
    '  const safeTitle = title?.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");',
    "  return (",
    "    <svg",
    "      {...props}",
    "      ref={ref}",
    '      xmlns="http://www.w3.org/2000/svg"',
    ...((styles?.hasXlink ?? icon.body.includes("xlink:href=")) ? ['      xmlnsXlink="http://www.w3.org/1999/xlink"'] : []),
    `      viewBox={${styles ? "interaction ? undefined : props.viewBox ?? selected.viewBox" : `props.viewBox ?? "0 0 ${icon.width} ${icon.height}"`}}`,
    ...(styles ? [
      "      data-iconfn-interaction={interaction?.flags}",
      "      preserveAspectRatio={interaction ? undefined : props.preserveAspectRatio}",
    ] : []),
    "      width={width === undefined ? iconSize : width}",
    "      height={height === undefined ? iconSize : height}",
    "      stroke={strokeToken ? undefined : stroke}",
    ...(hasTokenStroke ? [
      `      strokeWidth={${styles ? "(interaction ? undefined : tokenWidth)" : tokenWidth} ?? props.strokeWidth}`,
      `      style={${tokenWidth} ? { ...${style}, "${strokeProperty}": ${tokenWidth} } as React.CSSProperties : ${style}}`,
    ] : styles ? ["      style={componentStyle}"] : []),
    '      role={title ? "img" : props.role}',
    '      aria-hidden={title ? props["aria-hidden"] : true}',
    '      focusable={title ? props.focusable : "false"}',
    "      tabIndex={title ? tabIndex : undefined}",
    `      dangerouslySetInnerHTML={{ __html: (title ? "<title>" + safeTitle + "</title>" : "") + ${styles ? "(interaction?.markup ?? body)" : "body"} }}`,
    "    />",
    "  );",
    "});",
    "",
    `export { Component as ${name} };`,
    "",
  ].join("\n");
}

export const emitReact: Emitter = (icons) => {
  return [
    ...icons.map((icon) => ({ path: componentFile("react", icon.name), contents: component(icon) })),
    ...(icons.some(({ family }) => family) ? interactionFiles : []),
    { path: "types.ts", contents: types },
    {
      path: "index.ts",
      contents: [
        header,
        ...icons.map(({ name }) => `export { ${name} } from "./${name}.js";`),
        `export type IconName = ${icons.map(({ name }) => JSON.stringify(name)).join(" | ") || "never"};`,
        "",
      ].join("\n"),
    },
  ];
};
