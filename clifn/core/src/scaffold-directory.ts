import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { getSystemErrorMap } from "node:util";

import { lstatCurrentEntry, withClose, type WriteDirectory } from "./no-follow-write.js";
import { mkdirAt, openAt, openDirectoryAt } from "./scaffold-at.js";

// Open directories for traversal even when the caller can search them but cannot list their contents.
const SEARCH = process.platform === "darwin" ? 0x40000000 : 0x200000; // Darwin O_EXEC, Linux O_PATH
const DIRECTORY = SEARCH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const OPTIONAL_STAT = { bigint: true, throwIfNoEntry: false } as const;

function sameEntry(actual: BigIntStats | undefined, expected: BigIntStats | undefined): boolean {
  return actual !== undefined && expected !== undefined && actual.dev === expected.dev && actual.ino === expected.ino;
}

interface DirectoryEntry {
  physical: string;
  identity: BigIntStats;
}

interface ScaffoldRoot {
  physical: string;
  verify(): void;
  resolveDirectory(requested: string): DirectoryPath;
  withDirectory<T>(directory: DirectoryPath, operation: "mkdir" | "write-file", use: (directory: WriteDirectory) => T): T;
}

interface DirectoryPath {
  requested: string;
  physical: string;
  existing: string;
  existingEntry: BigIntStats | undefined;
}

function canonicalDirectory(requested: string): DirectoryPath {
  let ancestor = requested;
  while (true) {
    let existing: string;
    try {
      existing = realpathSync.native(ancestor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_ACCESS_DENIED") throw error;
      // As the dry run does, check an unresolvable path (missing, inaccessible or overlong) at its nearest resolvable
      // ancestor, so an escape is rejected whatever the permissions of its destination. checkNames runs before creation.
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
      continue;
    }
    const physical = path.resolve(existing, path.relative(ancestor, requested));
    return { requested, existing, physical, existingEntry: lstatSync(existing, OPTIONAL_STAT) };
  }
}

/** Reports an overlong path or name before any missing parent is created, as a recursive mkdir does. */
function checkNames({ requested, existing, physical }: DirectoryPath): void {
  const missing = path.relative(existing, physical).split(path.sep).filter(Boolean);
  // Some lookups report a missing prefix before a later overlong name, so probe each missing name in its existing parent.
  for (const probe of [requested, ...missing.map((name) => path.join(existing, name))]) {
    try {
      lstatSync(probe, OPTIONAL_STAT);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") throw error;
    }
  }
}

function directoryError(code: "EEXIST" | "ENOTDIR", requested: string, syscall: "mkdir" | "open" = "mkdir"): NodeJS.ErrnoException {
  const errno = -osConstants.errno[code];
  const message = getSystemErrorMap().get(errno)?.[1];
  return Object.assign(new Error(`${code}: ${message}, ${syscall} '${requested}'`), {
    code, errno, path: requested, syscall,
  });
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
  if (!rootIdentity.isDirectory()) throw directoryError("ENOTDIR", physicalRoot, "open");
  let rootFd: number | undefined;
  return withClose(() => {
    if (rootFd !== undefined) closeSync(rootFd);
  }, () => {
    return use({ physical: physicalRoot, verify: verifyRoot, resolveDirectory, withDirectory });

    // Classifying an existing entry only needs metadata. Acquiring a searchable descriptor can require more access.
    function openRoot(): number {
      if (rootFd !== undefined) return rootFd;

      verifyRoot();
      try {
        rootFd = openSync(physicalRoot, DIRECTORY);
      } catch (error) {
        verifyRoot();
        throw error;
      }
      verifyDescriptor(rootFd, rootIdentity);
      verifyRoot();
      return rootFd;
    }

    function resolveDirectory(requested: string): DirectoryPath {
      try {
        return canonicalDirectory(requested);
      } finally {
        verifyRoot();
      }
    }

    function withDirectory<U>(
      resolved: DirectoryPath,
      operation: "mkdir" | "write-file",
      body: (directory: WriteDirectory) => U,
    ): U {
      const { requested, physical: target, existing, existingEntry } = resolved;
      verifyRoot();
      if (!contains(physicalRoot, target) || !contains(physicalRoot, existing)) throw invalid();
      checkNames(resolved);

      const ancestors: DirectoryEntry[] = [];
      const verify = () => {
        verifyRoot();
        verifyPath(() => ancestors.every(({ physical, identity }) => {
          const current = lstatSync(physical, OPTIONAL_STAT);
          return current?.isDirectory() === true && sameEntry(current, identity);
        }) && (requested === target || canonicalDirectory(requested).physical === target));
      };

      let physical = physicalRoot;
      let fd: number | undefined;
      let boundDepth = 0;

      // Existing entries can be classified with Node's filesystem APIs. Load the native addon only for a mutation.
      function mutationParent(): number {
        const anchor = openRoot();
        for (const ancestor of ancestors.slice(boundDepth)) {
          const previous = fd;
          fd = openDirectoryAt(previous ?? anchor, ancestor.physical, DIRECTORY, verify);
          if (previous !== undefined) closeSync(previous);
          verifyDescriptor(fd, ancestor.identity);
          verify();
          boundDepth += 1;
        }
        return fd ?? anchor;
      }

      return withClose(() => {
        if (fd !== undefined) closeSync(fd);
      }, () => {
        const relative = path.relative(physicalRoot, target);
        for (const name of relative === "" ? [] : relative.split(path.sep)) {
          physical = path.join(physical, name);
          let identity = lstatCurrentEntry(physical, verify);
          if (!identity) {
            // The resolved prefix was present at the containment check. Only create the missing suffix.
            if (contains(physical, existing)) throw invalid();
            const logical = path.resolve(requested, path.relative(target, physical));
            try {
              mkdirAt(mutationParent(), logical, physical, verify);
            } catch (error) {
              // Distinguish a stale ancestor from a native failure on the verified path.
              verify();
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
            identity = lstatCurrentEntry(physical, verify);
          }
          if (!identity || identity.isSymbolicLink()) throw invalid();
          if (!identity.isDirectory()) {
            // Every component up to the resolved entry was a directory at the check, except that entry itself.
            if (contains(physical, existing) && (physical !== existing || !sameEntry(identity, existingEntry))) throw invalid();
            throw directoryError(operation === "mkdir" && physical === target ? "EEXIST" : "ENOTDIR", requested);
          }
          ancestors.push({ physical, identity });
        }

        verify();
        // Cleanup leaves the operation's result intact. The next operation resolves and verifies its path again.
        return body({
          verify,
          open: (file, flags, mode) => openAt(mutationParent(), file, path.join(target, path.basename(file)), flags, mode, verify),
        });
      });
    }
  });
}
