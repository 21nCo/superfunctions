import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const workspace = new URL('../../', import.meta.url);
const manifestPath = new URL('package.json', workspace);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

describe('@authfn/svelte package entries', () => {
  let buildRoot: URL | undefined;

  beforeAll(() => {
    const scratchParent = fileURLToPath(new URL('.svelte-kit/', workspace));
    mkdirSync(scratchParent, { recursive: true });
    const scratch = mkdtempSync(join(scratchParent, 'authfn-exports-'));
    buildRoot = pathToFileURL(`${scratch}/`);
    const packagerManifest = createRequire(manifestPath).resolve('@sveltejs/package/package.json');
    const { bin } = JSON.parse(readFileSync(packagerManifest, 'utf8'));
    const packager = join(dirname(packagerManifest), bin['svelte-package']);

    // Keep the fixture in the workspace for dependency resolution and give it its own packaging cwd.
    copyFileSync(manifestPath, join(scratch, 'package.json'));
    copyFileSync(new URL('tsconfig.json', workspace), join(scratch, 'tsconfig.json'));
    cpSync(new URL('src', workspace), join(scratch, 'src'), { recursive: true });
    const args = ['-i', 'src', '-o', 'dist', '--tsconfig', './tsconfig.json'];
    execFileSync(process.execPath, [packager, ...args], {
      cwd: scratch,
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
    const rootJs = readFileSync(new URL(entry.default, buildRoot), 'utf8');
    expect(rootJs).toMatch(/\/\/# sourceMappingURL=data:application\/json;base64,/);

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
