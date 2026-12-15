import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { CONTENT_TYPE_MISMATCH_ERROR, createSvgRasterProcessor, createThumbnailProcessor } from '../index.js';
import type { ProcessorInput, ProcessorOutputArtifact, ProcessorResult } from '../types.js';

const SVG_MIME = 'image/svg+xml';
const XMLNS = 'xmlns="http://www.w3.org/2000/svg"';
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const TRANSPARENT = [0, 0, 0, 0];
const RECT = '<rect id="shape" width="50%" height="50%" fill="red"/>';
const ARTIFACT_KINDS = ['thumbnail-small', 'thumbnail-medium', 'thumbnail-large', 'render-full'];
const failedResult = (error: string) => ({ success: false, artifacts: [], error });
const RENDER_FAILED_RESULT = failedResult('FILEFN_PROCESSING_SVG_RENDER_FAILED');

function solidPng(width: number, height: number, background: string) {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}
const processor = createSvgRasterProcessor();

function svg(body = RECT, geometry = 'width="512" height="256"'): string {
  return `<svg ${XMLNS} ${geometry}>${body}</svg>`;
}

function processSvg(
  source: string | Buffer,
  target = processor,
  identity: Pick<ProcessorInput, 'versionId' | 'storageKey'> = {
    versionId: 'test-version',
    storageKey: 'uploads/test.svg',
  },
  mimeType = SVG_MIME,
) {
  const bytes = Buffer.from(source);
  return target.process({
    fileId: 'test-file',
    ...identity,
    mimeType,
    size: bytes.length,
    fileName: 'test.svg',
  }, async () => bytes);
}

async function decode(artifact: ProcessorOutputArtifact) {
  const image = sharp(artifact.data);
  expect(artifact.mimeType).toBe('image/png');
  expect((await image.metadata()).format).toBe('png');
  return image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

function pixel({ data, info }: Awaited<ReturnType<typeof decode>>, x: number, y: number) {
  const offset = (y * info.width + x) * info.channels;
  return [...data.subarray(offset, offset + info.channels)];
}

function expectStaticRectPixels(
  image: Awaited<ReturnType<typeof decode>>,
  x = image.info.width - 5,
  y = image.info.height - 5,
  label?: string,
) {
  expect(pixel(image, 5, 5), label).toEqual(RED);
  expect(pixel(image, x, y), label).toEqual(TRANSPARENT);
}

async function fullImage(source: string) {
  const result = await processSvg(source);
  expect(result).toMatchObject({ success: true });
  const full = result.artifacts.find((artifact) => artifact.kind === 'render-full');
  expect(full).toBeDefined();
  return decode(full!);
}

function expectArtifactKinds(result: ProcessorResult) {
  expect(result.success).toBe(true);
  expect(result.artifacts.map(({ kind }) => kind)).toEqual(ARTIFACT_KINDS);
}

it('svg-raster-produces-four-png-artifacts', async () => {
  expect(processor.supportedMimeTypes).toEqual([SVG_MIME]);
  const result = await processSvg(svg());
  expectArtifactKinds(result);
  const dimensions = new Map([
    ['thumbnail-small', [150, 75]],
    ['thumbnail-medium', [300, 150]],
    ['thumbnail-large', [600, 300]],
    ['render-full', [2048, 1024]],
  ]);
  expect(new Set(result.artifacts.map(({ storageKey }) => storageKey)).size).toBe(4);
  for (const artifact of result.artifacts) {
    const image = await decode(artifact);
    const { width, height } = image.info;
    expect([width, height]).toEqual(dimensions.get(artifact.kind));
    expect(artifact.metadata).toEqual({ width, height, format: 'png', sourceFormat: 'svg' });
    expectStaticRectPixels(image);
  }
});

it('keeps SVG artifact keys distinct per version and bounded for any source key', async () => {
  const source = svg(RECT, 'width="24" height="24"');
  const artifactKeys = new Set<string>();
  const storageKeys = ['uploads/logo.svg', `${'é'.repeat(120)}/${'x'.repeat(900)}.svg`];
  for (const storageKey of storageKeys) {
    for (const versionId of ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']) {
      const result = await processSvg(source, processor, { versionId, storageKey });
      expectArtifactKinds(result);
      for (const artifact of result.artifacts) {
        expect(new TextEncoder().encode(artifact.storageKey).length).toBeLessThan(100);
        expect(artifactKeys.has(artifact.storageKey)).toBe(false);
        artifactKeys.add(artifact.storageKey);
      }
    }
  }
  expect(artifactKeys.size).toBe(16);
});

it.each(['IMAGE/SVG+XML', 'image/svg+xml; charset=utf-8'])('accepts the declared type %s', async (mimeType) => {
  const result = await processSvg(svg(), processor, undefined, mimeType);
  expect(result.success).toBe(true);
});

it.each([
  ['viewBox only', svg(RECT, 'viewBox="0 0 40 20"'), [160, 80]],
  ['XML declaration, comment and doctype', `<?xml version="1.0"?><!-- mark --><!DOCTYPE svg>${svg()}`, [2048, 1024]],
  ['a stylesheet processing instruction before the root', `<?xml version="1.0"?><?xml-stylesheet href="a.css"?>${svg()}`, [2048, 1024]],
  ['a doctype subset whose entity value holds a bracket', `<!DOCTYPE svg [<!ENTITY note "a ] b">]>${svg()}`, [2048, 1024]],
  ['script and onload', svg(
    `<script>document.getElementById('shape').setAttribute('fill', 'blue')</script>${RECT}`,
    `width="24" height="24" onload="document.getElementById('shape').remove()"`,
  ), [96, 96]],
])('renders static SVG with %s', async (_name, source, dimensions) => {
  const image = await fullImage(source);
  expect([image.info.width, image.info.height]).toEqual(dimensions);
  expectStaticRectPixels(image);
});

it('applies inline CSS and a local gradient', async () => {
  const image = await fullImage(svg(`
    <style>.accent { fill: url(#gradient); }</style>
    <linearGradient id="gradient">
      <stop stop-color="red"/><stop offset="1" stop-color="blue"/>
    </linearGradient>
    <rect class="accent" width="100%" height="100%"/>
  `, 'width="30" height="30"'));
  const [redAtLeft, , blueAtLeft, alphaAtLeft] = pixel(image, 5, 5);
  const [redAtRight, , blueAtRight, alphaAtRight] = pixel(image, image.info.width - 5, 5);
  expect(redAtLeft).toBeGreaterThan(blueAtLeft);
  expect(blueAtRight).toBeGreaterThan(redAtRight);
  expect([alphaAtLeft, alphaAtRight]).toEqual([255, 255]);
});

it('svg-raster-never-fetches-external-references', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'filefn-svg-test-'));
  const server = createServer((_request, response) => response.end());
  let connections = 0;
  server.on('connection', () => { connections++; });
  try {
    const file = join(directory, 'test-image.png');
    const png = await solidPng(10, 10, 'blue');
    await writeFile(file, png);

    const geometry = 'width="24" height="24"';
    const target = join(directory, 'other.svg');
    await writeFile(target, svg('<rect id="a" width="12" height="12" fill="blue"/>', geometry));
    const externalUses = ['other.svg#a', `${pathToFileURL(target).href}#a`]
      .map((href) => `<use x="50%" y="50%" href="${href}"/>`);
    const outsideImage = (href: string) => `<image x="50%" y="50%" width="50%" height="50%" href="${href}"/>`;
    const localReferences = [
      ...externalUses,
      outsideImage('test-image.png'),
      outsideImage(pathToFileURL(file).href),
    ];

    // Opening a named file gives librsvg a base path and makes each local reference visible.
    // Pixel comparisons detect rendered external content but do not trace filesystem reads.
    const controlFile = join(directory, 'source.svg');
    for (const external of localReferences) {
      await writeFile(controlFile, svg(RECT + external, geometry));
      const control = await sharp(controlFile, { density: 288 })
        .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      expect(pixel(control, 70, 70), external).toEqual(BLUE);
    }

    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    for (const external of [
      outsideImage(`http://127.0.0.1:${port}/image.png`),
      outsideImage(`https://127.0.0.1:${port}/image.png`),
      outsideImage('file:///etc/hosts'),
      ...localReferences,
    ]) {
      const image = await fullImage(svg(RECT + external, geometry));
      expectStaticRectPixels(image, 70, 70, external);
    }
    expect(connections).toBe(0);
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  { width: 4097, height: 40, fullHeight: 20 },
  { width: 5000, height: 5000, fullHeight: 2048 },
  { width: 8000, height: 2000, fullHeight: 512 },
  { width: 100000, height: 100000, fullHeight: 2048 },
])('svg-raster-bounds-hostile-inputs with $width × $height', async ({ width, height, fullHeight }) => {
  const result = await processSvg(svg(RECT, `width="${width}" height="${height}"`));
  expectArtifactKinds(result);
  for (const artifact of result.artifacts) {
    const image = await decode(artifact);
    expect(Math.max(image.info.width, image.info.height)).toBeLessThanOrEqual(2048);
    if (artifact.kind === 'render-full') {
      expect([image.info.width, image.info.height]).toEqual([2048, fullHeight]);
      expectStaticRectPixels(image);
    }
  }
}, 5000);

it.each([
  ['with nested entities', `<!DOCTYPE svg [
    <!ENTITY leaf "sample">
    <!ENTITY branch "&leaf;&leaf;">
    <!ENTITY tree "&branch;&branch;">
  ]>${svg('<text>&tree;</text>')}`],
  ['beyond the minimum density', svg(RECT, 'width="1000000" height="10"')],
])('svg-raster-bounds-hostile-inputs %s', async (_name, source) => {
  expect(await processSvg(source)).toEqual(RENDER_FAILED_RESULT);
}, 5000);

it('svg-raster-refuses-non-svg-bytes', async () => {
  const png = await solidPng(1, 1, 'red');
  for (const source of [png, `<!DOCTYPE html><html>${svg()}</html>`, '<svg xmlns="urn:other"/>']) {
    expect(await processSvg(source)).toEqual(failedResult(CONTENT_TYPE_MISMATCH_ERROR));
  }
});

it('the raster thumbnail processor still refuses SVG', async () => {
  expect(await processSvg(svg(), createThumbnailProcessor())).toEqual(failedResult('FILEFN_PROCESSING_UNSUPPORTED_MIME_TYPE'));
});
