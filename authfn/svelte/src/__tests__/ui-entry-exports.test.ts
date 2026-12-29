import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const workspace = new URL('../../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', workspace), 'utf8'));

describe('@authfn/svelte package entries', () => {
  let buildRoot: URL | undefined;

  beforeAll(() => {
    const scratch = mkdtempSync(join(tmpdir(), 'authfn-svelte-exports-'));
    buildRoot = pathToFileURL(`${scratch}/`);
    const npm = process.env.npm_execpath;
    const args = ['exec', '--', 'svelte-package', '-i', 'src', '-o', join(scratch, 'dist'), '--tsconfig', './tsconfig.json'];
    execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
      cwd: fileURLToPath(workspace),
      stdio: 'inherit',
      timeout: 60_000,
    });
  }, 65_000);

  afterAll(() => {
    if (buildRoot) rmSync(buildRoot, { recursive: true, force: true });
  });

  it('preserves the public root and publishes its runtime and declaration files', () => {
    const entry = manifest.exports['.'];
    expect(entry).toEqual({ types: './dist/index.d.ts', default: './dist/index.js' });
    expect(manifest.types).toBe(entry.types);
    expect(manifest.main).toBe(entry.default);
    expect(manifest.peerDependencies).toMatchObject({ '@authfn/client': expect.any(String), svelte: '^5.0.0' });
    expect(manifest.peerDependenciesMeta['@authfn/client']?.optional).toBeUndefined();

    const rootTypes = readFileSync(new URL(entry.types, buildRoot), 'utf8');
    for (const name of [
      'AuthFnSessionStore', 'AuthFnSessionsStore', 'AuthFnSignInStore',
      'createAuthFnClientContext', 'getAuthFnClientContext',
      'createAuthFnRegionalClientContext', 'getAuthFnRegionalClientContext',
      'createAuthFnSessionStore', 'createAuthFnSessionsStore', 'createAuthFnSignInStore',
    ]) {
      expect(rootTypes).toContain(name);
    }

    for (const extension of ['js', 'd.ts']) {
      for (const module of ['index', 'session-store', 'sessions-store', 'sign-in-store']) {
        const source = readFileSync(new URL(`dist/${module}.${extension}`, buildRoot), 'utf8');
        expect(source).not.toMatch(/@uifn\/|\.\/ui(?:[./'"\x60])/);
      }
    }
  });

  it('publishes a typed Svelte UI subpath with UIfn as an optional peer', () => {
    const entry = manifest.exports['./ui'];
    expect(Object.keys(entry)).toEqual(['types', 'svelte', 'default']);
    expect(entry).toEqual({
      types: './dist/ui/index.d.ts',
      svelte: './dist/ui/index.js',
      default: './dist/ui/index.js',
    });
    for (const target of new Set<string>(Object.values(entry))) {
      expect(readFileSync(new URL(target, buildRoot), 'utf8').trim()).not.toBe('');
    }
    expect(manifest.peerDependencies['@uifn/components-svelte']).toBe('>=0.0.33 <0.1.0');
    expect(manifest.peerDependenciesMeta['@uifn/components-svelte']).toEqual({ optional: true });
    expect(Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith('@uifn/'))).toEqual([]);
  });
});
