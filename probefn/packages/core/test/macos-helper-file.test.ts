import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveMacosHelperPath, type ResolveMacosHelperOptions } from '../src/macos-helper-path.js';

let directory: string;

beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), 'probefn-helper-file-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function writeHelper(file: string, mode: number): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'test helper, never started');
  chmodSync(file, mode); // the mode option of writeFileSync is narrowed by the umask
  return file;
}

function makeFolder(folder: string): string {
  mkdirSync(folder, { recursive: true });
  return folder;
}

// Windows has no execute permission, so there only a folder is refused. This follows the real host, not the `platform` option.
const unusable = [
  { kind: 'a folder', create: makeFolder },
  ...(process.platform === 'win32' ? [] : [{ kind: 'a file without execute permission', create: (file: string) => writeHelper(file, 0o644) }]),
];

function expectRefusal(options: ResolveMacosHelperOptions, message: string): void {
  expect(() => resolveMacosHelperPath(options)).toThrow(expect.objectContaining({ code: 'E_CONFIG_INVALID', retryable: false, message }));
}

describe('resolveMacosHelperPath with files on disk', () => {
  it('accepts an executable override and returns the given path', () => {
    const file = writeHelper(path.join(directory, 'custom-helper'), 0o755);
    expect(resolveMacosHelperPath({ override: file })).toBe(file);
  });

  it('accepts a symbolic link to an executable file and returns the path of the link', ({ skip }) => {
    const file = writeHelper(path.join(directory, 'custom-helper'), 0o755);
    const link = path.join(directory, 'linked-helper');
    try {
      symlinkSync(file, link);
    } catch (error) {
      // A standard Windows account may not create symbolic links. Everywhere else this is a failure.
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip();
      throw error;
    }

    expect(resolveMacosHelperPath({ override: link })).toBe(link);
  });

  it.each(unusable)('refuses an override that is $kind', ({ create }) => {
    const override = create(path.join(directory, 'custom-helper'));
    expectRefusal({ override }, `PROBEFN_MACOS_HELPER points at ${override}, which is not an executable file.`);
  });

  it('keeps the message for an override that does not exist', () => {
    const override = path.join(directory, 'mistyped-helper');
    expectRefusal({ override }, `PROBEFN_MACOS_HELPER points at ${override}, which does not exist.`);
  });

  it.each(unusable)('refuses a packaged helper that is $kind', ({ create }) => {
    const candidate = create(path.join(directory, 'macos-helper', 'arm64', 'probefn-macos-helper'));
    expectRefusal(
      { packageRoot: directory, arch: 'arm64', platform: 'darwin', override: '' },
      `The macOS helper for arm64 is missing or not an executable file (looked in ${candidate}). Set PROBEFN_MACOS_HELPER to a locally built probefn-macos-helper.`,
    );
  });

  it('passes over a folder and returns the executable helper in bare', () => {
    const moduleRoot = path.join(directory, 'packages', 'core');
    makeFolder(path.join(moduleRoot, 'macos-helper', 'arm64', 'probefn-macos-helper'));
    const file = writeHelper(path.join(directory, 'bare', 'macos-helper', 'arm64', 'probefn-macos-helper'), 0o755);

    expect(resolveMacosHelperPath({ moduleRoot, arch: 'arm64', platform: 'darwin', override: '' })).toBe(file);
  });
});
