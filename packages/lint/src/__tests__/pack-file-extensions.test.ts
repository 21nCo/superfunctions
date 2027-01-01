import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProject } from '@superfunctions/project';
import { expect, it } from 'vitest';
import { runLint, type Pack } from '../index.js';

it('scans additional source types only when at least one pack requests them', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lint-extensions-'));
  try {
    const sourceExtensions = ['astro', 'cjs', 'js', 'jsx', 'mjs', 'sql', 'svelte', 'ts', 'tsx', 'vue'];
    const files = sourceExtensions.map(ext => `source.${ext}`);
    const extra = ['source.css', 'source.html'];
    await Promise.all([...files, ...extra, 'source.txt', 'source.test.css'].map(file => writeFile(join(cwd, file), '')));
    await writeFile(join(cwd, 'package.json'), '{"name":"test-lint-extensions"}');
    const project = await loadProject({ cwd });
    const checked = (id: string, fileExtensions?: readonly string[]): Pack => ({
      id, engine: '^0.1', fileExtensions,
      rules: [{
        id: `${id}/scan`, message: 'Scanned this file.',
        check(file, ctx) { ctx.report({ index: 0, match: file.path }); },
      }],
    });
    const run = async (packs: Pack[], includeTests = false) =>
      (await runLint({ project, packs, includeTests })).filter(result => result.pack === 'test')
        .map(result => result.file);

    expect(await run([checked('test')])).toEqual(files);
    const packs = [checked('test', ['html']), checked('test-css', ['css', 'html'])];
    expect(await run(packs)).toEqual([...files, extra[1]].sort());
    expect(await run(packs, true)).toEqual([...files, extra[1]].sort());
    const found = await runLint({ project, packs, includeTests: true });
    expect(found.filter(result => result.pack === 'test-css').map(result => result.file))
      .toEqual([...files, ...extra, 'source.test.css'].sort());
    await expect(run([checked('test', ['{html,css}'])])).rejects.toThrow('Invalid pack file extension');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
