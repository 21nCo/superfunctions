import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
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
  /** Set only when the commit succeeded but its staging directory could not be removed: the directory's name. */
  stagingLeft?: string;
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

/**
 * Removes the directories a commit created for one path, from the deepest up to `top`, while they are empty.
 * Returns the directory it could not remove, if any.
 */
function removeEmptyParents(target: string, top: string): string | undefined {
  for (let cursor = path.dirname(target); cursor === top || cursor.startsWith(`${top}${path.sep}`); cursor = path.dirname(cursor)) {
    try {
      if (!existsSync(cursor)) continue;
      if (readdirSync(cursor).length > 0) return undefined;
      rmdirSync(cursor);
    } catch {
      return cursor;
    }
  }
  return undefined;
}

/**
 * Secures the original of an update while it stays in place, so that restoring it needs no new file or space and
 * keeps its owner and mode. When that is not possible it throws, with the original still untouched.
 */
function keepOriginal(target: string, backup: string): void {
  try { linkSync(target, backup); return; } catch { /* Not every filesystem allows hard links: copy the file instead. */ }
  copyFileSync(target, backup);
  const original = lstatSync(target);
  const copy = lstatSync(backup);
  if (copy.uid !== original.uid || copy.gid !== original.gid) chownSync(backup, original.uid, original.gid);
  chmodSync(backup, original.mode & 0o7777);
}

/** Puts an original file back by renaming it over the target, so nothing is ever written through the target. */
function restoreOriginal(rootDir: string, staging: Staging, relativePath: string, backup: string): void {
  if (!isStagingInPlace(staging)) throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Registry staging directory was replaced.');
  assertOriginalsInPlace(staging);
  if (!lstatSync(backup).isFile()) {
    throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Registry staging directory was replaced.');
  }
  const target = assertContainedPath(rootDir, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  renameSync(backup, target);
}

type Identity = Pick<BigIntStats, 'dev' | 'ino'>;

function isSameDirectory(directory: string, original: Identity): boolean {
  const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  return Boolean(current?.isDirectory()) && current!.dev === original.dev && current!.ino === original.ino;
}

/** The staging directory of one commit. `original` tells it from a directory or symlink that later took its place. */
interface Staging {
  root: string;
  originals: string;
  original: Identity;
  originalsIdentity?: Identity;
  assertOriginalRoot: () => void;
}

/** False when staging is gone or a symlink took its place; throws when another directory or file did. */
function isStagingInPlace(staging: Staging): boolean {
  if (isSameDirectory(staging.root, staging.original)) return true;
  const current = lstatSync(staging.root, { throwIfNoEntry: false });
  if (current && !current.isSymbolicLink()) throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Registry staging directory was replaced.');
  return false;
}

function assertOriginalsInPlace(staging: Staging): void {
  if (!staging.originalsIdentity || !isSameDirectory(staging.originals, staging.originalsIdentity)) {
    throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Registry backup directory was replaced.');
  }
}

function removeStaging(staging: Staging): void {
  staging.assertOriginalRoot();
  isStagingInPlace(staging);
  // On a symlink this removes only the link.
  rmSync(staging.root, { recursive: true, force: true });
}

/**
 * Moves the originals that could not be put back out of staging, into a new folder in the project that keeps their
 * relative paths. `complete` is false when at least one is still in staging, which must then stay.
 */
function keepOriginals(rootDir: string, staging: Staging, steps: UndoStep[]): { folder?: string; complete: boolean } {
  // A replaced directory holds no verified originals. Leave it alone and let rollback report their location as unknown.
  assertOriginalsInPlace(staging);
  let folder: string | undefined;
  let moved = 0;
  try {
    folder = mkdtempSync(path.join(rootDir, '.uifn-kept-'));
    for (const step of steps) {
      if (!lstatSync(step.backup!).isFile()) throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Registry staging directory was replaced.');
      const kept = path.join(folder, step.path);
      mkdirSync(path.dirname(kept), { recursive: true });
      renameSync(step.backup!, kept);
      moved += 1;
    }
    return { folder, complete: true };
  } catch {
    if (folder && moved === 0) {
      // It holds at most empty directories made above.
      try { rmSync(folder, { recursive: true, force: true }); } catch { /* An empty folder left behind loses nothing. */ }
      folder = undefined;
    }
    return { folder, complete: false };
  }
}

/**
 * Undoes a failed commit path by path. Returns the paths it had to leave alone and, when the original of one of them
 * could not be put back, a sentence that says where that original is.
 */
function rollBack(rootDir: string, staging: Staging, steps: UndoStep[], createdParents: CreatedParents[]): { notRestored: string[]; keptNote?: string } {
  const notRestored = new Set<string>();
  const attempt = (relativePath: string, undo: () => void): boolean => {
    try { undo(); return true; } catch { notRestored.add(relativePath); return false; }
  };
  const unrestored: UndoStep[] = [];
  for (const step of [...steps].reverse()) {
    const undone = attempt(step.path, () => {
      staging.assertOriginalRoot();
      const target = assertContainedPath(rootDir, step.path);
      if (step.backup) restoreOriginal(rootDir, staging, step.path, step.backup);
      else if (existsSync(target)) unlinkSync(target);
    });
    if (!undone && step.backup) unrestored.push(step);
  }
  for (const created of [...createdParents].reverse()) {
    attempt(created.path, () => {
      staging.assertOriginalRoot();
      const left = removeEmptyParents(assertContainedPath(rootDir, created.path), created.top);
      if (left) notRestored.add(path.relative(rootDir, left).split(path.sep).join('/'));
    });
  }

  const stageName = path.basename(staging.root);
  // Where the originals of `unrestored` are: staging, unless they leave it or something else took its place.
  let places = [stageName];
  attempt(stageName, () => {
    if (unrestored.length > 0) {
      staging.assertOriginalRoot();
      places = [];
      if (isStagingInPlace(staging)) {
        const kept = keepOriginals(rootDir, staging, unrestored);
        places = [...(kept.folder ? [path.basename(kept.folder)] : []), ...(kept.complete ? [] : [stageName])];
        if (!kept.complete) throw error('UIFN_REGISTRY_TRANSACTION_FAILED', 'Staging still holds originals.');
      }
    }
    removeStaging(staging);
  });
  if (unrestored.length === 0) return { notRestored: [...notRestored] };
  return {
    notRestored: [...notRestored],
    keptNote: places.length > 0
      ? `The originals of files that could not be restored are kept in ${places.join(' and ')}.`
      : 'The originals of files that could not be restored were not found in a verified staging directory.',
  };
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

  const originalRoot = lstatSync(rootDir, { bigint: true });
  if (!originalRoot.isDirectory()) throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Consumer project root must be a directory.');
  const canonicalRoot = realpathSync(rootDir);
  const assertOriginalRoot = () => {
    // lstat refuses a symlink at the root itself but follows symlinks in its ancestors.
    if (!isSameDirectory(rootDir, originalRoot) || realpathSync(rootDir) !== canonicalRoot) {
      throw error('UIFN_REGISTRY_SYMLINK_ESCAPE', 'Cannot verify the original project root.');
    }
  };
  const stageRoot = mkdtempSync(path.join(rootDir, '.uifn-stage-'));
  const incoming = path.join(stageRoot, 'new');
  const originals = path.join(stageRoot, 'old');
  const staging: Staging = { root: stageRoot, originals, original: lstatSync(stageRoot, { bigint: true }), assertOriginalRoot };
  const steps: UndoStep[] = [];
  const committed: string[] = [];
  const createdParents: CreatedParents[] = [];
  try {
    mkdirSync(originals);
    staging.originalsIdentity = lstatSync(originals, { bigint: true });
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
      const backup = path.join(originals, String(count));
      if (change.operation === 'delete') {
        renameSync(target, backup);
      } else {
        if (change.operation === 'update') keepOriginal(target, backup);
        renameSync(path.join(incoming, change.path), target);
      }
      // Recorded only now: a rename that throws has left its target as it was.
      steps.push(change.operation === 'create' ? { path: change.path } : { path: change.path, backup });
      committed.push(change.path);
      count += 1;
      if (options.faultAfterWrites === count) throw error('UIFN_REGISTRY_TRANSACTION_INTERRUPTED', `Injected interruption after ${count} committed writes.`);
    }
  } catch (cause) {
    const { notRestored, keptNote } = rollBack(rootDir, staging, steps, createdParents);
    const code = typeof cause === 'object' && cause && 'code' in cause ? String(cause.code) : 'UIFN_REGISTRY_TRANSACTION_FAILED';
    const message = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, committed: [], rolledBack: notRestored.length === 0, ...(notRestored.length > 0 ? { notRestored } : {}), error: { code, message: keptNote ? `${message} ${keptNote}` : message } };
  }
  // The commit is final here. Removing staging deletes the originals, so a failure must not start a rollback.
  try {
    removeStaging(staging);
  } catch {
    return { ok: true, committed, rolledBack: false, stagingLeft: path.basename(stageRoot) };
  }
  return { ok: true, committed, rolledBack: false };
}
