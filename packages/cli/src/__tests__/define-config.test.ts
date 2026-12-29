import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { generateSchemas } from '../commands/generate-schema.js';
import { showStatus } from '../commands/status.js';
import { generateStoreProvisioning } from '../commands/stores.js';
import { defineConfig } from '../index.js';
import { loadSchemaConfig } from '../utils/config.js';

it('typechecks the schema and lint-only config overloads', () => {
  const fixture = fileURLToPath(new URL('../../test/types/define-config.ts', import.meta.url));
  const program = ts.createProgram([fixture], {
    module: ts.ModuleKind.NodeNext,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    types: [],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: () => process.cwd(),
    getCanonicalFileName: file => file,
    getNewLine: () => '\n',
  })).toBe('');
}, 20_000);

it('passes the lint-only config through unchanged', () => {
  const config = { lint: { adopt: ['webhooks'] } };
  expect(defineConfig(config)).toBe(config);
});

it.each([
  ['plain JSON', 'json', '{"lint":{"adopt":["webhooks"]}}'],
  ['JSON with editor metadata', 'json', '{"$schema":"./superfunctions.schema.json","lint":{"adopt":["webhooks"]}}'],
  ['MJS with an unset option', 'mjs', 'export default { lint: { adopt: ["webhooks"] }, stores: undefined };'],
])('reports the adapter requirement for lint-only %s configs in schema and store commands', async (_name, extension, source) => {
  const directory = await mkdtemp(join(tmpdir(), 'sfs-lint-config-'));
  const config = join(directory, `superfunctions.config.${extension}`);
  const output = join(directory, 'output');
  try {
    await writeFile(config, source);
    const error = 'adapter.type is required in config';
    await expect(generateSchemas({ config, adapter: 'kysely', output, force: false })).rejects.toThrow(error);
    await expect(showStatus(config)).rejects.toThrow(error);
    await expect(generateStoreProvisioning({ config, output, force: false, dryRun: true })).rejects.toThrow(error);

    const storesPath = join(directory, 'stores.config.json');
    for (const storesConfig of [{ stores: {} }, { stores: {}, lint: { adopt: ['webhooks'] } }]) {
      await writeFile(storesPath, JSON.stringify(storesConfig));
      await expect(loadSchemaConfig(storesPath)).resolves.toEqual(storesConfig);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
