import { attribution, generatedBy } from "../generate/headers.js";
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

function component({ name, icon, license, instanceParts }: PreparedIcon): string {
  const withIds = instanceParts.length > 1;
  return [
    header,
    `// ${attribution(license)}`,
    'import * as React from "react";',
    'import type { IconProps } from "./types.js";',
    "",
    withIds
      ? `const bodyParts = ${JSON.stringify(instanceParts)};`
      : `const body = ${JSON.stringify(icon.body)};`,
    "",
    "const Component = /* @__PURE__ */ React.forwardRef<SVGSVGElement, IconProps>(function renderIcon(",
    '  { size = "1em", width = size, height = size, title, tabIndex, children: _children, ...props },',
    "  ref,",
    ") {",
    ...(withIds ? [
      '  const instance = React.useId().replace(/[^a-z0-9]/gi, character => "_" + character.charCodeAt(0).toString(16) + "_");',
      `  const body = bodyParts.join("iconfn-${name}-" + instance + "-");`,
    ] : []),
    '  const safeTitle = title?.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");',
    "  return (",
    "    <svg",
    "      {...props}",
    "      ref={ref}",
    '      xmlns="http://www.w3.org/2000/svg"',
    ...(icon.body.includes("xlink:href=") ? ['      xmlnsXlink="http://www.w3.org/1999/xlink"'] : []),
    `      viewBox={props.viewBox ?? "0 0 ${icon.width} ${icon.height}"}`,
    "      width={width}",
    "      height={height}",
    '      role={title ? "img" : props.role}',
    '      aria-hidden={title ? props["aria-hidden"] : true}',
    '      focusable={title ? props.focusable : "false"}',
    "      tabIndex={title ? tabIndex : undefined}",
    '      dangerouslySetInnerHTML={{ __html: (title ? "<title>" + safeTitle + "</title>" : "") + body }}',
    "    />",
    "  );",
    "});",
    "",
    `export { Component as ${name} };`,
    "",
  ].join("\n");
}

export function validateReactComponentName(name: string): void {
  if (/^(?:index|types)$/i.test(name)) {
    throw new Error(`React target reserves the component name "${name}". Use a different name in the config.`);
  }
}

export const emitReact: Emitter = (icons) => {
  for (const { name } of icons) validateReactComponentName(name);

  return [
    ...icons.map((icon) => ({ path: `${icon.name}.tsx`, contents: component(icon) })),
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
