import { generatedBy, svgAttribution } from "../generate/headers.js";
import type { Emitter } from "./index.js";
import { reactSpriteComponent } from "./sprite-react.js";
import { svelteSpriteComponent } from "./sprite-svelte.js";

export function symbolName(name: string): string {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

export const emitSprite: Emitter = (icons, { spriteUrl = "./sprite.svg" }) => {
  const symbols = icons.map(({ name, icon, license, tokenStroke }) => ({
    id: symbolName(name),
    icon,
    license,
    tokenStroke,
  }));
  const xlink = symbols.some(({ icon }) => icon.body.includes('xlink:href=')) ? ' xmlns:xlink="http://www.w3.org/1999/xlink"' : "";
  const svg = [
    `<!-- ${generatedBy}`,
    ...symbols.map(({ license }) => svgAttribution(license)),
    "-->",
    `<svg xmlns="http://www.w3.org/2000/svg"${xlink}>`,
    ...symbols.map(({ id, icon }) => `<symbol id="${id}" viewBox="0 0 ${icon.width} ${icon.height}" overflow="visible">${icon.body}</symbol>`),
    "</svg>",
    "",
  ].join("\n");
  const sizes = Object.fromEntries(symbols.map(({ id, icon, tokenStroke }) => [id, {
    width: icon.width, height: icon.height, ...(tokenStroke ? { tokenStroke } : {}),
  }]));
  const index = [
    `// ${generatedBy}`,
    `export const spriteUrl = ${JSON.stringify(spriteUrl)};`,
    `const sizes = ${JSON.stringify(sizes, null, 2)} as const;`,
    "export type IconName = keyof typeof sizes;",
    "export const iconSizes: Readonly<Record<string, { width: number; height: number; tokenStroke?: true } | undefined>> = sizes;",
    "",
  ].join("\n");
  return [
    { path: "sprite.svg", contents: svg },
    { path: "index.ts", contents: index },
    { path: "Icon.tsx", contents: reactSpriteComponent },
    { path: "Icon.svelte", contents: svelteSpriteComponent },
  ];
};
