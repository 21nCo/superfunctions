import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadProject } from '@superfunctions/project';
import { loadSource } from '@superfunctions/project/source';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile as readSource } from '../facets.js';
import { formatJson, formatText, runLint, type Matcher, type Pack } from '../index.js';

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'sfs-lint-')); });
afterEach(() => rm(cwd, { recursive: true, force: true }));

async function write(files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, file)), { recursive: true });
    await writeFile(join(cwd, file), content);
  }
}
const pack = (match: Matcher, rule = {}): Pack => ({ id: 'demo', engine: '^0.1', rules: [{ id: 'demo/rule', message: 'Use the package.', match, ...rule }] });
const lint = async (packs: Pack[], includeTests = false) => runLint({ project: await loadProject({ cwd }), packs, includeTests });

describe.each(['typescript', 'lexer'])('facets from the %s', parser => {
  const read = async (path: string, source: string) => {
    const loaded = await loadSource();
    if (loaded.status !== 'loaded') throw new Error('typescript is a dev dependency');
    return readSource(path, source, {}, parser === 'typescript' ? loaded.source : undefined);
  };
  const values = async (path: string, source: string, facet: string) => (await read(path, source)).facet(facet).map(({ value }) => value);
  const code = `import a from 'static'; const b = import('dynamic'); const c = require('common');
createHmac('sha256', key); crypto.subtle.sign(x); db.query<Row<A>[]>('select 1'); getDb().query(x);
// commented('x')
const table = pgTable('jobs', {}); const text = "quoted('x')"; const sql = \`CREATE TABLE IF NOT EXISTS public.queue (id int)\`;`;
  const wrap: Record<string, (code: string) => string> = {
    svelte: text => `<!-- <script>hidden()</script> --><script lang="ts">${text}\n</script><p>outside()</p>`,
    vue: text => `<template>outside()</template><script>${text}\n</script>`,
    astro: text => `---\n${text}\n---\n<p>outside()</p>`,
  };
  it.each(['ts', 'js', 'mjs', 'cjs', 'tsx', 'jsx', 'svelte', 'vue', 'astro'])('reads a .%s file', async extension => {
    const source = (wrap[extension] ?? String)(code);
    const read = (facet: string) => values(`src/file.${extension}`, source, facet);
    expect(await read('imports')).toEqual(['static', 'dynamic', 'common']);
    expect(await read('calls')).toEqual(['require', 'createHmac', 'crypto.subtle.sign', 'db.query', '*.query', 'pgTable'].map(name =>
      name === '*.query' && parser === 'lexer' ? 'getDb.query' : name).map(name => name === 'getDb.query' ? '*.query' : name)
      .flatMap(name => name === '*.query' ? ['getDb', '*.query'] : [name]).sort((a, b) => 0));
    expect(await read('strings')).toEqual(expect.arrayContaining(['static', 'sha256', "quoted('x')"]));
    expect(await read('sqlTables')).toEqual(['jobs', 'queue']);
    expect(await read('sqlText')).toHaveLength(2);
  });
});
