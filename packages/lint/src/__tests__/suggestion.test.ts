import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProject } from '@superfunctions/project';
import { expect, it } from 'vitest';
import { formatJson, formatText, runLint, type CheckContext, type Pack } from '../index.js';

type Suggestion = Parameters<CheckContext['report']>[0]['suggestion'];

it.each<[string, Suggestion]>([
  ['words', 'Use p-2.'],
  ['an exact replacement', { replacement: 'p-2', exact: true }],
  ['a near replacement', { replacement: 'p-2', exact: false }],
  ['nothing', undefined],
])('passes a suggestion of %s through', async (_, suggestion) => {
  const cwd = await mkdtemp(join(tmpdir(), 'sfs-lint-suggestion-'));
  try {
    await writeFile(join(cwd, 'a.ts'), "const a = 'p-4';");
    const pack: Pack = { id: 'demo', engine: '^0.1', rules: [{ id: 'demo/check', message: 'm',
      check: (file, ctx) => file.facet('strings').forEach(({ value, index }) => ctx.report({ match: value, index, suggestion })) }] };
    const findings = await runLint({ project: await loadProject({ cwd }), packs: [pack] });
    expect(findings).toHaveLength(1);
    expect(findings[0].suggestion).toEqual(suggestion);
    expect('suggestion' in findings[0]).toBe(suggestion !== undefined);
    expect(JSON.parse(formatJson(findings)).findings[0].suggestion).toEqual(suggestion);
    expect(formatText(findings)).toContain('demo/check');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
