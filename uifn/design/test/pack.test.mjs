import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { catalog, example } from './fixtures.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

test('an offline consumer can import the API and schema from the packed package', (t) => {
  const consumer = mkdtempSync(join(tmpdir(), 'uifn-design-pack-'));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  const options = { encoding: 'utf8', timeout: 45_000 };
  const pack = (workspace) => {
    const [{ filename }] = JSON.parse(execFileSync('npm', [
      'pack', '--json', '--workspace', workspace, '--pack-destination', consumer, '--ignore-scripts', '--offline',
    ], { ...options, cwd: repo }));
    return join(consumer, filename);
  };
  const tokensPackage = pack('@uifn/tokens');
  const designPackage = pack('@uifn/design');
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'uifn-design-test-consumer', private: true }));
  execFileSync('npm', [
    'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', join(consumer, '.npm'),
    tokensPackage, designPackage,
  ], { ...options, cwd: consumer });
  writeFileSync(join(consumer, 'design.json'), JSON.stringify(example));
  writeFileSync(join(consumer, 'catalog.json'), JSON.stringify(catalog));
  const script = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { validateDesign, migrateDesign } from '@uifn/design';
    const require = createRequire(import.meta.url);
    const cjs = require('@uifn/design');
    const schema = require('@uifn/design/schema/v1.json');
    const read = (name) => JSON.parse(readFileSync(name, 'utf8'));
    const document = read('design.json');
    const catalog = read('catalog.json');
    assert.equal(schema.properties.formatVersion.const, 1);
    for (const api of [{ validateDesign, migrateDesign }, cjs]) {
      assert.equal(api.validateDesign(document, catalog).ok, true);
      assert.strictEqual(api.migrateDesign(document, catalog).design, document);
      assert.equal(api.validateDesign({ ...document, nodes: [{ kind: 'text', text: 0 }] }, catalog).ok, false);
    }
  `;
  writeFileSync(join(consumer, 'check.mjs'), script);
  execFileSync(process.execPath, ['--disallow-code-generation-from-strings', 'check.mjs'], { ...options, cwd: consumer, stdio: 'inherit' });
});
