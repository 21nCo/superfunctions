import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";

import { lstatCurrentEntry, withDescriptor, type WriteDirectory } from "./no-follow-write.js";
import { mkdirAt, openAt, openDirectoryAt } from "./scaffold-at.js";

// Open directories for traversal even when the caller can search them but cannot list their contents.
const SEARCH = process.platform === "darwin" ? 0x40000000 : 0x200000; // Darwin O_EXEC, Linux O_PATH
const DIRECTORY = SEARCH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const OPTIONAL_STAT = { bigint: true, throwIfNoEntry: false } as const;

function sameEntry(actual: BigIntStats | undefined, expected: BigIntStats): boolean {
  return actual?.dev === expected.dev && actual.ino === expected.ino;
}

interface DirectoryEntry {
  physical: string;
  identity: BigIntStats;
}

interface ScaffoldRoot {
  physical: string;
  verify(): void;
  withDirectory<T>(directory: string, use: (directory: WriteDirectory) => T): T;
}

function canonicalDirectory(requested: string): { physical: string; existing: string } {
  let ancestor = requested;
  while (true) {
    try {
      const existing = realpathSync.native(ancestor);
      return { existing, physical: path.resolve(existing, path.relative(ancestor, requested)) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_ACCESS_DENIED") throw error;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return { physical: requested, existing: ancestor };
    ancestor = parent;
  }
}

/** A mkdir or file open takes a single basename relative to a verified directory descriptor. */
export function withScaffoldRoot<T>(
  root: string,
  contains: (root: string, path: string) => boolean,
  invalid: () => Error,
  use: (root: ScaffoldRoot) => T,
): T {
  const rootEntry = lstatSync(root, { bigint: true });
  let physicalRoot: string;
  let rootIdentity: BigIntStats;
  try {
    physicalRoot = realpathSync.native(root);
    rootIdentity = lstatSync(physicalRoot, { bigint: true });
  } catch (error) {
    verifyPath(() => sameEntry(lstatSync(root, OPTIONAL_STAT), rootEntry));
    throw error;
  }

  function verifyPath(matches: () => boolean): void {
    try {
      if (matches()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_ACCESS_DENIED") throw error;
    }
    throw invalid();
  }

  function verifyRoot(): void {
    verifyPath(() => sameEntry(lstatSync(root, OPTIONAL_STAT), rootEntry) &&
      sameEntry(lstatSync(physicalRoot, OPTIONAL_STAT), rootIdentity) &&
      (root === physicalRoot || sameEntry(statSync(root, OPTIONAL_STAT), rootIdentity)));
  }

  function verifyDescriptor(fd: number, expected: BigIntStats): void {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isDirectory() || !sameEntry(opened, expected)) throw invalid();
  }

  verifyRoot();
  let rootFd: number;
  try {
    rootFd = openSync(physicalRoot, DIRECTORY);
  } catch (error) {
    verifyRoot();
    throw error;
  }
  return withDescriptor(rootFd, () => {
    verifyDescriptor(rootFd, rootIdentity);
    verifyRoot();
    return use({ physical: physicalRoot, verify: verifyRoot, withDirectory });

    function withDirectory<U>(requested: string, body: (directory: WriteDirectory) => U): U {
      verifyRoot();
      const { physical: target, existing } = canonicalDirectory(requested);
      if (!contains(physicalRoot, target) || !contains(physicalRoot, existing)) throw invalid();

      const ancestors: DirectoryEntry[] = [];
      const verify = () => {
        verifyRoot();
        verifyPath(() => ancestors.every(({ physical, identity }) => {
          const current = lstatSync(physical, OPTIONAL_STAT);
          return current?.isDirectory() === true && sameEntry(current, identity);
        }) && (requested === target || canonicalDirectory(requested).physical === target));
      };

      let physical = physicalRoot;
      let fd = rootFd;
      try {
        const relative = path.relative(physicalRoot, target);
        for (const name of relative === "" ? [] : relative.split(path.sep)) {
          physical = path.join(physical, name);
          let identity = lstatCurrentEntry(physical, verify);
          if (!identity) {
            // The resolved prefix was present at the containment check. Only create the missing suffix.
            if (contains(physical, existing)) throw invalid();
            const logical = path.resolve(requested, path.relative(target, physical));
            try {
              mkdirAt(fd, logical, physical, verify);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
            identity = lstatCurrentEntry(physical, verify);
          }
          if (!identity?.isDirectory()) throw invalid();
          ancestors.push({ physical, identity });
          const previous = fd;
          fd = openDirectoryAt(previous, physical, DIRECTORY, verify);
          if (previous !== rootFd) closeSync(previous);
          verifyDescriptor(fd, identity);
          verify();
        }

        return body({
          verify,
          open: (file, flags, mode) => openAt(fd, file, path.join(target, path.basename(file)), flags, mode, verify),
        });
      } finally {
        try {
          verify();
        } finally {
          if (fd !== rootFd) closeSync(fd);
        }
      }
    }
  });
}
