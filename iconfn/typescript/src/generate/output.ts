import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GeneratedFile } from "../targets/index.js";
import { isGenerated } from "./headers.js";

export interface OutputTarget {
  directory: string;
  icons: GeneratedFile[];
  notices: GeneratedFile[];
}

function directoryEntries(directory: string) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function inspect(target: OutputTarget, check: boolean) {
  const expected = new Map([...target.icons, ...target.notices].map((file) => [file.path, file.contents]));
  const existing = new Map<string, string>();
  const remove: string[] = [];
  for (const entry of directoryEntries(target.directory)) {
    if (!expected.has(entry.name) && !/\.(?:svg|ts|tsx|svelte|json|txt)$/.test(entry.name)) continue;
    const path = join(target.directory, entry.name);
    const contents = entry.isFile() ? readFileSync(path, "utf8") : undefined;
    const owned = contents !== undefined && isGenerated(contents);
    if (expected.has(entry.name)) {
      if (!owned && !check) throw new Error(`Generated output would overwrite ${path}`);
      if (owned) existing.set(entry.name, contents);
    } else if (owned) {
      remove.push(path);
    }
  }
  const changed = ({ path, contents }: GeneratedFile) => existing.get(path) !== contents;
  return { ...target, icons: target.icons.filter(changed), notices: target.notices.filter(changed), remove };
}

function atomicWrite(directory: string, { path, contents }: GeneratedFile): void {
  const temp = join(directory, `.iconfn-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx");
  try {
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(directory, path));
  } finally {
    rmSync(temp, { force: true });
  }
}

export function applyOutputs(targets: OutputTarget[], check: boolean): string[] {
  const operations = targets.map((target) => inspect(target, check));
  const changed: string[] = [];
  for (const { directory, icons, notices, remove } of operations) {
    if (icons.length + notices.length + remove.length === 0) continue;
    changed.push(...icons.map(({ path }) => join(directory, path)), ...remove,
      ...notices.map(({ path }) => join(directory, path)));
    if (check) continue;
    mkdirSync(directory, { recursive: true });
    for (const file of icons) atomicWrite(directory, file);
    for (const path of remove) rmSync(path);
    for (const file of notices) atomicWrite(directory, file);
  }
  return changed.sort();
}
