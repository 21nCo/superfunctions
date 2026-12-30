import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inferAdoption } from '@superfunctions/project';
import { createFileMatcher } from '@superfunctions/project/files';
import { expect, it } from 'vitest';

it('matches prospective paths with the project glob syntax', () => {
  const root = join(tmpdir(), 'test-project-paths');
  const match = createFileMatcher(root, ['src/{auth,{session,profile}}.{ts,tsx}', 'src/(app)/adapters/**']);
  expect(['src/auth.ts', 'src/session.tsx', 'src/profile.ts', 'src/(app)/adapters/query.ts']
    .every(file => match(join(root, file)))).toBe(true);
  expect(['src/auth.js', 'src/.auth.ts', 'src/(app)/adapters/.hidden/query.ts', '../src/auth.ts']
    .some(file => match(join(root, file)))).toBe(false);
});

it('rejects brace patterns that expand to a parent segment or absolute path', () => {
  const root = join(tmpdir(), 'test-project-paths');
  const match = createFileMatcher(root, ['{src,..}/**', '{src,.}{,.}/**', '{/,src/}index.ts']);
  expect(match(join(root, 'src/index.ts'))).toBe(false);
  expect(match(join(root, '../index.ts'))).toBe(false);
});

it('reports each initializer with its import package and importing directory', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sfs-lint-initializers-'));
  try {
    const library = 'apps/web/src/server.ts';
    const file = join(cwd, library);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `
      import { authfn as init } from 'auth-alias/server';
      import { createMcpFnServer } from '@mcpfn/core';
      init({});
      createMcpFnServer({});
    `);
    const initializers: unknown[] = [];
    const result = await inferAdoption({
      cwd,
      config: { autoDiscover: { patterns: ['apps/*/src/*.ts'] } },
      dependenciesAt: () => [{
        name: 'auth-alias', section: 'dependencies',
        source: { kind: 'alias', spec: 'npm:authfn@*', packageName: 'authfn', range: '*' },
      }],
      onLibraryInitializer: initializer => initializers.push(initializer),
    });
    const directory = await realpath(dirname(file));
    expect(initializers).toEqual([
      { fn: 'authfn', packageName: 'auth-alias', directory },
      { fn: 'mcpfn', packageName: '@mcpfn/core', directory },
    ]);
    expect(result).toEqual({
      adoption: { authfn: { sources: ['libraries'] }, mcpfn: { sources: ['libraries'] } },
      libraryAnalysis: 'parsed',
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
