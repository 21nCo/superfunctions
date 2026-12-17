import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isProbefnError } from '@probefn/contracts/errors';

import { resolveMacosHelperPath } from '../src/macos-helper-path.js';

const root = path.resolve('/test-package');
const present = () => true;

describe('resolveMacosHelperPath', () => {
  it('picks the binary by architecture', () => {
    expect(resolveMacosHelperPath({ packageRoot: root, arch: 'arm64', platform: 'darwin', override: '', fileExists: present }))
      .toBe(path.join(root, 'macos-helper', 'arm64', 'probefn-macos-helper'));
    expect(resolveMacosHelperPath({ packageRoot: root, arch: 'x64', platform: 'darwin', override: '', fileExists: present }))
      .toBe(path.join(root, 'macos-helper', 'x64', 'probefn-macos-helper'));
  });

  it('falls back from the package root to probefn/bare when running from the source tree', () => {
    const seen: string[] = [];
    const found = resolveMacosHelperPath({
      arch: 'arm64', platform: 'darwin', override: '',
      fileExists: file => { seen.push(file); return file.includes(`${path.sep}bare${path.sep}`); },
    });
    expect(found).toBe(path.resolve(import.meta.dirname, '..', '..', '..', 'bare', 'macos-helper', 'arm64', 'probefn-macos-helper'));
    expect(seen).toHaveLength(2);
  });

  it('keeps an installed or bundled package inside its own directory', () => {
    const seen: string[] = [];
    const installed = path.resolve('/test-project/node_modules/probefn');
    expect(() => resolveMacosHelperPath({
      moduleRoot: installed, arch: 'arm64', platform: 'darwin', override: '',
      fileExists: file => { seen.push(file); return false; },
    })).toThrow(/missing/);
    expect(seen).toEqual([path.join(installed, 'macos-helper', 'arm64', 'probefn-macos-helper')]);
  });

  it('lets an override win', () => {
    expect(resolveMacosHelperPath({ override: '/test/custom-helper', platform: 'linux', fileExists: present })).toBe(path.resolve('/test/custom-helper'));
  });

  it('refuses an override that does not exist with E_CONFIG_INVALID', () => {
    try {
      resolveMacosHelperPath({ override: '/test/mistyped-helper', fileExists: () => false });
      throw new Error('expected a refusal');
    } catch (error) {
      expect(isProbefnError(error) && error.code).toBe('E_CONFIG_INVALID');
    }
  });

  it('refuses other platforms, other architectures and a missing binary with E_CONFIG_INVALID', () => {
    const attempts = [
      { packageRoot: root, arch: 'arm64', platform: 'linux', fileExists: present },
      { packageRoot: root, arch: 'ia32', platform: 'darwin', fileExists: present },
      { packageRoot: root, arch: 'arm64', platform: 'darwin', fileExists: () => false },
    ];
    for (const options of attempts) {
      try {
        resolveMacosHelperPath({ ...options, override: '' });
        throw new Error('expected a refusal');
      } catch (error) {
        expect(isProbefnError(error) && error.code).toBe('E_CONFIG_INVALID');
      }
    }
  });
});
