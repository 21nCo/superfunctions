import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isOperationId } from './protocol.mts';
import {
  describeWorkspaceFile, manifestDigest, prepareWorkspaceApply, RunFnError,
  type WorkspaceApplyOptions, type WorkspaceEntry, type WorkspaceStatus,
} from '@runfn/core';

interface Operation {
  id: string;
  inputDigest: string;
}

interface Pending extends Operation {
  started: boolean;
}

interface Receipt extends Operation {
  sequence: number;
  status: WorkspaceStatus;
}

interface Journal {
  version: 1;
  digest: string;
  entries: WorkspaceEntry[];
  sequence: number;
  receipts: Receipt[];
  pending?: Pending;
}

interface Layout {
  src: string;
  run: string;
  journal: string;
  stage: string;
  uid: number;
  device: number;
}

interface SourcePath {
  path: string;
  stat: Stats | undefined;
}

const identity = /^[A-Za-z0-9._:-]{1,128}$/;
const sha256 = /^[a-f0-9]{64}$/;
const emptyDigest = manifestDigest([]);
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function fail(): never {
  throw new RunFnError('TRANSFER_FAILED');
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function checkNode(layout: Layout, stat: Stats, kind: 'directory' | 'file'): void {
  const correctKind = kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
  if (!correctKind || stat.uid !== layout.uid || stat.dev !== layout.device || (stat.mode & 0o7022)) {
    throw new RunFnError('PATH_OUTSIDE');
  }
}

async function openLayout(allocationDir: string): Promise<Layout> {
  if (!isAbsolute(allocationDir)) throw new RunFnError('PATH_OUTSIDE');
  const root = await lstat(allocationDir);
  const src = join(allocationDir, 'src');
  const run = join(allocationDir, 'run');
  const layout = {
    src, run, journal: join(run, 'workspace.json'), stage: join(run, 'transfer'),
    uid: root.uid, device: root.dev,
  };
  checkNode(layout, root, 'directory');
  checkNode(layout, await lstat(src), 'directory');
  checkNode(layout, await lstat(run), 'directory');
  return layout;
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, readFlags | constants.O_DIRECTORY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function readRegular(layout: Layout, path: string, expected: Stats): Promise<Buffer> {
  const file = await open(path, readFlags);
  try {
    const actual = await file.stat();
    checkNode(layout, actual, 'file');
    if (actual.ino !== expected.ino || actual.size !== expected.size || actual.mode !== expected.mode) fail();
    const bytes = await file.readFile();
    if (bytes.length !== actual.size) fail();
    return bytes;
  } finally {
    await file.close();
  }
}

async function removeTemporaryFile(layout: Layout, path: string): Promise<void> {
  const previous = await statIfPresent(path);
  if (previous) {
    checkNode(layout, previous, 'file');
    await unlink(path);
  }
}

async function writeTemporaryFile(path: string, bytes: Uint8Array | string, executable = false): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(bytes);
    await file.chmod(executable ? 0o700 : 0o600);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readJournal(layout: Layout): Promise<Journal> {
  const stat = await statIfPresent(layout.journal);
  if (!stat) return { version: 1, digest: emptyDigest, entries: [], sequence: 0, receipts: [] };
  checkNode(layout, stat, 'file');
  const state = JSON.parse((await readRegular(layout, layout.journal, stat)).toString('utf8')) as Journal;
  if (state?.version !== 1 || !Array.isArray(state.receipts) || state.sequence !== state.receipts.length ||
      state.digest !== manifestDigest(state.entries) ||
      state.digest !== (state.receipts.at(-1)?.status.digest ?? emptyDigest)) fail();

  const ids = new Set<string>();
  for (const [index, receipt] of state.receipts.entries()) {
    if (!isOperation(receipt) || ids.has(receipt.id) || receipt.sequence !== index + 1 ||
        !isIdentity(receipt.status?.bootId) || !isDigest(receipt.status.digest) ||
        receipt.status.pendingOperationId !== undefined) fail();
    ids.add(receipt.id);
  }
  if (state.pending !== undefined && (!isOperation(state.pending) || ids.has(state.pending.id) ||
      typeof state.pending.started !== 'boolean')) fail();
  return state;
}

function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && identity.test(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && sha256.test(value);
}

function isOperation(value: Operation | undefined): value is Operation {
  return !!value && isIdentity(value.id) && isDigest(value.inputDigest);
}

async function writeJournal(layout: Layout, state: Journal): Promise<void> {
  const temporary = join(layout.run, 'workspace.json.tmp');
  await removeTemporaryFile(layout, temporary);
  await writeTemporaryFile(temporary, JSON.stringify(state));
  await rename(temporary, layout.journal);
  await syncDirectory(layout.run);
}

// Paths are validated by the core before walking them. The allocation lock serializes host
// mutations, and the caller vouches for the private allocation and its ancestors.
async function sourcePath(
  layout: Layout, path: string, syncParents?: Set<string>, beforeCreate?: () => void,
): Promise<SourcePath | undefined> {
  const segments = path.split('/');
  let parent = layout.src;
  for (const segment of segments.slice(0, -1)) {
    syncParents?.add(parent);
    parent = join(parent, segment);
    let stat = await statIfPresent(parent);
    if (!stat) {
      if (!beforeCreate) return undefined;
      beforeCreate();
      await mkdir(parent, { mode: 0o700 });
      stat = await lstat(parent);
    }
    checkNode(layout, stat, 'directory');
  }
  syncParents?.add(parent);
  const target = join(parent, segments.at(-1)!);
  const stat = await statIfPresent(target);
  if (stat) checkNode(layout, stat, 'file');
  return { path: target, stat };
}

async function observedEntry(
  layout: Layout, path: string, source: SourcePath | undefined, possibleSizes: readonly (number | undefined)[],
): Promise<WorkspaceEntry | undefined> {
  if (!source?.stat) return undefined;
  if (!possibleSizes.includes(source.stat.size)) fail();
  return describeWorkspaceFile({
    path,
    bytes: await readRegular(layout, source.path, source.stat),
    executable: Boolean(source.stat.mode & 0o100),
  });
}

function sameFile(left: WorkspaceEntry | undefined, right: WorkspaceEntry | undefined): boolean {
  return left?.digest === right?.digest && left?.executable === right?.executable && left?.size === right?.size;
}

async function verifyManifest(layout: Layout, entries: Iterable<WorkspaceEntry>, digest: string): Promise<void> {
  const actual: WorkspaceEntry[] = [];
  for (const entry of entries) {
    const source = await sourcePath(layout, entry.path);
    const file = await observedEntry(layout, entry.path, source, [entry.size]);
    if (!file) fail();
    actual.push(file);
  }
  if (manifestDigest(actual) !== digest) fail();
}

async function safeResult<T>(run: () => Promise<T>, mayHaveRun: () => boolean = () => false): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (mayHaveRun()) throw new RunFnError(error instanceof RunFnError ? error.code : 'TRANSFER_FAILED', { mayHaveRun: true });
    if (error instanceof RunFnError) throw error;
    return fail();
  }
}

/** Read the committed digest and any pending transfer under the caller's allocation lock. */
export function workspaceStatus(allocationDir: string, bootId: string): Promise<WorkspaceStatus> {
  return safeResult(async () => {
    if (!isIdentity(bootId)) throw new RunFnError('INVALID_INPUT');
    const layout = await openLayout(allocationDir);
    const state = await readJournal(layout);
    if (state.pending) return { digest: state.digest, bootId, pendingOperationId: state.pending.id };
    await verifyManifest(layout, state.entries, state.digest);
    if (state.sequence > 0) await syncDirectory(layout.run);
    return { digest: state.digest, bootId };
  });
}

/**
 * Apply or replay a transfer under the caller's allocation lock. A single operation
 * cannot change a path's spelling alias or swap a file and directory.
 */
export function applyWorkspace(
  allocationDir: string, bootId: string, input: WorkspaceApplyOptions,
): Promise<WorkspaceStatus> {
  let uncertain = false;
  const beforeMutation = () => { uncertain = true; };
  return safeResult(async () => {
    const request = prepareWorkspaceApply(input);
    if (!isIdentity(bootId) || !isOperationId(request.operationId)) throw new RunFnError('INVALID_INPUT');
    const updates = request.updates.map((file) => ({ file, entry: describeWorkspaceFile(file) }));
    // The receipt is independent of ordering. A replay refills all stage slots from its input.
    const operation = {
      id: request.operationId,
      inputDigest: createHash('sha256').update(JSON.stringify([
        request.baseDigest, request.digest, manifestDigest(updates.map(({ entry }) => entry)), [...request.deletes].sort(),
      ])).digest('hex'),
    };
    const layout = await openLayout(allocationDir);
    const state = await readJournal(layout);
    const receipt = state.receipts.find(({ id }) => id === operation.id);
    if (receipt && receipt.inputDigest !== operation.inputDigest) throw new RunFnError('INVALID_INPUT');
    if (state.pending && state.pending.id !== operation.id) throw new RunFnError('PROVIDER_BUSY');
    if (receipt) {
      uncertain = true;
      await verifyManifest(layout, state.entries, state.digest);
      await syncDirectory(layout.run);
      return receipt.status;
    }
    if (state.pending && state.pending.inputDigest !== operation.inputDigest) throw new RunFnError('INVALID_INPUT');
    uncertain = state.pending?.started === true;
    if (request.baseDigest !== state.digest) fail();

    const base = new Map(state.entries.map((entry) => [entry.path, entry]));
    const intended = new Map(base);
    for (const { entry } of updates) intended.set(entry.path, entry);
    // Check the union to refuse file/directory swaps and aliases against deleted base paths.
    manifestDigest([...intended.values()]);
    for (const path of request.deletes) {
      if (!base.has(path)) fail();
      intended.delete(path);
    }
    if (manifestDigest([...intended.values()]) !== request.digest) fail();

    const pending = state.pending ?? { ...operation, started: false };
    const inspectCurrent = async () => {
      const current = new Map<string, WorkspaceEntry | undefined>();
      for (const path of new Set([...base.keys(), ...intended.keys()])) {
        const old = base.get(path);
        const next = intended.get(path);
        const source = await sourcePath(layout, path);
        const actual = await observedEntry(layout, path, source, [old?.size, next?.size]);
        if (!sameFile(actual, old) && !(pending.started && sameFile(actual, next))) fail();
        current.set(path, actual);
      }
      return current;
    };
    await inspectCurrent();
    if (!state.pending) await writeJournal(layout, { ...state, pending });

    let stage: Stats | undefined;
    if (updates.length > 0) {
      if (!await statIfPresent(layout.stage)) await mkdir(layout.stage, { mode: 0o700 });
      stage = await lstat(layout.stage);
      checkNode(layout, stage, 'directory');
      for (const [index, { file, entry }] of updates.entries()) {
        if (request.signal?.aborted) throw new RunFnError('ABORTED');
        const path = join(layout.stage, String(index));
        await removeTemporaryFile(layout, path);
        await writeTemporaryFile(path, file.bytes, file.executable);
        const stat = await lstat(path);
        checkNode(layout, stat, 'file');
        const actual = await observedEntry(layout, entry.path, { path, stat }, [entry.size]);
        if (!sameFile(actual, entry)) fail();
      }
      await syncDirectory(layout.stage);
    }
    if (request.signal?.aborted) throw new RunFnError('ABORTED');
    if (pending.started) await syncDirectory(layout.run);
    else await writeJournal(layout, { ...state, pending: { ...pending, started: true } });

    // Staging can take time. If a fresh operation is refused here, it has made no live writes.
    const current = await inspectCurrent().catch(async (error: unknown) => {
      if (!state.pending) {
        try {
          if (stage) {
            const present = await lstat(layout.stage);
            if (present.dev !== stage.dev || present.ino !== stage.ino) fail();
            for (const index of updates.keys()) await removeTemporaryFile(layout, join(layout.stage, String(index)));
            await syncDirectory(layout.stage);
          }
        } finally {
          await writeJournal(layout, state);
        }
      }
      throw error;
    });
    const recheck = async (path: string, target: SourcePath | undefined) => {
      const expected = current.get(path);
      if (!sameFile(await observedEntry(layout, path, target, [expected?.size]), expected)) fail();
      if (!target) return;
      const before = target.stat;
      const now = await statIfPresent(target.path);
      if (before ? !now || now.dev !== before.dev || now.ino !== before.ino ||
        now.ctimeMs !== before.ctimeMs || now.mtimeMs !== before.mtimeMs ||
        now.size !== before.size || now.mode !== before.mode : now !== undefined) fail();
    };
    const syncParents = new Set<string>();
    for (const [index, { entry }] of updates.entries()) {
      if (request.signal?.aborted) throw new RunFnError('ABORTED');
      const target = (await sourcePath(layout, entry.path, syncParents, beforeMutation))!;
      const staged = join(layout.stage, String(index));
      await recheck(entry.path, target);
      if (sameFile(current.get(entry.path), entry)) await unlink(staged);
      else {
        beforeMutation();
        await rename(staged, target.path);
      }
    }
    for (const path of request.deletes) {
      if (request.signal?.aborted) throw new RunFnError('ABORTED');
      const target = await sourcePath(layout, path, syncParents);
      await recheck(path, target);
      if (target?.stat) {
        beforeMutation();
        await unlink(target.path);
      }
    }

    await verifyManifest(layout, intended.values(), request.digest);
    for (const path of request.deletes) {
      if ((await sourcePath(layout, path))?.stat) fail();
    }
    // A replay must flush parents even when the previous process already replaced a path.
    for (const directory of [...syncParents].reverse()) await syncDirectory(directory);
    if (updates.length > 0) await syncDirectory(layout.stage);
    if (request.signal?.aborted) throw new RunFnError('ABORTED');
    const status = { digest: request.digest, bootId };
    const sequence = state.sequence + 1;
    await writeJournal(layout, {
      version: 1, digest: status.digest, entries: [...intended.values()], sequence,
      receipts: [...state.receipts, { ...operation, sequence, status }],
    });
    return status;
  }, () => uncertain);
}
