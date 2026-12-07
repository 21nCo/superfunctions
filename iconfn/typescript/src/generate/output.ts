import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isWithinDirectory } from "../paths.js";
import type { GeneratedFile } from "../targets/index.js";
import { isGenerated } from "./headers.js";

export interface OutputTarget {
  directory: string;
  icons: GeneratedFile[];
  notices: GeneratedFile[];
}

type OutputWrite = GeneratedFile & { previousName?: string };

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
  const foldedNames = new Map(Array.from(expected.keys(), (name) => [name.toLowerCase(), name]));
  const matched = new Set<string>();
  const existing = new Map<string, { name: string; contents: string }>();
  const remove: string[] = [];
  const entries = directoryEntries(target.directory);
  const actualNames = new Set(entries.map(({ name }) => name));
  for (const entry of entries) {
    const match = foldedNames.get(entry.name.toLowerCase());
    if (!match && !/\.(?:svg|ts|tsx|svelte|json|txt)$/.test(entry.name)) continue;
    const path = join(target.directory, entry.name);
    const contents = entry.isFile() ? readFileSync(path, "utf8") : undefined;
    const owned = contents !== undefined && isGenerated(contents);
    const destination = match && join(target.directory, match);
    let same = match === entry.name;
    if (destination && match && !same && !actualNames.has(match)) {
      const file = lstatSync(path, { bigint: true });
      const planned = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
      same = planned !== undefined && planned.dev === file.dev && planned.ino === file.ino;
    }
    if (match && same) {
      matched.add(match);
      if (!owned && !check) throw new Error(`Generated output would overwrite ${path}`);
      if (owned) existing.set(match, { name: entry.name, contents });
    } else if (owned) {
      remove.push(path);
    }
  }
  for (const name of expected.keys()) {
    if (!check && !matched.has(name) && lstatSync(join(target.directory, name), { throwIfNoEntry: false })) {
      throw new Error(`Generated output would overwrite ${join(target.directory, name)}`);
    }
  }
  const writes = (files: GeneratedFile[]): OutputWrite[] => files.flatMap((file) => {
    const old = existing.get(file.path);
    if (old?.name === file.path && old.contents === file.contents) return [];
    return [{ ...file, previousName: old?.name }];
  });
  return { ...target, icons: writes(target.icons), notices: writes(target.notices), remove };
}

function replaceFile(temp: string, destination: string, previousPath?: string): void {
  if (!previousPath) {
    renameSync(temp, destination);
    return;
  }
  // Some filesystems retain the old spelling when a rename replaces a file.
  // Move that generated entry aside so the replacement gets its new spelling.
  const backup = `${temp}.previous`;
  renameSync(previousPath, backup);
  try {
    renameSync(temp, destination);
  } catch (error) {
    renameSync(backup, previousPath);
    throw error;
  }
  rmSync(backup);
}

function atomicWrite(directory: string, { path, contents, previousName }: OutputWrite): void {
  const temp = join(directory, `.iconfn-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx");
  try {
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    const previousPath = previousName && previousName !== path ? join(directory, previousName) : undefined;
    replaceFile(temp, join(directory, path), previousPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function applyOutputs(targets: OutputTarget[], check: boolean): string[] {
  const directories = targets.map(({ directory }) => directory);
  for (const { directory, icons, notices } of targets) {
    for (const { path } of [...icons, ...notices]) {
      const file = join(directory, path);
      if (directories.some((output) => isWithinDirectory(file.toLowerCase(), output.toLowerCase()))) {
        throw new Error(`Generated file ${file} overlaps an output directory`);
      }
    }
  }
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
