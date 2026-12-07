import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync,
  writeFileSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, parse, sep } from "node:path";
import { isWithinDirectory } from "../paths.js";
import type { GeneratedFile } from "../targets/index.js";
import { isGenerated } from "./headers.js";

export interface OutputTarget {
  directory: string;
  icons: GeneratedFile[];
  notices: GeneratedFile[];
}

type OutputWrite = GeneratedFile & { previousName?: string };

const lookup = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const sameEntry = (a: BigIntStats, b: BigIntStats | undefined) => b !== undefined && a.dev === b.dev && a.ino === b.ino;

function directoryEntries(directory: string) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function alternateCase(name: string): string {
  return name.replace(/[A-Za-z]/, (letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase());
}

function foldsCase(directory: string): boolean | undefined {
  // Check native lookup on a real name without creating a probe file. A new
  // output directory follows the nearest existing directory's lookup rules.
  let current = directory;
  while (!lookup(current)) current = dirname(current);
  let children: ReturnType<typeof directoryEntries>;
  try {
    children = directoryEntries(current);
  } catch (error) {
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  const sample = children.find(({ name }) => alternateCase(name) !== name);
  if (sample) {
    const swapped = alternateCase(sample.name);
    if (children.some(({ name }) => name === swapped)) return false;
    const original = lookup(join(current, sample.name));
    return original !== undefined && sameEntry(original, lookup(join(current, swapped)));
  }
  const name = basename(current);
  const swapped = alternateCase(name);
  const original = lookup(current);
  return name !== swapped && original !== undefined
    ? sameEntry(original, lookup(join(dirname(current), swapped)))
    : undefined;
}

function mayContainPath(directory: string, path: string): boolean {
  if (isWithinDirectory(directory, path)) return true;
  if (!isWithinDirectory(directory.toLowerCase(), path.toLowerCase())) return false;
  const parentParts = directory.split(sep);
  const pathParts = path.split(sep);
  const difference = parentParts.findIndex((part, index) => part !== pathParts[index]);
  const root = parse(directory).root;
  const sharedDirectory = parentParts.slice(0, difference).join(sep);
  const lookupDirectory = sharedDirectory.length < root.length ? root : sharedDirectory;
  // If lookup rules cannot be observed, refuse only the ambiguous overlap.
  return foldsCase(lookupDirectory) !== false;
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
      same = sameEntry(file, lookup(destination));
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
    if (!check && !matched.has(name) && lookup(join(target.directory, name))) {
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

function atomicWrite(directory: string, { path, contents, previousName }: OutputWrite): void {
  const temp = join(directory, `.iconfn-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx");
  try {
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    const destination = join(directory, path);
    if (previousName && previousName !== path) {
      // Rename the existing file to fix its spelling before replacing its
      // contents. An interrupted replacement leaves one complete public file.
      renameSync(join(directory, previousName), destination);
    }
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function applyOutputs(targets: OutputTarget[], check: boolean): string[] {
  const destinations: string[] = [];
  for (const { directory } of targets) {
    if (destinations.some((other) => other.toLowerCase() === directory.toLowerCase() && mayContainPath(other, directory))) {
      throw new Error(`Targets share output directory ${directory}`);
    }
    destinations.push(directory);
  }
  for (const { directory, icons, notices } of targets) {
    for (const { path } of [...icons, ...notices]) {
      const file = join(directory, path);
      if (destinations.some((output) => mayContainPath(file, output))) {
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
