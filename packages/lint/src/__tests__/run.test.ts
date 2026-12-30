import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadProject } from '@superfunctions/project';
import { readProjectSourceFile } from '@superfunctions/project/files';
import { loadSource } from '@superfunctions/project/source';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile as readSource } from '../facets.js';
import { formatJson, formatText, runLint, type Matcher, type Pack } from '../index.js';

vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, platform: vi.fn(os.platform) };
});
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readlink: vi.fn(fs.readlink) };
});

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
    expect((await read('calls')).sort()).toEqual(
      ['*.query', 'createHmac', 'crypto.subtle.sign', 'db.query', 'getDb', 'pgTable', 'require']);
    expect(await read('strings')).toEqual(expect.arrayContaining(['static', 'sha256', "quoted('x')"]));
    expect(await read('sqlTables')).toEqual(['jobs', 'queue']);
    expect(await read('sqlText')).toHaveLength(2);
  });

  it('handles spread imports, arrow bodies and script-end comments', async () => {
    const source = `<script>const entry: Map<string, string> = { ...require('legacy') };
      const arrow = () => ({}); // hidden()</script>`;
    expect(await values('sample.vue', source, 'imports')).toEqual(['legacy']);
    expect(await values('sample.vue', source, 'calls')).toEqual(['require']);
    expect((await read('sample.vue', source)).text).not.toContain('hidden');
  });

  it('keeps calls to a function named async', async () => {
    const source = "it('x', async(() => { a(); })); const b = ok ? async(1) : 2; const c = async() === 3;";
    expect((await values('a.ts', source, 'calls')).sort()).toEqual(['a', 'async', 'async', 'async', 'it']);
  });

  it.each([
    ['contextual names', "import { of } from 'rxjs'; of(1); for (const x of (items)) {} for (const x of of(2)) {}"],
    ['member paths', "import.meta.glob('./*.md'); (mysql as any).createPool(o); function make() { return (factory as F)(x); }"],
    ['awaited async helper', 'async function setup(ready) { return ready ? await async() : null; }'],
  ])('keeps calls on %s', async (kind, source) => {
    const expected = kind === 'contextual names' ? ['of', 'of'] :
      kind === 'member paths' ? ['import.meta.glob', 'mysql.createPool', 'factory'] : ['async'];
    expect(await values('a.ts', source, 'calls')).toEqual(expected);
  });

  it('requires static specifiers and reads division without swallowing operands', async () => {
    expect(await values('a.ts', "require('adapter-' + engine); import('real'); require('also-real');", 'imports'))
      .toEqual(['real', 'also-real']);
    const source = "const a = used! / limit('legacy'); // ratio\nconst b = range.from / 2, h = legacy('other') / 2; const c = !/fake('ignored')/.test(s);";
    expect(await values('a.ts', source, 'strings')).toEqual(['legacy', 'other']);
    expect(await values('a.ts', source, 'calls')).toEqual(expect.arrayContaining(['limit', 'legacy']));
  });

  it.each([
    ['a.vue', '<script src="./a.ts" />'],
    ['a.astro', '<Script src="./a.js" />'],
  ])('keeps markup after an external script outside the %s script ranges', async (file, opening) => {
    const source = opening + '<p>outside()</p><script>inside()</script>';
    expect(await values(file, source, 'calls')).toEqual(['inside']);
  });

  it.each([
    ['typed property arrows', 'const handlers = { run: async (job: Job): Promise<void> => execute(job) };', ['execute']],
    ['default export arrows', 'export default async (): Promise<void> => {};', []],
    ['nested ternary calls', 'const value = first ? second ? data : async(1) : fallback;', ['async']],
    ['grouped casts with logical operators', '(first as Client ?? second).send(); (first as Client || second).send();', ['*.send', '*.send']],
    ['comparisons with cast operands', '(amount as number) < (min as number) || (amount as number) > (max as number);', []],
    ['parenthesized for-of targets', 'let item; for ((item) of (items)) { use(item); }', ['use']],
    ['await in a script without imports', 'const value = await (await fetch(url)).json();', ['*.json', 'fetch']],
  ])('source regression calls with %s', async (_, source, expected) => {
    expect((await values('a.ts', source, 'calls')).sort()).toEqual(expected);
  });

  it.each([
    'if (ready()) !/pattern("hidden")/.test(text); use("visible");',
    'function check() { return /* comment */ !/pattern("hidden")/.test("visible"); }',
  ])('source regression strings after prefix negation in %s', async source => {
    expect(await values('a.ts', source, 'strings')).toEqual(['visible']);
  });

  it('source regression script tags with a slash in an unquoted attribute', async () => {
    expect(await values('a.vue', '<script data-x=value/>legacy()</script>', 'calls')).toEqual(['legacy']);
  });
});

it.each<[string, Matcher, string, string, string[]]>([
  ['importFrom', { importFrom: '@clerk/*' }, 'a.ts', "import x from '@clerk/nextjs/server';\nimport y from 'clerk';", ['@clerk/nextjs/server']],
  ['call', { call: '*.subtle.sign' }, 'a.ts', "crypto.subtle.sign(k); sign(k); const s = 'crypto.subtle.sign(k)';", ['crypto.subtle.sign']],
  ['stringLiteral', { stringLiteral: 'createHmac' }, 'a.ts', "createHmac(k); const s = 'use createHmac(k)';", ['createHmac']],
  ['sqlTable', { sqlTable: '(^|_)jobs$' }, 'a.sql', '-- create table old_jobs (id int);\nCREATE TABLE "Email_Jobs" (id int);', ['Email_Jobs']],
  ['quoted sqlTable', { sqlTable: '^email-jobs$' }, 'a.ts', 'const q = `CREATE TABLE "${schema}"."email-jobs" (id int)`;', ['email-jobs']],
  ['SQL command without whitespace', { sqlText: 'for update' }, 'a.ts', "const q = 'SELECT(id) FROM jobs FOR UPDATE';", ['FOR UPDATE']],
  ['incomplete SQL and prose', { sqlTable: '.' }, 'a.ts', "db.run('CREATE TABLE IF NOT EXISTS ' + name); say('we create a table for you');", []],
  ['SQL table modifiers', { sqlTable: 'jobs' }, 'a.sql', 'CREATE OR REPLACE TEMPORARY TABLE jobs (id int);', ['jobs']],
  ['source regression dialect table modifiers', { sqlTable: '.' }, 'a.sql', 'CREATE PRIVATE TEMPORARY TABLE jobs (id int);\nCREATE DYNAMIC TABLE live AS SELECT 1;\nCREATE SNAPSHOT TABLE saved CLONE original;', ['jobs', 'live', 'saved']],
  ['source regression parenthesized text is not SQL', { sqlText: 'drop' }, 'a.ts', "const label = 'drop(item)';", []],
  ['escaped form feed', { stringLiteral: '^f$' }, 'a.ts', "const text = '\\f';", []],
  ['sqlText', { sqlText: 'for update\\s+skip locked' }, 'a.ts', 'const q = `SELECT 1 FOR UPDATE SKIP LOCKED`; // FOR UPDATE SKIP LOCKED', ['FOR UPDATE SKIP LOCKED']],
  ['routeFile', { routeFile: 'oauth/token' }, 'src/routes/oauth/token/+server.ts', 'export {};', ['src/routes/oauth/token/+server.ts']],
  ['fileMentions', { fileMentions: 'webhook' }, 'a.ts', '// webhook\nconst Webhook = 1;', ['Webhook']],
  ['any', { any: [{ call: 'a' }, { call: 'b' }] }, 'a.ts', 'a(); b(); c();', ['a', 'b']],
  ['all', { all: [{ fileMentions: 'webhook' }, { call: 'createHmac' }] }, 'a.ts', 'const webhook = createHmac();', ['createHmac']],
  ['all, one missing', { all: [{ fileMentions: 'webhook' }, { call: 'createHmac' }] }, 'a.ts', 'createHmac(); // webhook', []],
  ['not', { all: [{ call: 'a' }, { not: { fileMentions: 'safe' } }] }, 'a.ts', 'a();', ['a']],
  ['all with a negative guard', { all: [{ not: { importFrom: 'safe' } }, { fileMentions: 'legacy' }] }, 'a.ts', 'const legacy = 1;', ['legacy']],
])('matches %s', async (_, match, file, source, expected) => {
  await write({ [file]: source });
  expect((await lint([pack(match)])).map(finding => finding.match)).toEqual(expected);
});

it.each([
  ['SvelteKit', 'src/routes/api/+server.ts'], ['Next app router', 'app/api/route.ts'],
  ['Next pages router', 'pages/api/a.ts'], ['Astro', 'src/pages/api/a.astro'],
])('finds %s route files', async (_, file) => {
  await write({ [file]: '', 'src/lib/api/a.ts': '' });
  expect((await lint([pack({ routeFile: 'api' })])).map(finding => finding.file)).toEqual([file]);
});

it('skips test files unless they are included', async () => {
  await write({ 'a.test.ts': 'a();', '__tests__/b.ts': 'a();' });
  expect(await lint([pack({ call: 'a' })])).toEqual([]);
  expect(await lint([pack({ call: 'a' })], true)).toHaveLength(2);
});

it.each([['missing', 'missing.ts'], ['directory', 'src'], ['looping', 'alias.ts']])('skips a source-named symlink to a %s target', async (kind, target) => {
  await write({ 'src/valid.ts': 'a();' });
  await symlink(target, join(cwd, 'alias.ts'), kind === 'directory' ? 'dir' : 'file');
  expect((await lint([pack({ call: 'a' })])).map(finding => finding.file)).toEqual(['src/valid.ts']);
});

it('keeps file reads inside the project', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'sfs-lint-sibling-'));
  try {
    await write({ 'src/valid.txt': 'a();' });
    await writeFile(join(outside, 'source.ts'), 'a();');
    await symlink('src/valid.txt', join(cwd, 'inside.ts'), 'file');
    await symlink(join(outside, 'source.ts'), join(cwd, 'outside.ts'), 'file');
    expect((await lint([pack({ call: 'a' })])).map(finding => finding.file)).toEqual(['inside.ts']);
  } finally { await rm(outside, { recursive: true, force: true }); }
});

it('source regression requires an absolute root at the public file reader', async () => {
  await write({ 'source.ts': 'a();' });
  const source = join(cwd, 'source.ts');
  await expect(async () => readProjectSourceFile(source, undefined as unknown as string)).rejects.toThrow('absolute project root');
  await expect(async () => readProjectSourceFile(source, '.')).rejects.toThrow('absolute project root');
  await expect(readProjectSourceFile(source, cwd)).resolves.toBe('a();');
});

it('rejects unsupported platforms before walking the project', async () => {
  const project = await loadProject({ cwd });
  const walkFiles = vi.fn(project.walkFiles);
  vi.mocked(platform).mockReturnValueOnce('win32');
  await expect(runLint({ project: { ...project, walkFiles }, packs: [pack({ call: 'a' })] }))
    .rejects.toThrow('Superfunctions lint currently runs only on macOS and Linux.');
  expect(walkFiles).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== 'linux')('reports an unavailable descriptor path instead of skipping the source', async () => {
  await write({ 'source.ts': 'a();' });
  const file = join(cwd, 'source.ts');
  vi.mocked(readlink).mockRejectedValueOnce(Object.assign(new Error('descriptor path missing'), { code: 'ENOENT' }));
  await expect(runLint({ project: { cwd, scopes: [], walkFiles: async () => [file] }, packs: [pack({ call: 'a' })] }))
    .rejects.toThrow('Cannot verify open source files through /proc/self/fd');
});

it('writes the same output for the same files', async () => {
  await write({ 'b.ts': 'a();', 'a.ts': "const s = 'x';\n  a();" });
  const findings = await lint([pack({ call: 'a' })]);
  expect(formatJson(findings)).toMatchSnapshot();
  expect(formatText(findings)).toBe('a.ts\n  2:3  demo/rule  Use the package.\nb.ts\n  1:1  demo/rule  Use the package.\n2 findings\n');
});

it('keeps a fingerprint when a line is inserted above', async () => {
  await write({ 'a.ts': 'a();' });
  const [before] = await lint([pack({ call: 'a' })]);
  await write({ 'a.ts': '\na();' });
  const [after] = await lint([pack({ call: 'a' })]);
  expect([before.line, after.line]).toEqual([1, 2]);
  expect(after.fingerprint).toBe(before.fingerprint);
});

it('runs check with a pack facet', async () => {
  await write({ 'a.ts': 'class="p-4"' });
  const [finding] = await lint([{ id: 'demo', engine: '^0.1', facets: { classes: file => [{ value: 'p-4', index: file.source.indexOf('p-4') }] },
    rules: [{ id: 'demo/check', message: 'm', check: (file, ctx) => file.facet('classes').forEach(({ value, index }) => ctx.report({ match: value, index, suggestion: 'p-2' })) }] }]);
  expect(finding).toMatchObject({ match: 'p-4', column: 8, suggestion: 'p-2' });
});

it('rejects custom facets that collide across packs or with built-ins', async () => {
  const custom = { ...pack({ call: 'a' }), facets: { custom: () => [] } };
  await expect(lint([custom, { ...custom, id: 'other' }])).rejects.toThrow('facet names must be unique');
  await expect(lint([{ ...custom, facets: { calls: () => [] } }])).rejects.toThrow('built-in facets');
});

it('rejects duplicate rule IDs and names both packs', async () => {
  await expect(lint([pack({ call: 'a' }), { ...pack({ call: 'b' }), id: 'other' }]))
    .rejects.toThrow('Rule IDs must be unique. Rule demo/rule appears in packs demo and other');
});

it('keeps SQL offsets through a blanked comment', async () => {
  await write({ 'a.sql': 'SELECT 1\n  FOR /* lock rows */ UPDATE;' });
  expect(await lint([pack({ sqlText: 'for\\s+update' })])).toMatchObject([{ line: 2, column: 3 }]);
});

it('keeps separate source positions after a template substitution', async () => {
  await write({ 'a.ts': 'const label = `Hi ${user}: legacy legacy`;' });
  expect((await lint([pack({ stringLiteral: 'legacy' })])).map(finding => finding.column)).toEqual([28, 35]);
});

it.each([['>=0.3', '^0.3.1', 1], ['^0.3', '^0.4.0', 0], ['>=1', '~0.9.0', 0], ['>=1', 'workspace:*', 1],
  ['>=0.3', 'workspace:^0.2.0', 0], ['^1', '^2 || ^1', 1], ['>=1', '<1.0.0', 0], ['>=1.2', '1.2 - 2', 1],
  ['1||2 - 3', '1.5.0', 1], ['1||2 - 3', '3.0.0', 1], ['1||2 - 3', '4.0.0', 0],
  ['>=2', '* <2', 0], ['>=1', '^1 ||', 0], ['>=1', '>=1 || latest', 1],
  ['>=2', '* || ^2', 1], ['>=0.1.0-alpha <0.1.0', '* >=0.1.0-alpha', 1]])(
  'applies %s to a declared %s', async (range, declared, count) => {
    await write({ 'package.json': JSON.stringify({ dependencies: { authfn: declared } }), 'a.ts': 'a();' });
    expect(await lint([pack({ call: 'a' }, { appliesWhen: { package: 'authfn', range } })])).toHaveLength(count);
  });

it('refuses a pack for another engine, and an invalid rule', async () => {
  await expect(lint([{ ...pack({ call: 'a' }), engine: '^0.2' }])).rejects.toThrow('Pack demo needs lint engine ^0.2');
  await expect(lint([pack({ stringLiteral: '(' })])).rejects.toThrow('Rule demo/rule is invalid');
  await expect(lint([pack({ call: 'a' }, { check: true })])).rejects.toThrow('Pack demo rule demo/rule needs a callable check');
  for (const range of ['>=1 broken', '<5 1 - 2', '0.1 - 0.2 <2']) {
    await expect(lint([pack({ call: 'a' }, { appliesWhen: { package: 'authfn', range } })])).rejects.toThrow('Rule demo/rule is invalid');
  }
});

it('has one dependency', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  expect(Object.keys(manifest.dependencies)).toEqual(['@superfunctions/project']);
});

it('lints 10,000 files in a small multiple of reading and parsing them', async () => {
  const source = "import { createHmac } from 'node:crypto';\nexport const sign = (key, body) => createHmac('sha256', key).update(body).digest('hex');\n".repeat(5);
  await write(Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`src/${index % 100}/${index}.ts`, source])));
  const loaded = await loadSource();
  if (loaded.status !== 'loaded') throw new Error('typescript is a dev dependency');
  const { findCalls, findImports, parseSourceFile } = loaded.source;
  const project = await loadProject({ cwd });
  const time = async (work: () => Promise<unknown>) => {
    const start = performance.now();
    await work();
    return performance.now() - start;
  };
  // The least the engine has to do for these files, on this machine, right now.
  const reference = () => time(async () => {
    for (const file of await project.walkFiles({ patterns: ['**/*.ts'] })) {
      const parsed = parseSourceFile('script.ts', await readFile(file, 'utf8'));
      findCalls(parsed);
      findImports(parsed);
    }
  });
  const before = await reference();
  const elapsed = await time(async () => expect(await runLint({ project, packs: [pack({ call: 'createHmac' })] })).toHaveLength(50_000));
  const after = await reference();
  const ratio = elapsed / Math.min(before, after);
  console.log(`10,000 files in ${Math.round(elapsed)} ms, ${ratio.toFixed(2)} times the reference of ${Math.round(before)} and ${Math.round(after)} ms`);
  expect(ratio).toBeLessThan(5);
}, 120_000);

it('skips test folders of the root and workspace members, but not a route named tests', async () => {
  await write({ 'package.json': '{"workspaces":["packages/*"]}', 'packages/one/package.json': '{"name":"one"}',
    'test/setup.ts': 'a();', 'packages/one/tests/helper.ts': 'a();', 'app/tests/page.ts': 'a();' });
  expect((await lint([pack({ call: 'a' })])).map(({ file }) => file)).toEqual(['app/tests/page.ts']);
  expect(await lint([pack({ call: 'a' })], true)).toHaveLength(3);
});

it('does not count methods or async arrows as calls without TypeScript', () => {
  const calls = readSource('a.tsx', 'export default { fetch(request): Response { return handle(request); } }; class A extends mixin(B) { async fetch() {} get fetch(): X {} } const run = async (value) => value; const typed = async (value: X): Promise<X> => value;').facet('calls');
  expect(calls.map(({ value }) => value)).toEqual(['handle', 'mixin']);
});
