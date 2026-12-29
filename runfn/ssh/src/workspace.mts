import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, posix } from 'node:path';
import { isOperationId } from './protocol.mts';
import { checkDirectory, directoryChanged, linuxPathOnly, pinDirectory, sameDirectory } from './directory.mts';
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
  check: () => void;
  dirs: Map<string, Stats>;
  openStage: () => Promise<void>;
}

interface SourcePath {
  path: string;
  stat: Stats | undefined;
}

const identity = /^[A-Za-z0-9._:-]{1,128}$/;
const sha256 = /^[a-f0-9]{64}$/;
const emptyDigest = manifestDigest([]);
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const searchFlags = process.platform === 'linux' ? linuxPathOnly : readFlags;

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

async function withLayout<T>(allocationDir: string, run: (layout: Layout) => Promise<T>,
  allocationInfo?: Stats, checkParent = () => {},
): Promise<T> {
  if (!isAbsolute(allocationDir)) throw new RunFnError('PATH_OUTSIDE');
  const root = allocationInfo ?? await lstat(allocationDir);
  const pinned: { path: string; info: Stats; handle: FileHandle }[] = [];
  const track = async (path: string, info: Stats) => {
    const dir = await pinDirectory(path, info, searchFlags);
    pinned.push({ path, info, handle: dir.handle });
    return dir.path;
  };
  try {
    const allocation = await track(allocationDir, root);
    const src = join(allocation, 'src');
    const runtime = join(allocation, 'run');
    const [sourceInfo, runtimeInfo] = await Promise.all([lstat(src), lstat(runtime)]);
    const work = await track(runtime, runtimeInfo);
    const check = () => { checkParent(); for (const { path, info } of pinned) checkDirectory(path, info); };
    const layout: Layout = { src: await track(src, sourceInfo), run: work, journal: join(work, 'workspace.json'),
      stage: join(work, 'transfer'), uid: root.uid, device: root.dev, check, dirs: new Map(), async openStage() {
        check();
        if (!await statIfPresent(layout.stage)) await mkdir(layout.stage, { mode: 0o700 });
        const info = await lstat(layout.stage);
        checkNode(layout, info, 'directory');
        layout.stage = await track(layout.stage, info);
      } };
    for (const info of [root, sourceInfo, runtimeInfo]) checkNode(layout, info, 'directory');
    check();
    const result = await run(layout);
    check();
    return result;
  } finally { await Promise.allSettled(pinned.map(({ handle }) => handle.close())); }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(`${path}/.`, readFlags | constants.O_DIRECTORY);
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
  layout.check();
  const temporary = join(layout.run, 'workspace.json.tmp');
  await removeTemporaryFile(layout, temporary);
  await writeTemporaryFile(temporary, JSON.stringify(state));
  layout.check();
  await rename(temporary, layout.journal);
  await syncDirectory(layout.run);
}

// Paths are validated by the core before walking them. The allocation lock serializes host
// mutations, and the caller vouches for the private allocation and its ancestors.
async function withSource<T>(layout: Layout, path: string,
  run: (target: SourcePath | undefined, check: () => void) => Promise<T>,
  lastWrite?: ReadonlyMap<string, string>, beforeCreate?: () => void,
): Promise<T> {
  const segments = path.split('/');
  const walk = async (index: number, parent: string, check: () => void, key: string): Promise<T> => {
    const target = join(parent, segments[index]);
    let stat = await statIfPresent(target);
    if (index === segments.length - 1) {
      if (stat) checkNode(layout, stat, 'file');
      check();
      const value = await run({ path: target, stat }, check);
      check();
      return value;
    }
    const name = `${key}/${segments[index]}`;
    const expected = layout.dirs.get(name);
    if (expected && !sameDirectory(stat, expected)) throw directoryChanged();
    if (!stat) {
      if (!beforeCreate) {
        const value = await run(undefined, check);
        check();
        return value;
      }
      check();
      beforeCreate();
      await mkdir(target, { mode: 0o700 });
      stat = await lstat(target);
    }
    checkNode(layout, stat, 'directory');
    layout.dirs.set(name, stat);
    const flush = lastWrite?.get(segments.slice(0, index + 1).join('/')) === path;
    const dir = await pinDirectory(target, stat, flush ? readFlags : searchFlags);
    const verify = () => { check(); checkDirectory(target, stat); };
    try {
      const value = await walk(index + 1, dir.path, verify, String(stat.ino));
      if (flush) { verify(); await dir.handle.sync(); }
      return value;
    } finally { await dir.handle.close(); }
  };
  return walk(0, layout.src, layout.check, 'src');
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
    const file = await withSource(layout, entry.path, source => observedEntry(layout, entry.path, source, [entry.size]));
    if (!file) fail();
    actual.push(file);
  }
  if (manifestDigest(actual) !== digest) fail();
}

async function safeResult<T>(run: () => Promise<T>, mayHaveRun: () => boolean = () => false): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (mayHaveRun()) {
      const failure = error instanceof RunFnError ? error : new RunFnError('TRANSFER_FAILED');
      throw Object.assign(new RunFnError(failure.code, { mayHaveRun: true, providerCode: failure.providerCode }),
        { message: failure.message });
    }
    if (error instanceof RunFnError) throw error;
    return fail();
  }
}

/** Read the committed digest and any pending transfer under the caller's allocation lock. */
export function workspaceStatus(allocationDir: string, bootId: string, expected?: Stats, checkParent?: () => void): Promise<WorkspaceStatus> {
  return safeResult(() => withLayout(allocationDir, async (layout) => {
    if (!isIdentity(bootId)) throw new RunFnError('INVALID_INPUT');
    const state = await readJournal(layout);
    if (state.pending) return { digest: state.digest, bootId, pendingOperationId: state.pending.id };
    await verifyManifest(layout, state.entries, state.digest);
    if (state.sequence > 0) await syncDirectory(layout.run);
    return { digest: state.digest, bootId };
  }, expected, checkParent));
}

/**
 * Apply or replay a transfer under the caller's allocation lock. A single operation
 * cannot change a path's spelling alias or swap a file and directory.
 */
export function applyWorkspace(
  allocationDir: string, bootId: string, input: WorkspaceApplyOptions,
  expected?: Stats, checkParent?: () => void,
): Promise<WorkspaceStatus> {
  let uncertain = false;
  const beforeMutation = () => { uncertain = true; };
  return safeResult(() => withLayout(allocationDir, async (layout) => {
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
        const actual = await withSource(layout, path, source => observedEntry(layout, path, source, [old?.size, next?.size]));
        if (!sameFile(actual, old) && !(pending.started && sameFile(actual, next))) fail();
        current.set(path, actual);
      }
      return current;
    };
    await inspectCurrent();
    if (!state.pending) await writeJournal(layout, { ...state, pending });

    if (updates.length > 0) {
      await layout.openStage();
      for (const [index, { file, entry }] of updates.entries()) {
        if (request.signal?.aborted) throw new RunFnError('ABORTED');
        layout.check();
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
          if (updates.length) {
            for (const index of updates.keys()) {
              layout.check();
              await removeTemporaryFile(layout, join(layout.stage, String(index)));
            }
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
    // Keep the receipt behind every touched directory's last rename or unlink.
    const lastWrite = new Map<string, string>();
    for (const path of [...updates.map(({ entry }) => entry.path), ...request.deletes]) {
      for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
        lastWrite.set(parent, path);
      }
    }
    for (const [index, { entry }] of updates.entries()) {
      if (request.signal?.aborted) throw new RunFnError('ABORTED');
      const staged = join(layout.stage, String(index));
      await withSource(layout, entry.path, async (target, check) => {
        await recheck(entry.path, target);
        check();
        if (sameFile(current.get(entry.path), entry)) await unlink(staged);
        else {
          beforeMutation();
          await rename(staged, target!.path);
        }
      }, lastWrite, beforeMutation);
    }
    for (const path of request.deletes) {
      if (request.signal?.aborted) throw new RunFnError('ABORTED');
      await withSource(layout, path, async (target, check) => {
        await recheck(path, target);
        check();
        if (target?.stat) { beforeMutation(); await unlink(target.path); }
      }, lastWrite);
    }

    await verifyManifest(layout, intended.values(), request.digest);
    for (const path of request.deletes) {
      await withSource(layout, path, async (target) => { if (target?.stat) fail(); });
    }
    if (updates.length || request.deletes.length) {
      layout.check();
      await syncDirectory(layout.src);
    }
    if (updates.length > 0) await syncDirectory(layout.stage);
    if (request.signal?.aborted) throw new RunFnError('ABORTED');
    const status = { digest: request.digest, bootId };
    const sequence = state.sequence + 1;
    beforeMutation();
    await writeJournal(layout, {
      version: 1, digest: status.digest, entries: [...intended.values()], sequence,
      receipts: [...state.receipts, { ...operation, sequence, status }],
    }).finally(layout.check);
    return status;
  }, expected, checkParent), () => uncertain);
}
