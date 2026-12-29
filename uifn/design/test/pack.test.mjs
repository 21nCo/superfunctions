import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { catalog, example } from './fixtures.mjs';

const designRoot = fileURLToPath(new URL('../', import.meta.url));
const tokenEntry = createRequire(import.meta.url).resolve('@uifn/tokens');
const tokensRoot = dirname(dirname(tokenEntry));

test('an offline consumer can import the API and schema from the packed package', { timeout: 120_000 }, (t) => {
  const consumer = mkdtempSync(join(tmpdir(), 'uifn-design-pack-'));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  const options = { encoding: 'utf8', timeout: 45_000 };
  const pack = (packageRoot) => {
    const [{ filename }] = JSON.parse(execFileSync('npm', [
      'pack', packageRoot, '--json', '--pack-destination', consumer, '--ignore-scripts', '--offline',
    ], { ...options, cwd: consumer }));
    return join(consumer, filename);
  };
  const tokensPackage = pack(tokensRoot);
  const designPackage = pack(designRoot);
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
    const json = { type: 'json' };
    const { default: schema } = await import('@uifn/design/schema/v1.json', { with: json, assert: json });
    const require = createRequire(import.meta.url);
    const cjs = require('@uifn/design');
    assert.deepEqual(require('@uifn/design/schema/v1.json'), schema);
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

  return t.test('TypeScript node16 resolves the ESM and CJS declarations separately', () => {
    writeFileSync(join(consumer, 'check.mts'), `import { validateDesign } from '@uifn/design';\nvoid validateDesign;\n`);
    writeFileSync(join(consumer, 'check.cts'), `import design = require('@uifn/design');\nvoid design.validateDesign;\n`);
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    const trace = execFileSync(process.execPath, [
      tsc, '--module', 'node16', '--noEmit', '--strict', '--traceResolution', 'check.mts', 'check.cts',
    ], { ...options, cwd: consumer });
    const resolved = [...trace.matchAll(/Module name '@uifn\/design' was successfully resolved to '([^']+)'/g)]
      .map(([, file]) => file);
    assert.deepEqual(resolved.map((file) => file.replaceAll('\\', '/').split('/node_modules/').at(-1)), [
      '@uifn/design/dist/index.d.mts',
      '@uifn/design/dist/index.d.ts',
    ]);
  });
});
