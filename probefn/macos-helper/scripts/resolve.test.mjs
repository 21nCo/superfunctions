import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { ARCHITECTURES, HELPER_NAME, helperRelativePath, resolveHelper } from './resolve.mjs';

test('the package layout is macos-helper/<process.arch>/probefn-macos-helper', () => {
  assert.equal(HELPER_NAME, 'probefn-macos-helper');
  assert.equal(helperRelativePath('arm64'), 'macos-helper/arm64/probefn-macos-helper');
  assert.equal(helperRelativePath('x64'), 'macos-helper/x64/probefn-macos-helper');
});

test('each shipped architecture maps to its Swift and lipo name', () => {
  assert.deepEqual(ARCHITECTURES, { arm64: { swift: 'arm64', lipo: 'arm64' }, x64: { swift: 'x86_64', lipo: 'x86_64' } });
});

test('resolveHelper joins the package root and picks by architecture', () => {
  assert.equal(resolveHelper('/pkg', 'arm64'), path.join('/pkg', 'macos-helper', 'arm64', 'probefn-macos-helper'));
  assert.equal(resolveHelper('/pkg', 'x64'), path.join('/pkg', 'macos-helper', 'x64', 'probefn-macos-helper'));
});

test('an architecture the package does not ship is refused', () => {
  for (const arch of ['ia32', 'arm', 'constructor', '__proto__']) {
    assert.throws(() => resolveHelper('/pkg', arch), /no macOS helper is packaged/);
  }
});

test('the adapter resolver agrees with the layout', async () => {
  const source = await import('node:fs/promises').then(fs => fs.readFile(new URL('../../packages/core/src/macos-helper-path.ts', import.meta.url), 'utf8'));
  assert.match(source, /const HELPER_NAME = 'probefn-macos-helper'/);
  assert.match(source, /SHIPPED_ARCHITECTURES = \['arm64', 'x64'\]/);
  assert.match(source, /path\.join\(options\.packageRoot \?\? defaultPackageRoot\(\), 'macos-helper', arch, HELPER_NAME\)/);
  assert.deepEqual(Object.keys(ARCHITECTURES), ['arm64', 'x64']);
});
