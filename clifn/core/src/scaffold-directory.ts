import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";

import { lstatCurrentEntry, withDescriptor, type WriteDirectory } from "./no-follow-write.js";
import { mkdirAt, openAt } from "./scaffold-at.js";

// Open directories for traversal even when the caller can search them but cannot list their contents.
const SEARCH = process.platform === "darwin" ? 0x40000000 : 0x200000; // Darwin O_EXEC, Linux O_PATH
const DIRECTORY = SEARCH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const OPTIONAL_STAT = { bigint: true, throwIfNoEntry: false } as const;

function sameEntry(actual: BigIntStats | undefined, expected: BigIntStats): boolean {
  return actual?.dev === expected.dev && actual.ino === expected.ino;
}

interface DirectoryEntry {
  logical: string;
  physical: string;
  entry: BigIntStats;
  directory: BigIntStats;
}

interface ScaffoldRoot {
  physical: string;
  verify(): void;
  withDirectory<T>(directory: string, use: (directory: WriteDirectory) => T): T;
}

/** A mkdir or file open takes a single basename relative to a verified directory descriptor. */
export function withScaffoldRoot<T>(
  root: string,
  contains: (root: string, path: string) => boolean,
  invalid: () => Error,
  use: (root: ScaffoldRoot) => T,
): T {
  const entry = lstatSync(root, { bigint: true });
  const rootEntry = resolveDirectory(root, root, entry);
  return withDescriptor(openDirectory(rootEntry), function useRoot(rootFd) {
    const verifyRoot = () => checkDirectory(rootEntry);
    function withDirectory<U>(directory: string, body: (directory: WriteDirectory) => U): U {
      const ancestors = [rootEntry];
      let current = rootEntry;
      let fd = rootFd;
      const verify = () => {
        for (const ancestor of ancestors) checkDirectory(ancestor);
      };
      function walk(logical: string, target: string): void {
        const relative = path.relative(logical, target);
        for (const name of relative === "" ? [] : relative.split(path.sep)) {
          logical = path.join(logical, name);
          const physical = path.join(current.physical, name);
          let entry = lstatCurrentEntry(logical, verify);
          if (!entry) {
            try {
              mkdirAt(fd, logical, physical);
            } catch (error) {
              // Another scaffold can create the same directory. A link at this name cannot be that directory.
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
            entry = lstatCurrentEntry(logical, verify);
            if (!entry?.isDirectory()) throw invalid();
          }
          const child = resolveDirectory(logical, physical, entry, rootEntry.physical);
          const previous = fd;
          fd = openDirectory(child);
          if (previous !== rootFd) closeSync(previous);
          current = child;
          ancestors.push(child);
        }
      }
      try {
        if (contains(root, directory)) {
          walk(root, directory);
        } else if (contains(rootEntry.physical, directory)) {
          walk(rootEntry.physical, directory);
        } else {
          // An alias outside the lexical root can lead into it. Bind the existing prefix, then
          // walk the missing suffix using the caller's spelling for permission and identity checks.
          const alias = findAliasAncestor(directory, rootEntry.physical, verify);
          ancestors.push(alias);
          walk(rootEntry.physical, alias.physical);
          walk(alias.logical, directory);
        }
        return body({
          verify,
          open(file, flags, mode) {
            verify();
            return openAt(fd, file, path.join(current.physical, path.basename(file)), flags, mode);
          },
        });
      } finally {
        try {
          verify();
        } finally {
          if (fd !== rootFd) closeSync(fd);
        }
      }
    }

    return use({ physical: rootEntry.physical, verify: verifyRoot, withDirectory });
  });

  function findAliasAncestor(logical: string, boundary: string, verify: () => void): DirectoryEntry {
    while (true) {
      let physical: string;
      try {
        physical = realpathSync.native(logical);
      } catch {
        verify();
        const parent = path.dirname(logical);
        if (parent === logical) throw invalid();
        logical = parent;
        continue;
      }
      if (!contains(boundary, physical)) throw invalid();
      const entry = lstatCurrentEntry(logical, verify);
      if (!entry) throw invalid();
      const alias = resolveDirectory(logical, physical, entry, boundary);
      checkDirectory(alias);
      return alias;
    }
  }

  function resolveDirectory(logical: string, physical: string, entry: BigIntStats, boundary?: string): DirectoryEntry {
    const alias = entry.isSymbolicLink();
    let directory: BigIntStats;
    try {
      directory = alias ? statSync(logical, { bigint: true }) : entry;
      // Canonicalize the root even when its last component is not a link (e.g. macOS's /var).
      if (logical === root || alias) physical = realpathSync(logical);
    } catch (error) {
      if (!sameEntry(lstatSync(logical, OPTIONAL_STAT), entry)) throw invalid();
      throw error;
    }
    if (boundary !== undefined && !contains(boundary, physical)) throw invalid();
    return { logical, physical, entry, directory };
  }

  function checkDirectory({ logical, physical, entry, directory }: DirectoryEntry): void {
    try {
      if (sameEntry(lstatSync(logical, OPTIONAL_STAT), entry) &&
          sameEntry(lstatSync(physical, OPTIONAL_STAT), directory) &&
          (!entry.isSymbolicLink() || sameEntry(statSync(logical, OPTIONAL_STAT), directory))) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_ACCESS_DENIED") throw error;
      // A replaced prefix can make the tracked directory itself inaccessible.
    }
    throw invalid();
  }

  function openDirectory(directory: DirectoryEntry): number {
    let fd: number;
    try {
      fd = openSync(directory.physical, DIRECTORY);
    } catch (error) {
      checkDirectory(directory);
      throw error;
    }
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isDirectory() || !sameEntry(opened, directory.directory)) throw invalid();
      checkDirectory(directory);
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }
}
