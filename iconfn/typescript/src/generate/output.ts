import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync,
  writeFileSync, type BigIntStats } from "node:fs";
import { join, sep } from "node:path";
import { isPortableOutputName } from "../paths.js";
import type { GeneratedFile } from "../targets/index.js";
import { isGenerated } from "./headers.js";

export interface OutputTarget {
  directory: string;
  icons: GeneratedFile[];
  notices: GeneratedFile[];
}

interface LockOutput {
  directory: string;
  path: string;
  previous?: string;
  pending: string;
  complete: string;
  rollback: string;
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

// Reject ambiguous target paths on every filesystem, including paths that do
// not exist yet and directories whose case rules differ from their parent's.
function portableName(name: string): string {
  return name.normalize("NFKD").toLowerCase().toUpperCase()
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[. ]+$/, "");
}

function mayContainPath(directory: string[], path: string[]): boolean {
  return directory.length <= path.length && directory.every((part, index) => part === path[index]);
}

function inspect(target: OutputTarget, check: boolean) {
  const expected = new Map([...target.icons, ...target.notices].map((file) => [file.path, file.contents]));
  const foldedNames = new Map(Array.from(expected.keys(), (name) => [portableName(name), name]));
  const matched = new Set<string>();
  const existing = new Map<string, { name: string; contents: string }>();
  const remove: string[] = [];
  const entries = directoryEntries(target.directory);
  const actualNames = new Set(entries.map(({ name }) => name));
  for (const entry of entries) {
    const match = foldedNames.get(portableName(entry.name));
    const path = join(target.directory, entry.name);
    let same = match === entry.name;
    if (match && !same && !actualNames.has(match)) {
      const destination = lookup(join(target.directory, match));
      same = destination !== undefined && sameEntry(destination, lookup(path));
    }
    if (!same && !/\.(?:svg|ts|tsx|svelte|json|txt|css)$/.test(entry.name)) continue;
    const contents = entry.isFile() ? readFileSync(path, "utf8") : undefined;
    const owned = contents !== undefined && isGenerated(contents);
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

function withStagedWrite(directory: string, contents: string, apply: (temp: string) => void): void {
  const temp = join(directory, `.iconfn-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx");
  try {
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    apply(temp);
  } finally {
    rmSync(temp, { force: true });
  }
}

function atomicWrite(directory: string, { path, contents, previousName }: OutputWrite): void {
  withStagedWrite(directory, contents, (temp) => {
    const destination = join(directory, path);
    if (previousName && previousName !== path) {
      // Rename the existing file to fix its spelling before replacing its
      // contents. An interrupted replacement leaves one complete public file.
      renameSync(join(directory, previousName), destination);
    }
    renameSync(temp, destination);
  });
}

function assertLockContents(path: string, expected?: string): void {
  const entry = lookup(path);
  const matches = expected === undefined ? !entry : entry?.isFile() && readFileSync(path, "utf8") === expected;
  if (!matches) throw new Error(`IconFn lock file ${path} changed during generation. Retry generation.`);
}

function applyWithLock(lock: LockOutput, lockPath: string, applyTargets: () => void): void {
  const { directory, previous, pending, complete, rollback } = lock;
  // A group member can finish an already-approved update by replacing the
  // lock in its writable parent, even when the lock itself is read-only.
  if (previous !== undefined && previous !== pending) accessSync(lockPath, constants.W_OK);

  withStagedWrite(directory, complete, (finished) => {
    withStagedWrite(directory, rollback, (before) => {
      if (previous === pending) {
        assertLockContents(lockPath, previous);
      } else {
        // Publish the new pins and their recovery flag together before touching outputs.
        withStagedWrite(directory, pending, (staged) => {
          assertLockContents(lockPath, previous);
          renameSync(staged, lockPath);
        });
      }
      try {
        applyTargets();
      } catch (error) {
        if (rollback !== pending) {
          assertLockContents(lockPath, pending);
          renameSync(before, lockPath);
        }
        throw error;
      }
      // If publication fails here, the new pins and recovery flag are still available.
      assertLockContents(lockPath, pending);
      renameSync(finished, lockPath);
    });
  });
}

export function applyOutputs(targets: OutputTarget[], check: boolean, lock: LockOutput): string[] {
  const destinations: string[][] = [];
  for (const { directory } of targets) {
    const destination = directory.split(sep).map(portableName);
    if (destinations.some((other) => other.length === destination.length && mayContainPath(other, destination))) {
      throw new Error(`Targets share output directory ${directory}`);
    }
    destinations.push(destination);
  }
  for (const { directory, icons, notices } of targets) {
    for (const { path } of [...icons, ...notices]) {
      if (!isPortableOutputName(path)) {
        throw new Error(`Generated filename ${path} is not portable across filesystems`);
      }
      const file = join(directory, path);
      const fileParts = file.split(sep).map(portableName);
      if (destinations.some((output) => mayContainPath(fileParts, output))) {
        throw new Error(`Generated file ${file} overlaps an output directory`);
      }
    }
  }
  const lockPath = join(lock.directory, lock.path);
  const lockParts = lockPath.split(sep).map(portableName);
  if (destinations.some((output) => mayContainPath(lockParts, output))) {
    throw new Error(`IconFn lock file ${lockPath} overlaps an output directory`);
  }
  const operations = targets.map((target) => inspect(target, check));
  const changed: string[] = [];
  const applyTargets = () => {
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
  };
  const lockChanged = lock.previous !== lock.complete;
  if (lockChanged) changed.push(lockPath);
  if (check || !lockChanged) applyTargets();
  else applyWithLock(lock, lockPath, applyTargets);
  return changed.sort();
}
