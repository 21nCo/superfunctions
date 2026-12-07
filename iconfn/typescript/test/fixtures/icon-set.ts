import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function setFiles(project: string, prefix: string) {
  return join(project, "node_modules", "@iconify-json", prefix);
}

export function fixtureSet(project: string, prefix: string, spdx: string, data: Record<string, unknown>): void {
  const directory = setFiles(project, prefix);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: `@iconify-json/${prefix}`, version: "1.0.0" }));
  writeFileSync(join(directory, "icons.json"), JSON.stringify({ prefix, width: 16, height: 24, ...data }));
  writeFileSync(join(directory, "info.json"), JSON.stringify({
    name: `Example ${prefix}`,
    author: { name: "Example Author", url: "https://example.com/author" },
    license: { spdx, title: spdx, url: "https://example.com/license" },
  }));
}
