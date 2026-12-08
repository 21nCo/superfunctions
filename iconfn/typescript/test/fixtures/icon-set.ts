import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export function setFiles(project: string, prefix: string) {
  return join(project, "node_modules", "@iconify-json", prefix);
}

export function fixtureSet(
  project: string, prefix: string, spdx: string, data: Record<string, unknown>, version = "1.0.0",
): void {
  const directory = setFiles(project, prefix);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: `@iconify-json/${prefix}`, version }));
  writeFileSync(join(directory, "icons.json"), JSON.stringify({ prefix, width: 16, height: 24, ...data }));
  writeFileSync(join(directory, "info.json"), JSON.stringify({
    name: `Example ${prefix}`,
    author: { name: "Example Author", url: "https://example.com/author" },
    license: { spdx, title: spdx, url: "https://example.com/license" },
  }));
}

export function writeFrameworkFixture(project: string, framework: "react" | "svelte", sprite = false): string {
  fixtureSet(project, "fixture", "CC-BY-4.0", {
    icons: {
      shape: { body: '<defs><path id="shape"/></defs><use href="#shape" fill="url(#shape)"/>' },
      arrow: { body: '<path d="M0 0h8" stroke="currentColor" stroke-width="2"/>' },
    },
    aliases: { turned: { parent: "arrow", rotate: 1 } },
  });
  fixtureSet(project, "plain", "MIT", { icons: { mark: { body: "<circle/>" } } });
  const configFile = join(project, "iconfn.config.json");
  writeFileSync(configFile, JSON.stringify({
    icons: ["plain:mark", "fixture:turned", "fixture:shape"],
    targets: [{ framework, outDir: "generated" }, ...(sprite ? [{ framework: "sprite", outDir: "sprite" }] : [])],
    ...(sprite ? { spriteUrl: "/assets/icons.svg?v=2" } : {}),
  }));
  return configFile;
}

export function aggregateFixtureSet(project: string, prefix: string, data: Record<string, unknown>): string {
  const directory = join(project, "node_modules", "@iconify", "json");
  mkdirSync(join(directory, "json"), { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({
    name: "@iconify/json", version: "1.0.0", license: "MIT", exports: { "./*": "./*" },
  }));
  writeFileSync(join(directory, "collections.json"), JSON.stringify({
    [prefix]: { name: "Fixture icons", license: { title: "CC BY", spdx: "CC-BY-4.0" }, author: { name: "Example" } },
  }));
  const icons = join(directory, "json", `${prefix}.json`);
  writeFileSync(icons, JSON.stringify({ prefix, width: 16, height: 24, ...data }));
  return icons;
}

const require = createRequire(import.meta.url);

export function linkFixturePackage(project: string, name: string, resolver: NodeRequire = require): void {
  const link = join(project, "node_modules", name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(dirname(resolver.resolve(`${name}/package.json`)), link, "junction");
}

export function linkIconifyTools(project: string): void {
  linkFixturePackage(project, "@iconify/tools");
}
