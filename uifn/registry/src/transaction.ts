import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { checksumContent } from './lockfile';
import { isSafeRegistryPath } from './schema';

export interface TransactionChange {
  path: string;
  operation: 'create' | 'update' | 'delete';
  contents?: string;
  expectedSha256?: string;
}

export interface TransactionPlan {
  rootDir: string;
  changes: TransactionChange[];
}

export interface TransactionOptions {
  faultAfterWrites?: number;
}

export interface TransactionResult {
  ok: boolean;
  committed: string[];
  /** True only when every path the failed commit touched is back to its previous state. */
  rolledBack: boolean;
  /** Project-relative paths that rollback skipped or could not restore. Set only when there are any. */
  notRestored?: string[];
  error?: { code: string; message: string };
}

function error(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function assertContainedPath(rootDir: string, relativePath: string): string {
  if (!isSafeRegistryPath(relativePath) && relativePath !== '.uifn/registry.lock' && relativePath !== '.uifn/selected-components.json' && relativePath !== 'package.json') {
    throw error('UIFN_REGISTRY_PATH_ESCAPE', `Unsafe registry path: ${relativePath}`);
  }
  const root = path.resolve(rootDir);
  if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Consumer project root must not be a symlink.');
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw error('UIFN_REGISTRY_PATH_ESCAPE', `Registry path escapes project root: ${relativePath}`);
  let cursor = root;
  for (const segment of path.relative(root, target).split(path.sep).filter(Boolean).slice(0, -1)) {
    cursor = path.join(cursor, segment);
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', `Registry path crosses a symlink: ${relativePath}`);
  }
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', `Registry target is a symlink: ${relativePath}`);
  return target;
}

/** One write to undo. `backup` holds the original file; without it the commit created the path. */
interface UndoStep { path: string; backup?: string }
interface CreatedParents { path: string; top: string }

/** Removes the directories a commit created for one path, from the deepest up to `top`, while they are empty. */
function removeEmptyParents(target: string, top: string): void {
  for (let cursor = path.dirname(target); cursor === top || cursor.startsWith(`${top}${path.sep}`); cursor = path.dirname(cursor)) {
    if (!existsSync(cursor)) continue;
    if (readdirSync(cursor).length > 0) break;
    rmdirSync(cursor);
  }
}

/**
 * Secures the original file itself, not a copy, before it is replaced or deleted. Restoring it then needs no new
 * file or space and keeps its owner and mode. A file on another filesystem than staging throws here, still untouched.
 */
function setAside(target: string, backup: string, operation: 'update' | 'delete'): void {
  if (operation === 'update') {
    // A hard link keeps the target in place until the new file replaces it. Not every filesystem allows one.
    try { linkSync(target, backup); return; } catch { /* Move the file instead. */ }
  }
  renameSync(target, backup);
}

/** Puts an original file back by renaming it over the target, so nothing is ever written through the target. */
function restoreOriginal(rootDir: string, stageRoot: string, relativePath: string, backup: string): void {
  if (!lstatSync(stageRoot).isDirectory() || !lstatSync(path.dirname(backup)).isDirectory() || !lstatSync(backup).isFile()) {
    throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Registry staging directory was replaced.');
  }
  const target = assertContainedPath(rootDir, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  renameSync(backup, target);
}

/** Undoes a failed commit path by path and returns the paths it had to leave alone. */
function rollBack(rootDir: string, stageRoot: string, steps: UndoStep[], createdParents: CreatedParents[]): string[] {
  const notRestored = new Set<string>();
  const attempt = (relativePath: string, undo: () => void) => {
    try { undo(); } catch { notRestored.add(relativePath); }
  };
  for (const step of [...steps].reverse()) {
    attempt(step.path, () => {
      const target = assertContainedPath(rootDir, step.path);
      if (step.backup) restoreOriginal(rootDir, stageRoot, step.path, step.backup);
      else if (existsSync(target)) unlinkSync(target);
    });
  }
  for (const created of [...createdParents].reverse()) {
    attempt(created.path, () => removeEmptyParents(assertContainedPath(rootDir, created.path), created.top));
  }
  attempt(path.basename(stageRoot), () => rmSync(stageRoot, { recursive: true, force: true }));
  return [...notRestored];
}

export function commitTransaction(plan: TransactionPlan, options: TransactionOptions = {}): TransactionResult {
  const rootDir = path.resolve(plan.rootDir);
  const seen = new Set<string>();
  for (const change of plan.changes) {
    assertContainedPath(rootDir, change.path);
    const folded = change.path.toLocaleLowerCase('en-US');
    if (seen.has(folded)) return { ok: false, committed: [], rolledBack: false, error: { code: 'UIFN_REGISTRY_CASE_COLLISION', message: `Case-colliding transaction path: ${change.path}` } };
    seen.add(folded);
    if (change.operation !== 'delete' && typeof change.contents !== 'string') return { ok: false, committed: [], rolledBack: false, error: { code: 'UIFN_REGISTRY_PLAN_INVALID', message: `Missing contents for ${change.path}` } };
  }

  const stageRoot = mkdtempSync(path.join(rootDir, '.uifn-stage-'));
  const incoming = path.join(stageRoot, 'new');
  const originals = path.join(stageRoot, 'old');
  const steps: UndoStep[] = [];
  const committed: string[] = [];
  const createdParents: CreatedParents[] = [];
  try {
    mkdirSync(originals);
    for (const change of plan.changes) {
      const target = assertContainedPath(rootDir, change.path);
      const exists = existsSync(target);
      if (change.operation === 'create' && exists) throw error('UIFN_REGISTRY_PRECONDITION_FAILED', `Expected ${change.path} to remain absent.`);
      if ((change.operation === 'update' || change.operation === 'delete') && (!exists || checksumContent(readFileSync(target)) !== change.expectedSha256)) {
        throw error('UIFN_REGISTRY_PRECONDITION_FAILED', `Precondition changed before commit: ${change.path}`);
      }
      if (change.operation !== 'delete') {
        const staged = path.join(incoming, change.path);
        mkdirSync(path.dirname(staged), { recursive: true });
        writeFileSync(staged, change.contents!);
      }
    }

    let count = 0;
    for (const change of plan.changes) {
      const target = assertContainedPath(rootDir, change.path);
      const top = mkdirSync(path.dirname(target), { recursive: true });
      if (top) createdParents.push({ path: change.path, top });
      if (change.operation !== 'create') {
        const backup = path.join(originals, String(count));
        setAside(target, backup, change.operation);
        steps.push({ path: change.path, backup });
      }
      if (change.operation !== 'delete') renameSync(path.join(incoming, change.path), target);
      if (change.operation === 'create') steps.push({ path: change.path });
      committed.push(change.path);
      count += 1;
      if (options.faultAfterWrites === count) throw error('UIFN_REGISTRY_TRANSACTION_INTERRUPTED', `Injected interruption after ${count} committed writes.`);
    }
    rmSync(stageRoot, { recursive: true, force: true });
    return { ok: true, committed, rolledBack: false };
  } catch (cause) {
    const notRestored = rollBack(rootDir, stageRoot, steps, createdParents);
    const code = typeof cause === 'object' && cause && 'code' in cause ? String(cause.code) : 'UIFN_REGISTRY_TRANSACTION_FAILED';
    return { ok: false, committed: [], rolledBack: notRestored.length === 0, ...(notRestored.length > 0 ? { notRestored } : {}), error: { code, message: cause instanceof Error ? cause.message : String(cause) } };
  }
}
