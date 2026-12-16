import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { type ExistingEntryAction, type FinalEntry, inspectFinalEntry, writeFileNoFollow } from "./no-follow-write.js";

export type FileExistsBehavior = "error" | "skip" | "overwrite";
export type ScaffoldErrorCode = "CLIFN_SCAFFOLD_EXISTS" | "CLIFN_SCAFFOLD_INVALID_PATH";

export type ScaffoldOperation =
  | {
      kind: "mkdir";
      path: string;
    }
  | {
      kind: "write-file";
      path: string;
      content: string;
      ifExists?: FileExistsBehavior;
    };

export interface ScaffoldResult {
  written: string[];
  skipped: string[];
}

export interface ScaffoldService {
  apply(operations: readonly ScaffoldOperation[], options?: { cwd?: string; dryRun?: boolean }): Promise<ScaffoldResult>;
}

export class ScaffoldError extends Error {
  readonly code: ScaffoldErrorCode;

  constructor(code: ScaffoldErrorCode, message: string) {
    super(message);
    this.name = "ScaffoldError";
    this.code = code;
  }
}

function isWithinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Any existing entry, including a final symbolic link (dangling or not), counts as existing: `error` throws and `skip`
 * leaves it alone. `overwrite` replaces only a regular file; it never writes through or replaces a link or another
 * kind of entry.
 */
function decideExisting(
  entry: Exclude<FinalEntry, { kind: "missing" }>,
  ifExists: FileExistsBehavior,
  relativePath: string,
): ExistingEntryAction {
  if (ifExists === "skip") return "skip";
  if (ifExists === "error") {
    throw new ScaffoldError("CLIFN_SCAFFOLD_EXISTS", `Scaffold target already exists: ${relativePath}`);
  }
  if (entry.kind === "symlink") {
    throw new ScaffoldError("CLIFN_SCAFFOLD_INVALID_PATH", `Scaffold target is a symbolic link and will not be overwritten: ${relativePath}`);
  }
  if (entry.kind !== "file") {
    throw new ScaffoldError("CLIFN_SCAFFOLD_INVALID_PATH", `Scaffold target is not a regular file and will not be overwritten: ${relativePath}`);
  }
  return "replace";
}

async function findNearestExistingPath(target: string): Promise<string> {
  let current = target;

  while (true) {
    try {
      await stat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return current;
      }
      current = parent;
    }
  }
}

async function assertWithinRoot(root: string, target: string): Promise<void> {
  const realRoot = await realpath(root);
  const nearestExisting = await findNearestExistingPath(target);
  const realNearest = await realpath(nearestExisting);

  if (!isWithinRoot(realRoot, realNearest)) {
    throw new ScaffoldError("CLIFN_SCAFFOLD_INVALID_PATH", "Scaffold path escapes the configured working directory.");
  }

  const canonicalTarget = path.resolve(realNearest, path.relative(nearestExisting, target));
  if (!isWithinRoot(realRoot, canonicalTarget)) {
    throw new ScaffoldError("CLIFN_SCAFFOLD_INVALID_PATH", "Scaffold path escapes the configured working directory.");
  }
}

async function resolveOperationPath(root: string, inputPath: string): Promise<string> {
  const resolved = path.resolve(root, inputPath);
  await assertWithinRoot(root, resolved);
  return resolved;
}

export function createScaffold(): ScaffoldService {
  return {
    async apply(operations, options = {}) {
      const cwd = path.resolve(options.cwd ?? process.cwd());
      const dryRun = options.dryRun ?? false;
      const written: string[] = [];
      const skipped: string[] = [];

      for (const operation of operations) {
        const resolvedPath = await resolveOperationPath(cwd, operation.path);
        const relativePath = path.relative(cwd, resolvedPath) || path.basename(resolvedPath);

        if (operation.kind === "mkdir") {
          if (!dryRun) {
            await mkdir(resolvedPath, { recursive: true });
          }
          continue;
        }

        const ifExists = operation.ifExists ?? "error";
        const decide = (entry: Exclude<FinalEntry, { kind: "missing" }>) => decideExisting(entry, ifExists, relativePath);
        let outcome: "written" | "skipped";

        if (dryRun) {
          const entry = inspectFinalEntry(resolvedPath);
          outcome = entry.kind === "missing" || decide(entry) === "replace" ? "written" : "skipped";
        } else {
          await mkdir(path.dirname(resolvedPath), { recursive: true });
          outcome = writeFileNoFollow(resolvedPath, operation.content, decide);
        }

        (outcome === "written" ? written : skipped).push(relativePath);
      }

      return {
        written,
        skipped,
      };
    },
  };
}
