import { generatedBy, svgAttribution } from "../generate/headers.js";
import type { Emitter } from "./index.js";
import { reactSpriteComponent } from "./sprite-react.js";
import { svelteSpriteComponent } from "./sprite-svelte.js";
import { interactionFiles } from "./interaction.js";

export function symbolName(name: string): string {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

export const emitSprite: Emitter = (icons, { spriteUrl = "./sprite.svg" }) => {
  const families = Object.fromEntries(icons.flatMap(({ name, family }) => {
    if (!family) return [];
    const id = symbolName(name);
    return [[id, Object.fromEntries(Object.keys(family.variants).map((variant) => [
      variant, variant === family.default ? id : `${id}--${variant}`,
    ] as const))] as const];
  }));
  const hasFamilies = Object.keys(families).length > 0;
  const defaults = icons.map(({ name, icon, license, tokenStroke }) => ({ id: symbolName(name), icon, license, tokenStroke }));
  const symbols = [...defaults, ...icons.flatMap(({ name, family }) => Object.entries(family?.variants ?? {})
    .filter(([variant]) => variant !== family?.default)
    .map(([variant, artwork]) => ({ ...artwork, id: families[symbolName(name)][variant] })))];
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
    hasFamilies
      ? `export type IconName = ${defaults.map(({ id }) => JSON.stringify(id)).join(" | ")};`
      : "export type IconName = keyof typeof sizes;",
    "export const iconSizes: Readonly<Record<string, { width: number; height: number; tokenStroke?: true } | undefined>> = sizes;",
    "",
  ].join("\n");
  const variants = hasFamilies ? [{
    path: "variants.ts",
    contents: [
      `// ${generatedBy}`,
      'import type { IconName } from "./index.js";',
      'import { findVariant } from "./iconfn-interaction.js";',
      `const variants = ${JSON.stringify(families, null, 2)} as const;`,
      "type States<Variant = never> = { variant?: Variant; hoverVariant?: Variant; activeVariant?: Variant };",
      "export type IconVariant = ({ name: IconName } & States) | {",
      "  [Name in keyof typeof variants]: { name: Name } & States<keyof (typeof variants)[Name]>;",
      "}[keyof typeof variants];",
      "export function findSymbol(name: IconName, variant?: string): string | undefined {",
      "  const family = findVariant<Readonly<Record<string, string>>>(variants, name);",
      "  return family ? findVariant(family, variant) : undefined;",
      "}",
      "",
    ].join("\n"),
  }] : [];
  return [
    { path: "sprite.svg", contents: svg },
    { path: "index.ts", contents: index },
    ...variants,
    ...(hasFamilies ? interactionFiles(icons) : []),
    { path: "Icon.tsx", contents: reactSpriteComponent(hasFamilies) },
    { path: "Icon.svelte", contents: svelteSpriteComponent(hasFamilies) },
  ];
};
