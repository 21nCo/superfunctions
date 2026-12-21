#!/usr/bin/env node

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { createGeneratedOutputs, sha256, verifyGeneratedDirectory, writeGeneratedOutputs } from '../uifn/catalog/src/compiler.mjs';
import { createCanvasMetadata, readCanonicalPrimitives } from './uifn-delivery-generator.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
if (args.includes('--write') && args.includes('--check')) {
  console.error('Choose exactly one of --write or --check.');
  process.exit(2);
}
const mode = args.includes('--write') ? 'write' : args.includes('--check') ? 'check' : null;
const canvas = args.includes('--canvas-metadata');
const outputIndex = args.indexOf('--output-dir');
const outputDirectory = outputIndex >= 0
  ? path.resolve(args[outputIndex + 1] ?? '')
  : path.join(root, 'uifn/catalog', canvas ? 'dist' : 'generated');

if (!mode || (outputIndex >= 0 && !args[outputIndex + 1])) {
  console.error('Usage: node scripts/generate-uifn-catalog.mjs (--write|--check) [--canvas-metadata] [--output-dir <directory>]');
  process.exit(2);
}

async function generateCanvas() {
  const payload = JSON.parse(await readFile(path.join(root, 'uifn/registry/generated/catalog.json'), 'utf8'));
  const { primitives } = readCanonicalPrimitives(root);
  const contents = createCanvasMetadata(primitives, payload);
  const digest = sha256(contents);
  if (Object.hasOwn(payload, 'canvasMetadataSha256') && digest !== payload.canvasMetadataSha256) {
    throw new Error('Generated canvas metadata differs from the registry catalog digest.');
  }

  const file = path.join(outputDirectory, 'canvas-metadata.json');
  if (mode === 'write') {
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(file, contents, 'utf8');
  } else if (await readFile(file, 'utf8') !== contents) {
    throw new Error('Canvas metadata build output differs from fresh generation.');
  }
  console.log(JSON.stringify({ ok: true, file, primitiveCount: primitives.length, sha256: digest }));
}

try {
  if (canvas) {
    await generateCanvas();
  } else {
    const { catalog, outputs, manifest } = createGeneratedOutputs();
    if (mode === 'write') await writeGeneratedOutputs(outputDirectory, outputs);
    else await verifyGeneratedDirectory(outputDirectory, outputs);
    console.log(JSON.stringify({
      ok: true,
      command: `generate:uifn-catalog:${mode}`,
      schemaVersion: catalog.schemaVersion,
      catalogVersion: catalog.catalogVersion,
      generatorVersion: catalog.generatorVersion,
      primitiveCount: catalog.primitiveCount,
      sourceSha256: catalog.sourceSha256,
      catalogSha256: catalog.catalogSha256,
      generatedOutputCount: Object.keys(outputs).length,
      manifestOutputCount: manifest.outputCount,
      deterministic: manifest.deterministic,
      implementationEvidence: manifest.implementationEvidence,
    }, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, command: `generate:uifn-catalog:${mode}`, code: error.code ?? 'UIFN_CATALOG_GENERATION_FAILED', message: error.message, details: error.details ?? {} }, null, 2));
  process.exit(1);
}
