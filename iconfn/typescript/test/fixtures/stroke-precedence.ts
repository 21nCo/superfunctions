import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compile } from "svelte/compiler";
import ts from "typescript";
import { generate } from "../../src/generate/core.js";
import { fixtureSet, linkFixturePackage } from "./icon-set.js";

const line = (y: number) => `d="M10 ${y}H110"`;
const hidden = 'display="none"';
const current = 'stroke="currentColor"';
const fixed = `<path class="fixed" ${line(110)} stroke="red" stroke-width="6"/>`;
const literalDefinitions = `<defs><path id="literal" ${line(30)} ${current} stroke-width="2"/>`
  + `<path id="fixed" ${line(110)} stroke="red" stroke-width="6"/></defs>`
  + `<use class="literal" href="#literal" ${hidden}/><use class="fixed" href="#fixed" ${hidden}/>`;

/** Rendered elements have the class "inherited", "literal" or "fixed" to select their expected width. */
export const strokeArtwork = {
  // Visible tokens also apply to literal widths on fixed-colour siblings.
  Visible: `<path class="inherited" ${line(10)} ${current}/><path class="literal" ${line(30)} ${current} stroke-width="2"/>`
    + fixed.replace('"fixed"', '"literal"'),
  Hidden: `<path class="inherited" ${line(10)} ${current} ${hidden}/>${fixed}`,
  HiddenMixed: `<path class="inherited" ${line(10)} ${current} ${hidden}/>`
    + `<path class="literal" ${line(30)} ${current} ${hidden} stroke-width="2"/>${fixed}`,
  VisibleReferences: `<defs><path id="leaf" ${line(30)} stroke-width="2"/></defs>`
    + `<use class="literal" href="#leaf" ${current}/><path class="inherited" ${line(10)} ${current}/>${fixed}`,
  VisibleWithHiddenReference: literalDefinitions + `<path class="inherited" ${line(10)} ${current}/>`,
  LiteralDefinition: literalDefinitions,
  // More than one inherited path keeps separate token-on and token-off markup.
  SharedInheritance: literalDefinitions
    + `<path class="inherited" ${line(10)} ${current} ${hidden}/><path class="inherited" ${line(50)} ${current} ${hidden}/>`
    + `<g stroke-width="2"><path class="literal" ${line(70)} ${current} ${hidden}/></g>`,
  // Both copies use one definition, but only the currentColor copy takes the token.
  SharedDefinition: `<defs><path id="shared" ${line(30)} stroke-width="6"/></defs>`
    + `<use class="literal" href="#shared" ${current} ${hidden}/><use class="fixed" href="#shared" y="80" stroke="red" ${hidden}/>`
    + `<path class="inherited" ${line(10)} ${current} ${hidden}/><path class="inherited" ${line(70)} ${current} ${hidden}/>`,
};
export type StrokeArtwork = keyof typeof strokeArtwork;

export const callerWidths = [undefined, 3, "calc(1px + 2px)"] as const;

const reference = (name: string) => name.replace(/[A-Z]/g, (letter, index) => `${index ? "-" : ""}${letter.toLowerCase()}`);

export interface StrokeRendering {
  name: StrokeArtwork;
  width: typeof callerWidths[number];
  markup: string;
}

export async function generateStrokeArtwork(project: string, artwork: Record<string, string> = strokeArtwork): Promise<void> {
  const names = Object.keys(artwork);
  fixtureSet(project, "fixture", "MIT", {
    width: 120, height: 120,
    icons: Object.fromEntries(names.map((name) => [reference(name), { body: artwork[name] }])),
  });
  const config = join(project, "iconfn.config.json");
  writeFileSync(config, JSON.stringify({
    icons: names.map((name) => ({ name, icon: `fixture:${reference(name)}` })),
    targets: ["react", "svelte"].map((framework) => ({ framework, outDir: framework })),
  }));
  await generate(config);
}

const names = Object.keys(strokeArtwork) as StrokeArtwork[];
const cases = names.flatMap((name) => callerWidths.map((width) => ({ name, width })));

function compileStrokeArtwork(project: string, framework: "react" | "svelte"): void {
  const compiled = join(project, `compiled-${framework}`);
  mkdirSync(compiled);
  for (const name of names) {
    const filename = join(project, framework, `${name}.${framework === "react" ? "tsx" : "svelte"}`);
    const source = readFileSync(filename, "utf8");
    writeFileSync(join(compiled, `${name}.${framework === "react" ? "cjs" : "mjs"}`), framework === "react"
      ? ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      }).outputText
      : compile(source, { filename, generate: "server" }).js.code);
  }
}

/** Add every artwork, its cases and the width assertions to a server-rendering fixture project. */
export async function addStrokeArtwork(project: string, framework: "react" | "svelte"): Promise<void> {
  const directory = join(project, "strokes");
  mkdirSync(directory);
  await generateStrokeArtwork(directory);
  compileStrokeArtwork(directory, framework);
  writeFileSync(join(directory, "cases.json"), JSON.stringify(cases));
  copyFileSync(new URL("./stroke-widths.cjs", import.meta.url), join(directory, "stroke-widths.cjs"));
}

/** Server-render every artwork with a strong token and each caller width. */
export function renderStrokeArtwork(project: string, framework: "react" | "svelte"): StrokeRendering[] {
  compileStrokeArtwork(project, framework);
  for (const name of framework === "react" ? ["react", "react-dom"] : ["svelte"]) linkFixturePackage(project, name);
  const script = framework === "react" ? [
    'import { createElement } from "react";',
    'import { renderToStaticMarkup } from "react-dom/server";',
    "const view = async (name, width) => renderToStaticMarkup(createElement((await import(`./compiled-react/${name}.cjs`)).default[name],",
    '  { size: 120, stroke: "strong", strokeWidth: width }));',
  ] : [
    'import { render } from "svelte/server";',
    "const view = async (name, width) => render((await import(`./compiled-svelte/${name}.mjs`)).default,",
    '  { props: { size: 120, stroke: "strong", "stroke-width": width } }).body;',
  ];
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", [
    ...script,
    "const markup = [];",
    `for (const { name, width } of ${JSON.stringify(cases)}) markup.push(await view(name, width));`,
    "console.log(JSON.stringify(markup));",
  ].join("\n")], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
  const markup = JSON.parse(output) as string[];
  return cases.map((entry, index) => ({ ...entry, markup: markup[index] }));
}
