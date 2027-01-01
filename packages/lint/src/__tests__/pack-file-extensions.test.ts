import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProject } from '@superfunctions/project';
import { expect, it } from 'vitest';
import { runLint, type Pack } from '../index.js';
import { readFile } from '../facets.js';

it('keeps CSS calls out of script facets in the lexer-only reader', () => {
  const directive = '/* sfs-lint-disable-next-line test/call -- UIF-59 */';
  const file = readFile('source.css', `${directive}\n.box { width: calc(100% - 1rem); }`);
  expect(file.comments).toEqual([[0, directive.length]]);
  expect(file.facet('calls')).toEqual([]);
  expect(file.facet('imports')).toEqual([]);
});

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

const examples = [
  { extension: 'html', directive: '<!-- sfs-lint-disable-next-line test/url -- UIF-59 -->',
    body: '<a href="//example.test/one"></a>\n<a href="//example.test/two"></a>\n<SCRIPT type=module>import "./real.js";</SCRIPT>',
    imports: ['./real.js'] },
  { extension: 'css', directive: '/* sfs-lint-disable-next-line test/url -- UIF-59 */',
    body: '.one { background: url(//example.test/one); }\n.two { background: url("//example.test/two"); }',
    imports: [] },
  { extension: 'html', prefix: '<STYLE>', directive: '/* sfs-lint-disable-next-line test/url -- UIF-59 */',
    body: '.one { background: url(//example.test/one); }\n.two { background: url("//example.test/two"); }</STYLE>',
    imports: [] },
];

it.each(examples)('uses comments and preserves URLs in opted-in $extension files ($directive)', async ({
  extension, prefix = '', directive, body, imports,
}) => {
  const cwd = await mkdtemp(join(tmpdir(), 'lint-extensions-'));
  try {
    await writeFile(join(cwd, 'package.json'), '{"name":"test-lint-extensions"}');
    await writeFile(join(cwd, `source.${extension}`), `${prefix}${directive}\n${body}`);
    const project = await loadProject({ cwd });
    const pack: Pack = {
      id: 'test', engine: '^0.1', fileExtensions: [extension],
      rules: [{
        id: 'test/url', message: 'Found a URL.',
        check(file, ctx) {
          expect(file.text).toBe(`${prefix}${' '.repeat(directive.length)}\n${body}`);
          expect(file.facet('imports').map(entry => entry.value)).toEqual(imports);
          expect(file.facet('strings').map(entry => entry.value)).toEqual(imports);
          for (const match of file.text.matchAll(/\/\/example\.test\/\w+/g)) {
            ctx.report({ index: match.index, match: match[0], defaultSeverity: 'warn' });
          }
        },
      }],
    };
    const findings = await runLint({ project, packs: [pack] });
    expect(findings.map(({ line, severity }) => [line, severity])).toEqual([[2, 'off'], [3, 'warn']]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
