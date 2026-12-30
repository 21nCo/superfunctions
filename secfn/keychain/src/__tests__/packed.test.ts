import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const packageRoot = fileURLToPath(new URL('../..', import.meta.url));

// Records every native file Node opens. The call after the import shows that the record works.
const consumer = `
const opened = [];
const dlopen = process.dlopen;
process.dlopen = function (module, file, ...rest) { opened.push(file); return dlopen.call(this, module, file, ...rest); };
const { openKeyStore, KeyStoreError } = await import('@secfn/keychain');
const { createMemoryKeyStore } = await import('@secfn/keychain/testing');
const store = openKeyStore({ service: 'secfn-keychain-packed-test' });
await createMemoryKeyStore().available();
const atImport = opened.length;
const state = await store.available();
console.log(JSON.stringify({ atImport, afterCall: opened.length, state, error: typeof KeyStoreError }));
`;

it('installs from the packed file and loads the native part at the first call only', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'secfn-keychain-packed-')));
  try {
    const source = join(folder, 'source');
    const target = join(folder, 'target');
    await mkdir(source);
    await mkdir(target);
    for (const file of ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE']) await cp(join(packageRoot, file), join(source, file));
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    await run(process.execPath, [tsc, '-p', join(packageRoot, 'tsconfig.build.json'), '--outDir', join(source, 'dist')]);
    const packed = await run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', folder], { cwd: source });
    const [{ filename, files }] = JSON.parse(packed.stdout) as [{ filename: string; files: { path: string }[] }];
    expect(files.map(({ path }) => path).filter((path) => !path.startsWith('dist/')).sort())
      .toEqual(['CHANGELOG.md', 'LICENSE', 'README.md', 'package.json']);
    expect(files.some(({ path }) => path.includes('__tests__'))).toBe(false);

    await writeFile(join(target, 'package.json'), '{ "private": true, "type": "module" }');
    await writeFile(join(target, 'consumer.mjs'), consumer);
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', join(folder, filename)], { cwd: target });
    const { stdout } = await run(process.execPath, ['consumer.mjs'], { cwd: target, timeout: 90_000 });
    const result = JSON.parse(stdout) as { atImport: number; afterCall: number; state: { ok: boolean }; error: string };
    expect(result).toMatchObject({ atImport: 0, error: 'function' });
    expect(result.afterCall).toBeGreaterThan(0);
    expect(typeof result.state.ok).toBe('boolean');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 180_000);
