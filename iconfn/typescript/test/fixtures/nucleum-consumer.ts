import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import type { DeclaredIconFnConfig } from "../../src/config.js";
import { fixtureSet } from "./icon-set.js";

export function createNucleumConsumer(project: string) {
  const outline = '<path d="M2 2h12v10l-6 2-6-2z" fill="none" stroke="currentColor"/>';
  const solid = '<path d="M2 2h12v10l-6 2-6-2z" fill="currentColor"/>';
  const secondary = '<path d="M0 0h8v16H0z"';
  const primary = '<path d="M8 0h8v16H8z"';
  fixtureSet(project, "ph", "MIT", { width: 16, height: 16, icons: {
    bookmark: { body: outline },
    "bookmark-fill": { body: solid },
    "bookmark-duotone": { body: `<g fill="currentColor">${secondary} opacity=".2"/>${primary}/></g>` },
    "bookmark-mini": { body: '<circle cx="6" cy="6" r="5" fill="currentColor"/>', width: 12, height: 12 },
    "bookmark-micro": { body: '<rect width="8" height="8" fill="currentColor"/>', width: 8, height: 8 },
  } });
  fixtureSet(project, "lucide", "ISC", { icons: {
    bookmark: { body: '<rect width="16" height="24" fill="currentColor"/>' },
    heart: { body: '<path d="M8 14 2 8Q0 2 5 2l3 3 3-3q5 0 3 6Z" fill="currentColor"/>' },
  } });
  fixtureSet(project, "solar", "MIT", { width: 16, height: 16, icons: {
    "heart-bold-duotone": { body: `<g fill="currentColor" opacity=".5">${secondary}/></g>${primary} fill="currentColor"/>` },
  } });
  const configPath = join(project, "iconfn.config.json");
  const spriteUrl = "/icons/sprite.svg";
  const variants = {
    outline: "ph:bookmark",
    solid: "ph:bookmark-fill",
    duotone: "ph:bookmark-duotone",
    mini: "ph:bookmark-mini",
    micro: "ph:bookmark-micro",
  };
  const config: DeclaredIconFnConfig = {
    icons: [{ name: "Bookmark" }, { name: "Heart" }],
    targets: [
      { framework: "react", outDir: "react", importPath: "./react/index.js" },
      { framework: "sprite", outDir: "sprite" },
    ],
    spriteUrl,
    check: { include: ["App.tsx"] },
    iconSets: {
      default: "lucide",
      selected: "phosphor",
      mappings: {
        phosphor: { Bookmark: { default: "outline", variants } },
        lucide: {
          Bookmark: { default: "outline", variants: { ...variants, outline: "lucide:bookmark" } },
          Heart: "lucide:heart",
        },
      },
      overrides: {
        Heart: { default: "duotone", variants: { duotone: "solar:heart-bold-duotone" } },
      },
    },
  };

  const writeConfig = (selected: string) => {
    writeFileSync(configPath, JSON.stringify({ ...config, iconSets: { ...config.iconSets, selected } }));
  };
  writeConfig("phosphor");
  writeFileSync(join(project, "App.tsx"), [
    'import type { CSSProperties } from "react";',
    'import { Bookmark, Heart } from "./react/index.js";',
    'import { Icon } from "./sprite/Icon.js";',
    'import "./sprite/iconfn-interaction.css";',
    'export const App = () => (',
    '  <main style={{ "--iconfn-secondary-color": "red" } as CSSProperties}>',
    '    <button aria-label="Bookmark"><Icon name="bookmark" hoverVariant="duotone" activeVariant="micro" /></button>',
    '    <Bookmark title="Default bookmark" />',
    '    <Bookmark title="Solid bookmark" variant="solid" />',
    '    <Bookmark title="Mini bookmark" variant="mini" />',
    '    <Heart title="Heart" />',
    '    <Icon name="heart" />',
    '  </main>',
    ');',
  ].join("\n"));
  return { configPath, spriteUrl, writeConfig };
}

export async function renderNucleumConsumer(project: string) {
  const require = createRequire(import.meta.url);
  const { createElement } = require("react") as typeof import("react");
  const { renderToStaticMarkup } = require("react-dom/server") as {
    renderToStaticMarkup: (element: ReturnType<typeof createElement>) => string;
  };
  const { outputFiles, metafile } = await build({
    absWorkingDir: project, entryPoints: ["App.tsx"], bundle: true, platform: "node",
    format: "cjs", outdir: "compiled", jsx: "automatic", packages: "external", write: false, metafile: true,
    tsconfigRaw: { compilerOptions: { jsxImportSource: "react" } },
  });
  const script = outputFiles.find(({ path }) => path.endsWith(".js"))!;
  const css = outputFiles.find(({ path }) => path.endsWith(".css"))!.text;
  const module = { exports: {} as { App: import("react").FunctionComponent } };
  new Function("module", "exports", "require", script.text)(module, module.exports, require);
  const imports = Object.values(metafile.outputs).flatMap((output) => output.imports)
    .filter(({ external }) => external).map(({ path }) => path);
  return { html: renderToStaticMarkup(createElement(module.exports.App)), css, imports };
}
