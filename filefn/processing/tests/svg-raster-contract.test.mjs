import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CONTAINER_PROCESSORS, resolveContainerProcessors } from '../container/src/config.ts';

// This contract also runs with node --test in a checkout without dependencies.
const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');

test('the processing entry point exports the SVG-only processor', () => {
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const processor = readFileSync(new URL('../src/processors/svg-raster.ts', import.meta.url), 'utf8');
  assert.match(index, /export\s*\{\s*createSvgRasterProcessor\s*\}\s*from '\.\/processors\/svg-raster\.js'/);
  assert.match(processor, /const SUPPORTED_MIME_TYPES = \['image\/svg\+xml'\];/);
  assert.match(processor, /supportedMimeTypes: \[\.\.\.SUPPORTED_MIME_TYPES\]/);
});

test('the processing container enables SVG rasterization when only thumbnails are selected', () => {
  assert.ok(CONTAINER_PROCESSORS.includes('svg-raster'));
  assert.deepEqual(resolveContainerProcessors('thumbnail'), ['thumbnail', 'svg-raster']);
});
