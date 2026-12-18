// Dependency-free contract for FILE-117 (SVG render sources and backfill). Runs with Node's built-in test runner:
//   node --experimental-strip-types --test filefn/server/tests/svg-render-contract.test.mjs
// The behaviour itself is proved by src/__tests__/svg-render.test.ts; this checks the committed tree's surface.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

function read(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

/** The body of `export interface <name> { ... }` (no nested braces). */
function interfaceBody(source, name) {
  const match = new RegExp(`export interface ${name} \\{([^}]*)\\}`).exec(source);
  assert.ok(match, `${name} is exported`);
  return match[1];
}

test('the processing service exposes backfillMissingRenders with the D5 options and result shape', () => {
  const service = read('../src/processing/service.ts');
  assert.match(
    service,
    /async backfillMissingRenders\(\s*options: BackfillMissingRendersOptions = \{\},\s*ctx: FileProviderContext = \{\},\s*\): Promise<BackfillMissingRendersResult>/,
  );

  const options = interfaceBody(service, 'BackfillMissingRendersOptions');
  assert.match(options, /mimeTypes\?: string\[\];/);
  assert.match(options, /limit\?: number;/);
  assert.match(options, /after\?: string;/);

  const result = interfaceBody(service, 'BackfillMissingRendersResult');
  const fields = [...result.matchAll(/^\s*(\w+): ([^;]+);/gm)].map(([, field, type]) => [field, type]);
  assert.deepEqual(fields, [['triggered', 'number'], ['skipped', 'number'], ['failed', 'number'], ['next', 'string | null']]);

  assert.match(service, /const BACKFILL_DEFAULT_LIMIT = 100;/);
  assert.match(service, /const BACKFILL_MAX_LIMIT = 1000;/);
  // Default MIME types: SVG, matched by essence.
  assert.match(service, /options\.mimeTypes \?\? \[SVG_MIME_TYPE\]/);
  assert.match(service, /const SVG_MIME_TYPE = 'image\/svg\+xml';/);
});

test('the package entry exports the backfill types and binds the operation on fileFn.services.processing', () => {
  const index = read('../src/index.ts');
  assert.match(index, /\| 'backfillMissingRenders'/);
  assert.match(index, /backfillMissingRenders: processingService\.backfillMissingRenders\.bind\(processingService\)/);
  assert.match(index, /BackfillMissingRendersOptions,\s*BackfillMissingRendersResult,/);
});

test('SVG render descriptors use raster artifacts and never change the download intent', () => {
  const files = read('../src/files/service.ts');
  assert.match(files, /thumbnail: \['thumbnail-small', 'thumbnail-medium'\]/);
  assert.match(files, /preview: \['thumbnail-large', 'render-full'\]/);
  assert.match(files, /full: \['render-full', 'thumbnail-large'\]/);
  assert.match(files, /if \(options\.intent === 'download'\) \{\s*return originalDescriptor\(\);\s*\}/);
});

test('docs, changelog and llms-full.txt describe the change', () => {
  const processing = read('../../docs/content/docs/features/processing.md');
  const artifacts = read('../../docs/content/docs/core-concepts/artifacts.md');
  const changelog = read('../../docs/content/docs/reference/changelog.md');
  const llms = read('../../docs/static/llms-full.txt');

  assert.match(processing, /^## Backfilling existing versions$/m);
  assert.match(processing, /backfillMissingRenders/);
  assert.match(artifacts, /An SVG version renders only from its raster artifacts/);
  const unreleased = changelog.split(/^## /m).find((section) => section.startsWith('Unreleased'));
  assert.ok(unreleased, 'changelog has an Unreleased section');
  assert.match(unreleased, /backfillMissingRenders/);

  // llms-full.txt is regenerated from the docs: each new passage appears in it verbatim.
  const passages = [
    processing.split('## Backfilling existing versions')[1].split('\n## ')[0].trim().split('\n\n').at(-1),
    artifacts.split('\n').find((line) => line.startsWith('An SVG version renders only from its raster artifacts')),
    unreleased.split('\n').find((line) => line.includes('backfillMissingRenders')),
  ];
  for (const passage of passages) {
    assert.ok(passage, 'passage found in the docs source');
    assert.ok(llms.includes(passage), `llms-full.txt is stale; run npm run generate:llms in filefn/docs (missing: ${passage.slice(0, 60)}...)`);
  }
});
