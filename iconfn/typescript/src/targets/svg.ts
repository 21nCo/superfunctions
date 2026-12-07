import { attribution, generatedBy } from "../generate/headers.js";
import { componentFile } from "./component-file.js";
import type { Emitter } from "./index.js";

export const emitSvg: Emitter = (icons) => {
  const files = icons.map(({ name, icon, license }) => {
    const header = attribution(license)
      .replace(/[^\u0009\u000a\u000d\u0020-\uD7ff\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "\uFFFD")
      .replace(/-(?=-)/g, "- ");
    const xlink = icon.body.includes("xlink:href=") ? ' xmlns:xlink="http://www.w3.org/1999/xlink"' : "";
    const contents = `<!-- ${generatedBy}\n${header}\n-->\n`
      + `<svg xmlns="http://www.w3.org/2000/svg"${xlink} viewBox="0 0 ${icon.width} ${icon.height}" width="1em" height="1em">${icon.body}</svg>\n`;
    return { path: componentFile("svg", name), contents };
  });
  const index = [
    `// ${generatedBy}`,
    ...icons.map(({ name, license }, position) =>
      `// ${attribution(license)}\nexport const ${name}: string = ${JSON.stringify(files[position].contents)};`),
    `export type IconName = ${icons.map(({ name }) => JSON.stringify(name)).join(" | ") || "never"};`,
    "",
  ].join("\n");
  return [...files, { path: "index.ts", contents: index }];
};
