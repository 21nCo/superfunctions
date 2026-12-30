import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, readdir, rm, stat, writeFile, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalStorageAdapter } from './adapter.js';
import { runConformanceTests, validateCapabilities } from '@superfunctions/storage';

describe('@superfunctions/storage-local', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `storage-local-test-${Date.now()}`);
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  describe('Adapter instantiation (STORAGE-001)', () => {
    it('should create adapter with correct name', () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      expect(adapter.name).toBe('local');
    });

    it('should be stateless - factory returns immutable instance', () => {
      const adapter1 = createLocalStorageAdapter({ rootDir: testDir });
      const adapter2 = createLocalStorageAdapter({ rootDir: testDir });
      expect(adapter1).not.toBe(adapter2);
    });
  });

  describe('Capabilities (STORAGE-002)', () => {
    it('should declare accurate capabilities for local storage', () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      expect(adapter.capabilities).toEqual({
        signedUploadUrls: false,
        signedDownloadUrls: false,
        multipart: false,
        proxyStreamingUpload: true,
        proxyStreamingDownload: true,
      });
    });

    it('should pass capability validation', () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const result = validateCapabilities(adapter.capabilities);
      expect(result.ok).toBe(true);
    });
  });

  describe('Conformance tests', () => {
    it('should pass all conformance tests', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const result = await runConformanceTests(adapter);
      expect(result.ok).toBe(true);
      expect(result.failed).toHaveLength(0);
    });
  });

  /** Whether this disk itself takes both names for one file, asked without the adapter. */
  const isOneFile = async (name: string, other: string) => {
    const [own, found] = await Promise.all([name, other].map((entry) => stat(join(testDir, entry), { bigint: true }).catch(() => null)));
    return own !== null && own.ino === found?.ino && own.dev === found.dev;
  };

  describe('statObject (STORAGE-003)', () => {
    it('should return file stats for existing file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const testFile = join(testDir, 'test.txt');
      await writeFile(testFile, 'hello world');

      const stat = await adapter.statObject({ key: 'test.txt' });
      expect(stat.key).toBe('test.txt');
      expect(stat.size).toBe(11);
      expect(stat.lastModifiedAt).toBeDefined();
    });

    it('should report one key for every spelling of it', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await mkdir(join(testDir, 'external'), { recursive: true });
      await writeFile(join(testDir, 'external', 'a.txt'), 'content');
      for (const key of ['external/a.txt', 'external//a.txt', 'external///a.txt']) {
        expect(await adapter.statObject({ key })).toMatchObject({ key: 'external/a.txt', size: 7 });
      }
      // The name on disk, where the file system ignores letter case.
      if (await isOneFile('external/a.txt', 'External/A.txt')) {
        expect((await adapter.statObject({ key: 'External/A.txt' })).key).toBe('external/a.txt');
      }
    });

    it.each([['\u0130.txt', 'i\u0307.txt'], ['\u1e9e.txt', '\u00df.txt']])('should report the name on disk for letters that meet only in lower case', async (onDisk, spelling) => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, onDisk), 'content');
      if (await isOneFile(onDisk, spelling)) {
        const [listed] = await readdir(testDir);
        expect((await adapter.statObject({ key: spelling })).key).toBe(listed);
      }
    });

    it('should name the key a missing file would be kept under', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await mkdir(join(testDir, 'external'), { recursive: true });
      await expect(adapter.statObject({ key: 'external//new//b.txt' })).rejects.toMatchObject({
        code: 'STORAGE_NOT_FOUND', key: 'external/new/b.txt', Key: 'external//new//b.txt',
      });
    });

    it('should not name the key as missing while the root folder is not there', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: join(testDir, 'unmounted') });
      const error = await adapter.statObject({ key: 'a.txt' }).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ code: 'STORAGE_NOT_FOUND' });
      expect(error).not.toHaveProperty('Key');
    });

    it('should refuse a dot segment with a code of its own', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await expect(adapter.statObject({ key: 'external/./a.txt' })).rejects.toMatchObject({ code: 'STORAGE_INVALID_KEY' });
    });

    it('should keep the names of a key that passes a symlink inside the root', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await mkdir(join(testDir, 'real'), { recursive: true });
      await writeFile(join(testDir, 'real', 'a.txt'), 'content');
      await symlink(join(testDir, 'real'), join(testDir, 'link'));
      expect(await adapter.statObject({ key: 'link/a.txt' })).toMatchObject({ key: 'link/a.txt' });
    });

    it('should throw STORAGE_NOT_FOUND for missing file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      await expect(adapter.statObject({ key: 'missing.txt' })).rejects.toMatchObject({
        code: 'STORAGE_NOT_FOUND',
      });
    });

    it('should throw STORAGE_NOT_FOUND for directories', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await mkdir(join(testDir, 'subdir'));

      await expect(adapter.statObject({ key: 'subdir' })).rejects.toMatchObject({
        code: 'STORAGE_NOT_FOUND',
      });
    });
  });

  describe('deleteObject (STORAGE-003)', () => {
    it('should delete existing file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const testFile = join(testDir, 'test.txt');
      await writeFile(testFile, 'hello');

      await adapter.deleteObject({ key: 'test.txt' });

      await expect(adapter.statObject({ key: 'test.txt' })).rejects.toMatchObject({
        code: 'STORAGE_NOT_FOUND',
      });
    });

    it('should be idempotent - not throw for missing file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await expect(adapter.deleteObject({ key: 'missing.txt' })).resolves.toBeUndefined();
      await expect(adapter.deleteObject({ key: 'missing.txt' })).resolves.toBeUndefined();
    });
  });

  describe('openUploadStream', () => {
    it('should write data to file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const stream = await adapter.openUploadStream!({ key: 'upload.txt' });
      const writer = stream.getWriter();

      await writer.write(new TextEncoder().encode('hello '));
      await writer.write(new TextEncoder().encode('world'));
      await writer.close();

      const content = await readFile(join(testDir, 'upload.txt'), 'utf-8');
      expect(content).toBe('hello world');
    });

    it('should create nested directories', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const stream = await adapter.openUploadStream!({ key: 'a/b/c/file.txt' });
      const writer = stream.getWriter();

      await writer.write(new TextEncoder().encode('nested'));
      await writer.close();

      const content = await readFile(join(testDir, 'a/b/c/file.txt'), 'utf-8');
      expect(content).toBe('nested');
    });
  });

  describe('openDownloadStream', () => {
    it('should read data from file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'download.txt'), 'hello world');

      const stream = await adapter.openDownloadStream!({ key: 'download.txt' });
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const content = new TextDecoder().decode(Buffer.concat(chunks));
      expect(content).toBe('hello world');
    });

    it('should support range requests - middle of file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'range.txt'), '0123456789');

      const stream = await adapter.openDownloadStream!({
        key: 'range.txt',
        range: { start: 2, endInclusive: 5 },
      });
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const content = new TextDecoder().decode(Buffer.concat(chunks));
      expect(content).toBe('2345');
    });

    it('should support range requests - from start', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'range.txt'), 'ABCDEFGHIJ');

      const stream = await adapter.openDownloadStream!({
        key: 'range.txt',
        range: { start: 0, endInclusive: 4 },
      });
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const content = new TextDecoder().decode(Buffer.concat(chunks));
      expect(content).toBe('ABCDE');
    });

    it('should support range requests - to end', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'range.txt'), 'ABCDEFGHIJ');

      const stream = await adapter.openDownloadStream!({
        key: 'range.txt',
        range: { start: 5, endInclusive: 9 },
      });
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const content = new TextDecoder().decode(Buffer.concat(chunks));
      expect(content).toBe('FGHIJ');
    });

    it('should throw STORAGE_NOT_FOUND for missing file', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      await expect(adapter.openDownloadStream!({ key: 'missing.txt' })).rejects.toMatchObject({
        code: 'STORAGE_NOT_FOUND',
      });
    });

    it('should reject invalid range - negative start', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'range.txt'), '0123456789');

      await expect(
        adapter.openDownloadStream!({
          key: 'range.txt',
          range: { start: -1, endInclusive: 5 },
        })
      ).rejects.toThrow('Invalid range');
    });

    it('should reject invalid range - end before start', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'range.txt'), '0123456789');

      await expect(
        adapter.openDownloadStream!({
          key: 'range.txt',
          range: { start: 5, endInclusive: 2 },
        })
      ).rejects.toThrow('Invalid range');
    });

    it('should reject invalid range - start beyond file size', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'range.txt'), '0123456789');

      await expect(
        adapter.openDownloadStream!({
          key: 'range.txt',
          range: { start: 100, endInclusive: 200 },
        })
      ).rejects.toThrow('Invalid range');
    });
  });

  describe('upload streams', () => {
    it('makes the object visible only on close and leaves nothing on abort', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const stream = await adapter.openUploadStream!({ key: 'a/part1' });
      const writer = stream.getWriter();
      await writer.write(new Uint8Array([1, 2, 3]));
      await expect(adapter.statObject({ key: 'a/part1' })).rejects.toThrow();
      await writer.abort(new Error('too large'));
      const { readdir } = await import('node:fs/promises');
      expect(await readdir(join(testDir, 'a'))).toEqual([]);

      const ok = (await adapter.openUploadStream!({ key: 'a/part1' })).getWriter();
      await ok.write(new Uint8Array([1, 2, 3]));
      await ok.close();
      expect((await adapter.statObject({ key: 'a/part1' })).size).toBe(3);
      expect(await readdir(join(testDir, 'a'))).toEqual(['part1']);
    });

    it('removes the temporary file when a write fails and the stream errors', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const { readdir, rm: remove } = await import('node:fs/promises');
      const stream = await adapter.openUploadStream!({ key: 'b/part1' });
      const writer = stream.getWriter();
      await writer.write(new Uint8Array([1]));
      // Remove the directory under the stream so the next write or close fails.
      await remove(join(testDir, 'b'), { recursive: true, force: true });
      await writer.close().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      const leftovers = await readdir(testDir, { recursive: true }).catch(() => []);
      expect(leftovers.filter((name) => String(name).endsWith('.tmp'))).toEqual([]);
    });

    it('keeps a long final segment within the name limit', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const key = `c/${'n'.repeat(240)}`;
      const writer = (await adapter.openUploadStream!({ key })).getWriter();
      await writer.write(new Uint8Array([1, 2]));
      await writer.close();
      expect((await adapter.statObject({ key })).size).toBe(2);
    });
  });

  describe('Security - Path traversal prevention', () => {
    it('should prevent path traversal with ../', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      await expect(adapter.statObject({ key: '../../../etc/passwd' })).rejects.toThrow(
        'path traversal'
      );
    });

    it('should prevent path traversal with ..\\', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      await expect(adapter.statObject({ key: '..\\..\\etc\\passwd' })).rejects.toThrow(
        'path traversal'
      );
    });

    it('should prevent absolute paths', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      await expect(adapter.statObject({ key: '/etc/passwd' })).rejects.toThrow('absolute paths');
    });

    it('should prevent empty keys', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      await expect(adapter.statObject({ key: '' })).rejects.toThrow('cannot be empty');
    });

    it('should prevent null bytes in key', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      await expect(adapter.statObject({ key: 'test\0.txt' })).rejects.toThrow('forbidden character');
    });

    it('should prevent traversal via symlink', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });

      const outsideDir = join(tmpdir(), `outside-${Date.now()}`);
      await mkdir(outsideDir, { recursive: true });
      await writeFile(join(outsideDir, 'secret.txt'), 'secret data');

      try {
        await symlink(outsideDir, join(testDir, 'link'));

        await expect(adapter.statObject({ key: 'link/secret.txt' })).rejects.toThrow(
          'path traversal'
        );
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('should refuse dot segments that stay inside the root', async () => {
      // Regression for FILE-30 F-01: `t1/bob/f/v-../../../alice/f/v-report.txt`
      // normalizes to a path inside the root, so it used to name alice's object.
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await mkdir(join(testDir, 'alice'), { recursive: true });
      await writeFile(join(testDir, 'alice', 'report.txt'), 'alice data');

      const keys = ['bob/x/../../alice/report.txt', './alice/report.txt', 'alice/./report.txt'];
      for (const key of keys) {
        await expect(adapter.statObject({ key })).rejects.toThrow('path traversal');
        await expect(adapter.deleteObject({ key })).rejects.toThrow('path traversal');
      }
      expect(await readFile(join(testDir, 'alice', 'report.txt'), 'utf8')).toBe('alice data');
    });

    it('should treat a backslash as part of a name on POSIX', async () => {
      if (process.platform === 'win32') return;
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await writeFile(join(testDir, 'archive\\.\\report.txt'), 'literal name');
      const stat = await adapter.statObject({ key: 'archive\\.\\report.txt' });
      expect(stat.size).toBe(12);
    });

    it('should still allow dots inside a segment', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      await mkdir(join(testDir, 'acme.com'), { recursive: true });
      await writeFile(join(testDir, 'acme.com', 'a..b.txt'), 'content');

      const stat = await adapter.statObject({ key: 'acme.com/a..b.txt' });
      expect(stat.size).toBe(7);
    });

    it('should allow safe nested paths', async () => {
      const adapter = createLocalStorageAdapter({ rootDir: testDir });
      const nestedPath = join(testDir, 'a', 'b', 'c');
      await mkdir(nestedPath, { recursive: true });
      await writeFile(join(nestedPath, 'file.txt'), 'content');

      const stat = await adapter.statObject({ key: 'a/b/c/file.txt' });
      expect(stat.key).toBe('a/b/c/file.txt');
    });
  });
});
