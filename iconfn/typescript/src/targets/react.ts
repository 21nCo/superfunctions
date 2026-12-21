import { attribution, generatedBy } from "../generate/headers.js";
import { componentFile } from "./component-file.js";
import { familyComponentData } from "./family.js";
import { interactionFiles } from "./interaction.js";
import { componentIdPrefix, inheritedStrokeProperty, sizeLookup, strokeLookup, strokeProperty } from "../component-tokens.js";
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

function component({
  name, icon, license, instanceParts, tokenStroke, scopedStroke, visibleScopedStroke, timedIds = false, family,
}: PreparedIcon): string {
  const styles = family && familyComponentData(family);
  const revealed = !styles && scopedStroke;
  const withIds = styles?.hasIds ?? instanceParts.length > 1;
  const hasTokenStroke = styles?.hasTokenStroke ?? (tokenStroke || !!revealed);
  const tokenWidth = styles || revealed ? "tokenWidth" : "strokeToken";
  const rootWidth = styles ? "(interaction ? undefined : tokenWidth)" : tokenWidth;
  const widthProperty = revealed && !visibleScopedStroke ? inheritedStrokeProperty : strokeProperty;
  const revealStyle = visibleScopedStroke
    ? `, ...(props.style == null ? { "${inheritedStrokeProperty}": ${tokenWidth} } : {})` : "";
  const idPrefix = componentIdPrefix(name, timedIds);
  const separator = timedIds ? "_" : "-";
  return [
    header,
    ...(styles?.attribution ?? [attribution(license)]).map((detail) => `// ${detail}`),
    'import * as React from "react";',
    'import type { IconProps } from "./types.js";',
    ...(styles ? ['import { layoutFlags, renderInlineStates } from "./iconfn-interaction.js";'] : []),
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
      `  const body = ${styles ? "selected.parts" : "bodyParts"}.join("${idPrefix}" + instance + "${separator}");`,
    ] : styles ? ["  const body = selected.parts[0];"] : []),
    "  const iconSize = resolveSize(size);",
    "  const strokeToken = resolveStroke(stroke);",
    ...(revealed ? [visibleScopedStroke
      ? "  const tokenWidth = strokeToken;" : "  const tokenWidth = props.style == null ? strokeToken : undefined;"] : []),
    ...(styles ? [
      `  const interaction = renderInlineStates(artwork, selected, hoverVariant, activeVariant, ${withIds ? `"iconfn-${name}-" + instance + "-"` : '""'}, props.viewBox, props.preserveAspectRatio);`,
      ...(hasTokenStroke ? ["  const tokenWidth = (interaction?.tokenStroke ?? selected.tokenStroke) ? strokeToken : undefined;"] : []),
    ] : []),
    '  const safeTitle = title?.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");',
    ...(revealed ? [
      '  const markup = React.useMemo(() => ({ __html: (safeTitle ? "<title>" + safeTitle + "</title>" : "") + body }), [safeTitle, body]);',
    ] : []),
    "  return (",
    "    <svg",
    "      {...props}",
    "      ref={ref}",
    '      xmlns="http://www.w3.org/2000/svg"',
    ...((styles?.hasXlink ?? icon.body.includes("xlink:href=")) ? ['      xmlnsXlink="http://www.w3.org/1999/xlink"'] : []),
    `      viewBox={${styles ? "props.viewBox ?? (interaction ? undefined : selected.viewBox)" : `props.viewBox ?? "0 0 ${icon.width} ${icon.height}"`}}`,
    ...(styles ? [
      "      data-iconfn-interaction={interaction?.flags}",
      "      data-iconfn-ratio={interaction?.aspectRatio}",
      "      data-iconfn-auto={interaction && layoutFlags(width ?? iconSize, height ?? iconSize)}",
      "      preserveAspectRatio={interaction && props.viewBox == null ? undefined : props.preserveAspectRatio}",
    ] : []),
    "      width={width === undefined ? iconSize : width}",
    "      height={height === undefined ? iconSize : height}",
    "      stroke={strokeToken ? undefined : stroke}",
    ...(hasTokenStroke ? [
      // Revealed artwork scopes the token, so the root keeps the caller width.
      ...(revealed && !visibleScopedStroke ? [] : [`      strokeWidth={${rootWidth} ?? props.strokeWidth}`]),
      `      style={${tokenWidth} ? { ...props.style, "${widthProperty}": ${tokenWidth}${revealStyle} } as React.CSSProperties : props.style}`,
    ] : []),
    '      role={title ? "img" : props.role}',
    '      aria-hidden={title ? props["aria-hidden"] : true}',
    '      focusable={title ? props.focusable : "false"}',
    "      tabIndex={title ? tabIndex : undefined}",
    revealed
      ? "      dangerouslySetInnerHTML={markup}"
      : `      dangerouslySetInnerHTML={{ __html: (title ? "<title>" + safeTitle + "</title>" : "") + ${styles ? "(interaction?.markup ?? body)" : "body"} }}`,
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
    ...(icons.some(({ family }) => family) ? interactionFiles(icons) : []),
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
