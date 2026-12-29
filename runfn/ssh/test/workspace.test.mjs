import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import {
  chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { describeWorkspaceFile, manifestDigest } from '@runfn/core';
import { workspaceApplyWireLimit } from '../dist/protocol.mjs';
import { applyWorkspace, workspaceStatus } from '../dist/workspace.mjs';

const boot = 'test-boot';
const reboot = 'test-reboot';
const file = (path, contents, executable = false) => ({ path, bytes: Buffer.from(contents), executable });
const digest = (...files) => manifestDigest(files.map(describeWorkspaceFile));

function copy(operationId, base, updates, deletes = []) {
  const entries = new Map(base.map((entry) => [entry.path, entry]));
  for (const path of deletes) entries.delete(path);
  for (const entry of updates) entries.set(entry.path, entry);
  return { operationId, baseDigest: digest(...base), digest: digest(...entries.values()), updates, deletes };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'runfn-workspace-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = join(root, 'src');
  const run = join(root, 'run');
  await mkdir(src, { mode: 0o700 });
  await mkdir(run, { mode: 0o700 });
  return {
    src, run,
    apply: (request, bootId = boot) => applyWorkspace(root, bootId, request),
    status: (bootId = boot) => workspaceStatus(root, bootId),
    read: (path) => readFile(join(src, path), 'utf8'),
  };
}

test('bounds the wire representation of a maximum workspace delta', () => {
  const entries = 10_000;
  const bytes = 64 * 1024 * 1024;
  const maxFilePath = `${'p'.repeat(255)}/`.repeat(15) + 'q'.repeat(255);
  const frame = JSON.stringify({ path: maxFilePath, executable: false, bytes: '' }).length + 1;
  const allocation = JSON.stringify({ id: 'i'.repeat(32), options: {
    operationId: 'o'.repeat(128), baseDigest: digest(), digest: digest(), updates: [], deletes: [],
  } }).length;
  const maxBase64 = 4 * (entries - 1 + Math.ceil((bytes - entries + 1) / 3));
  assert.ok(allocation + entries * frame + maxBase64 <= workspaceApplyWireLimit);
});

test('uses the RunFn operation ID format for workspace changes', async (t) => {
  const { apply } = await fixture(t);
  await assert.rejects(apply(copy('test:operation', [], [])), { code: 'INVALID_INPUT', mayHaveRun: false });
  assert.equal((await apply(copy('test.operation_1-2', [], []))).digest, digest());
});

test('copies additions, replacements and deletions into the same live tree', async (t) => {
  const { src, apply, status, read } = await fixture(t);
  const entry = file('public/app.txt', 'first');
  const script = file('tool', 'tool body', true);
  const initial = copy('initial', [], [entry, script]);
  assert.deepEqual(await status(), { digest: digest(), bootId: boot });
  const srcBefore = await lstat(src);
  assert.deepEqual(await apply(initial), { digest: initial.digest, bootId: boot });
  const publicBefore = await lstat(join(src, 'public'));
  const entryBefore = await lstat(join(src, entry.path));
  assert.equal(entryBefore.mode & 0o100, 0);
  assert.equal((await lstat(join(src, script.path))).mode & 0o100, 0o100);
  await mkdir(join(src, 'node_modules'));
  await symlink('missing-dependency', join(src, 'node_modules', 'ignored-link'));
  await writeFile(join(src, 'public', 'ignored.txt'), 'host output');

  const edit = copy('edit', [entry, script], [file(entry.path, 'second', true), file('renamed-tool', 'tool body', true)], [script.path]);
  assert.deepEqual(await apply(edit), { digest: edit.digest, bootId: boot });
  assert.deepEqual(await status(reboot), { digest: edit.digest, bootId: reboot });
  assert.equal(await read(entry.path), 'second');
  assert.equal(await read('public/ignored.txt'), 'host output');
  assert.equal(await read('renamed-tool'), 'tool body');
  await assert.rejects(read(script.path), { code: 'ENOENT' });
  assert.equal((await lstat(src)).ino, srcBefore.ino);
  assert.equal((await lstat(join(src, 'public'))).ino, publicBefore.ino);
  const entryAfter = await lstat(join(src, entry.path));
  assert.notEqual(entryAfter.ino, entryBefore.ino);
  assert.equal(entryAfter.mode & 0o100, 0o100);
});

test('retains the original acknowledgement for completed input across later copies and boots', async (t) => {
  const { apply, status, read } = await fixture(t);
  const base = [file('a', 'old a'), file('b', 'old b')];
  const initial = copy('initial', [], base);
  const ack = await apply(initial);
  const edit = copy('edit', base, [file('a', 'new a')]);
  await apply(edit);
  assert.deepEqual(await apply({ ...initial, updates: [...base].reverse() }, reboot), ack);
  await assert.rejects(apply({ ...initial, updates: [file('a', 'other a'), base[1]] }), { code: 'INVALID_INPUT' });
  await assert.rejects(apply({ ...initial, baseDigest: edit.digest }), { code: 'INVALID_INPUT' });
  assert.equal(await read('a'), 'new a');
  assert.deepEqual(await status(reboot), { digest: edit.digest, bootId: reboot });
});

test('replays a partial replacement and deletion before acknowledging the whole manifest', async (t) => {
  const { src, run, apply, status, read } = await fixture(t);
  const base = [file('a', 'old a'), file('b', 'old b'), file('remove', 'old file')];
  await apply(copy('initial', [], base));
  const edit = copy('edit', base, [file('a', 'new a'), file('b', 'new b', true)], ['remove']);
  const stage = join(run, 'transfer');
  // Force staging to fail after the journal is written and before any live write.
  await symlink(join(src, 'a'), join(stage, '0'));
  await assert.rejects(apply(edit), { code: 'PATH_OUTSIDE' });
  assert.equal(await read('a'), 'old a');
  assert.deepEqual(await status(), { digest: edit.baseDigest, pendingOperationId: 'edit', bootId: boot });
  await unlink(join(stage, '0'));

  // Reproduce the durable state left by a stopped helper after two live mutations.
  const journal = join(run, 'workspace.json');
  const interrupted = JSON.parse(await readFile(journal, 'utf8'));
  interrupted.pending.started = true;
  await writeFile(journal, JSON.stringify(interrupted));
  await writeFile(join(stage, '0'), 'new a', { mode: 0o600 });
  await writeFile(join(stage, '1'), 'new b', { mode: 0o700 });
  await rename(join(stage, '0'), join(src, 'a'));
  await unlink(join(src, 'remove'));
  const landed = await lstat(join(src, 'a'));

  assert.deepEqual(await status(reboot), { digest: edit.baseDigest, pendingOperationId: 'edit', bootId: reboot });
  await assert.rejects(apply({ ...edit, operationId: 'other' }), { code: 'PROVIDER_BUSY' });
  await assert.rejects(apply({ ...edit, deletes: [] }), { code: 'INVALID_INPUT' });
  await assert.rejects(apply({ ...edit, updates: [file('a', 'bad a'), edit.updates[1]] }), { code: 'INVALID_INPUT' });
  assert.equal(await read('b'), 'old b');

  const ack = await apply({ ...edit, updates: [...edit.updates].reverse() }, reboot);
  assert.deepEqual(ack, { digest: edit.digest, bootId: reboot });
  assert.deepEqual(await status(reboot), ack);
  assert.deepEqual(await apply(edit, reboot), ack);
  assert.equal((await lstat(join(src, 'a'))).ino, landed.ino);
  assert.equal(await read('b'), 'new b');
  assert.equal((await lstat(join(src, 'b'))).mode & 0o100, 0o100);
  await assert.rejects(read('remove'), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(journal, 'utf8')).sequence, 2);
});

test('preserves a host edit saved after inspecting a pending workspace change', async (t) => {
  const cases = [['replace', false, false], ['delete', true, false], ['replace during read', false, true]];
  for (const [name, remove, replaceDuringRead] of cases) await t.test(name, async (subtest) => {
    const { src, apply, read, status } = await fixture(subtest);
    const base = [file('a', 'old a'), file('b', 'old b')];
    await apply(copy('initial', [], base));
    const edit = copy('edit', base, remove ? [] : [file('a', 'new a'), file('b', 'new b')],
      remove ? ['a', 'b'] : []);
    const target = join(src, 'a');
    let checks = 0;
    const open = fs.open;
    const hook = replaceDuringRead ? subtest.mock.method(fs, 'open', async (path, ...args) => {
      const handle = await open(path, ...args);
      if (path.endsWith('/a') && ++checks === 3) {
        const readFile = handle.readFile.bind(handle);
        handle.readFile = async (...options) => {
          const replacement = join(src, 'editor-save');
          await writeFile(replacement, 'own a', { mode: 0o600 });
          await rename(replacement, target);
          return readFile(...options);
        };
      }
      return handle;
    }) : subtest.mock.method(fs, 'lstat', async (path, ...args) => {
      if (path.endsWith('/a') && ++checks === 3) await writeFile(target, 'own a');
      return lstatOriginal(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(apply(edit), { code: 'TRANSFER_FAILED' });
      assert.equal(await read('a'), 'own a');
      assert.equal(await read('b'), 'old b');
      assert.equal((await status()).pendingOperationId, 'edit');
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

const lstatOriginal = lstat;

test('marks an interrupted live change and its replay as uncertain until the receipt commits', async (t) => {
  const { apply, status, read } = await fixture(t);
  const base = [file('a', 'old a'), file('b', 'old b')];
  await apply(copy('initial', [], base));
  const edit = copy('edit', base, [file('a', 'new a'), file('b', 'new b')]);
  const original = fs.rename;
  const hook = t.mock.method(fs, 'rename', (from, to) => {
    if (to.endsWith('/b')) throw new Error('test interrupted rename');
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(apply(edit), { code: 'TRANSFER_FAILED', mayHaveRun: true });
      assert.equal(await read('a'), 'new a');
      assert.equal(await read('b'), 'old b');
      assert.equal((await status()).pendingOperationId, 'edit');
    }
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await apply(edit), { digest: edit.digest, bootId: boot });
});

test('discards staging slots and rolls back the journal on a fresh preflight refusal', async (t) => {
  const { src, run, apply, status } = await fixture(t);
  const base = [file('a', 'old a')];
  await apply(copy('initial', [], base));
  const stage = join(run, 'transfer');
  const original = fs.lstat;
  let inspected = 0;
  const hook = t.mock.method(fs, 'lstat', async (path, ...options) => {
    if (path.endsWith('/a') && ++inspected === 2) await writeFile(join(src, 'a'), 'own a');
    return original(path, ...options);
  });
  syncBuiltinESMExports();
  try {
    const edit = copy('refused', base, [file('a', 'new a'), file('b', 'new b')]);
    await assert.rejects(apply(edit), { code: 'TRANSFER_FAILED', mayHaveRun: false });
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  await writeFile(join(src, 'a'), base[0].bytes);
  assert.deepEqual(await status(), { digest: digest(...base), bootId: boot });
  await apply(copy('smaller', base, [file('a', 'new a')]));
  assert.deepEqual(await readdir(stage), []);
});

test('does not acknowledge a workspace receipt written in a moved run directory', async (t) => {
  const { run, apply, read } = await fixture(t);
  const moved = run + '-saved';
  const original = fs.rename;
  const hook = t.mock.method(fs, 'rename', async (from, to) => {
    if (to.endsWith('/workspace.json') && JSON.parse(await readFile(from, 'utf8')).sequence === 1) {
      await original(run, moved);
      await mkdir(run, { mode: 0o700 });
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(apply(copy('test-moved-journal', [], [file('a', 'new a')])),
      { code: 'PATH_OUTSIDE', mayHaveRun: true });
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await read('a'), 'new a');
  assert.deepEqual(await readdir(run), []);
});

test('refuses to apply through a workspace parent whose identity changes', async (t) => {
  const { src, apply, read } = await fixture(t);
  const base = [file('dir/a', 'old a')];
  await apply(copy('initial', [], base));
  const original = fs.lstat;
  let inspected = 0;
  const hook = t.mock.method(fs, 'lstat', async (path, ...options) => {
    const stat = await original(path, ...options);
    if (path.endsWith('/dir') && ++inspected > 1) stat.ino++;
    return stat;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(apply(copy('edit', base, [file('dir/a', 'new a')])), { code: 'PATH_OUTSIDE' });
    assert.equal(await read('dir/a'), 'old a');
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('refuses to report a digest read through a parent moved during status', { skip: process.platform !== 'linux' }, async (t) => {
  const { src, apply, status, read } = await fixture(t);
  await apply(copy('initial', [], [file('dir/item', 'tracked file')]));
  const parent = join(src, 'dir');
  const saved = join(src, 'saved');
  const original = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, ...options) => {
    if (path.endsWith('/item')) {
      await rename(parent, saved);
      await mkdir(parent, { mode: 0o700 });
      await writeFile(join(parent, 'item'), 'other file', { mode: 0o600 });
    }
    return original(path, ...options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(status(), { code: 'PATH_OUTSIDE' });
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await read('saved/item'), 'tracked file');
  assert.equal(await read('dir/item'), 'other file');
});

test('reports tracked files through a searchable parent without listing permission', {
  skip: process.platform !== 'linux' || process.getuid?.() === 0,
}, async (t) => {
  const { src, apply, status } = await fixture(t);
  const initial = copy('initial', [], [file('dir/item', 'tracked file')]);
  await apply(initial);
  const parent = join(src, 'dir');
  await chmod(parent, 0o100);
  try {
    assert.deepEqual(await status(), { digest: initial.digest, bootId: boot });
  } finally {
    await chmod(parent, 0o700);
  }
});

test('flushes shared workspace directories after their last update and before acknowledging', async (t) => {
  const { src, apply, status } = await fixture(t);
  const parent = join(src, 'dir');
  await mkdir(parent, { mode: 0o700 });
  const sourceInode = (await lstat(src)).ino;
  const parentInode = (await lstat(parent)).ino;
  const original = fs.open;
  const flushed = [];
  const hook = t.mock.method(fs, 'open', async (...args) => {
    const handle = await original(...args);
    const info = await handle.stat();
    if (info.isDirectory() && (info.ino === parentInode || info.ino === sourceInode)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        assert.deepEqual((await readdir(parent)).sort(), ['a', 'b', 'c']);
        flushed.push(info.ino);
        await sync();
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  const request = copy('test-flush', [], ['a', 'b', 'c'].map(name => file('dir/' + name, name)));
  try {
    assert.equal((await apply(request)).digest, request.digest);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(flushed, [parentInode, sourceInode]);
  assert.equal((await status()).digest, request.digest);
});

test('refuses unsafe or unexpected source nodes before replacing any file', async (t) => {
  const cases = [
    ['symlink parent', ({ src, run }) => symlink(run, join(src, 'parent')), 'parent/file', 'PATH_OUTSIDE'],
    ['symlink leaf', ({ src, run }) => symlink(join(run, 'workspace.json'), join(src, 'link')), 'link', 'PATH_OUTSIDE'],
    ['hard link', ({ src }) => link(join(src, 'a'), join(src, 'hard')), 'hard', 'PATH_OUTSIDE'],
    ['directory leaf', ({ src }) => mkdir(join(src, 'directory')), 'directory', 'PATH_OUTSIDE'],
    ['preexisting file', ({ src }) => writeFile(join(src, 'extra'), 'extra', { mode: 0o600 }), 'extra', 'TRANSFER_FAILED'],
    ['writable parent', async ({ src }) => {
      const parent = join(src, 'writable');
      await mkdir(parent);
      await chmod(parent, 0o777);
    }, 'writable/file', 'PATH_OUTSIDE'],
  ];
  for (const [name, setup, path, code] of cases) {
    await t.test(name, async (subtest) => {
      const working = await fixture(subtest);
      const base = [file('a', 'old a')];
      const initial = copy('initial', [], base);
      await working.apply(initial);
      await setup(working);
      await assert.rejects(working.apply(copy('edit', base, [file('a', 'new a'), file(path, 'extra')])), { code });
      assert.equal(await working.read('a'), 'old a');
      const cause = join(working.src, path.split('/')[0]);
      if (name === 'hard link') {
        await assert.rejects(working.status(), { code: 'PATH_OUTSIDE' });
        await unlink(cause);
      }
      assert.deepEqual(await working.status(), { digest: initial.digest, bootId: boot });
      if (name !== 'hard link') await rm(cause, { recursive: true });
      const retry = copy('retry', base, [file('a', 'new a'), file(path, 'extra')]);
      assert.deepEqual(await working.apply(retry), { digest: retry.digest, bootId: boot });
    });
  }
});

test('refuses an invalid base, intended digest, unowned delete or file/directory swap', async (t) => {
  const { apply, status, read } = await fixture(t);
  const base = [file('a', 'old a'), file('dir/leaf', 'old leaf')];
  const initial = copy('initial', [], base);
  await apply(initial);
  const edit = copy('edit', base, [file('a', 'new a')]);
  await assert.rejects(apply({ ...edit, baseDigest: digest() }), { code: 'TRANSFER_FAILED' });
  await assert.rejects(apply({ ...edit, digest: digest() }), { code: 'TRANSFER_FAILED' });
  await assert.rejects(apply({ ...edit, deletes: ['unowned'] }), { code: 'TRANSFER_FAILED' });
  for (const [path, remove] of [['a/leaf', 'a'], ['dir', 'dir/leaf'], ['DIR', 'dir/leaf']]) {
    await assert.rejects(apply(copy('swap', base, [file(path, 'new')], [remove])), { code: 'PATH_OUTSIDE' });
  }
  await assert.rejects(apply({ ...edit, updates: [file('../escape', 'new')] }), { code: 'PATH_OUTSIDE' });
  assert.deepEqual(await status(), { digest: initial.digest, bootId: boot });
  assert.equal(await read('a'), 'old a');
});

test('verifies unchanged tracked bytes before acknowledging a copy or reporting a clean status', async (t) => {
  const { src, apply, status, read } = await fixture(t);
  const base = [file('a', 'old a'), file('b', 'old b')];
  await apply(copy('initial', [], base));
  await writeFile(join(src, 'b'), 'bad b');
  await assert.rejects(status(reboot), { code: 'TRANSFER_FAILED' });
  const edit = copy('edit', base, [file('a', 'new a')]);
  await assert.rejects(apply(edit, reboot), { code: 'TRANSFER_FAILED' });
  await assert.rejects(status(reboot), { code: 'TRANSFER_FAILED' });
  assert.equal(await read('a'), 'old a');
  await writeFile(join(src, 'b'), base[1].bytes);
  assert.deepEqual(await status(reboot), { digest: edit.baseDigest, bootId: reboot });
  assert.deepEqual(await apply(edit, reboot), { digest: edit.digest, bootId: reboot });
});
