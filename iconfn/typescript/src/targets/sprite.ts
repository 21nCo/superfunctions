import { prepareIconBody } from "../generate/body.js";
import { generatedBy, svgAttribution } from "../generate/headers.js";
import type { Emitter } from "./index.js";
import { reactSpriteComponent } from "./sprite-react.js";
import { svelteSpriteComponent } from "./sprite-svelte.js";

function symbolName(name: string): string {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

export const emitSprite: Emitter = (icons, { spriteUrl = "./sprite.svg" }) => {
  const symbols = icons.map(({ name, icon, license }) => ({
    id: symbolName(name),
    viewBox: `0 0 ${icon.width} ${icon.height}`,
    body: prepareIconBody(icon.body, `${icon.prefix}:${icon.name}`, name, { namespaceMissingReferences: true }).body,
    license,
  }));
  const xlink = symbols.some(({ body }) => body.includes('xlink:href=')) ? ' xmlns:xlink="http://www.w3.org/1999/xlink"' : "";
  const svg = [
    `<!-- ${generatedBy}`,
    ...symbols.map(({ license }) => svgAttribution(license)),
    "-->",
    `<svg xmlns="http://www.w3.org/2000/svg"${xlink}>`,
    ...symbols.map(({ id, viewBox, body }) => `<symbol id="${id}" viewBox="${viewBox}">${body}</symbol>`),
    "</svg>",
    "",
  ].join("\n");
  const index = [
    `// ${generatedBy}`,
    `export const spriteUrl = ${JSON.stringify(spriteUrl)};`,
    `export const iconViewBoxes = ${JSON.stringify(Object.fromEntries(symbols.map(({ id, viewBox }) => [id, viewBox])), null, 2)} as const;`,
    "export type IconName = keyof typeof iconViewBoxes;",
    "",
  ].join("\n");
  return [
    { path: "sprite.svg", contents: svg },
    { path: "index.ts", contents: index },
    { path: "Icon.tsx", contents: reactSpriteComponent },
    { path: "Icon.svelte", contents: svelteSpriteComponent },
  ];
};
