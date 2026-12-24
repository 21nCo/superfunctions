#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DELIVERY_GENERATOR_VERSION,
  createCanvasMetadata,
  createStyledDelivery,
  materializeOutputs,
} from './uifn-delivery-generator.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv.includes('--write') ? 'write' : 'check';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const stable = (value) => `${JSON.stringify(value, null, 2)}\n`;
const number = '(?:0|[1-9][0-9]*)';
const prerelease = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const exactVersion = new RegExp(`^${number}\\.${number}\\.${number}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

// Preserve provenance only when generation reproduces an exact previously signed
// payload. This lets changes to the trusted generator land before KMS signs again.
const signedCatalogs = [
  ['2d2c471207f78bf44fc7475561522c76d56bd3e66975a65b84f510d18701ab10', 'd932bfc784cfbfeb401661943b3bcb65da012e1b4862d257075461429d769a14'],
  ['53bf50cdacb8fe548024987505c3ca7f1a25dfa00ca4e4c1caed9488fd0c2adb', '103b1433ed0a92acf9775b091404f15a04f43a990b2b34a52f3878302d6fc91e'],
  ['c8cd96978444ec8e2a62b62f0e6e087cb71746823f99e8db4cd5c6f4131064d7', 'ec385d2cc40f0f5b4b92ff80a462389e1e569ca9a55b3165ecc25c262afaa29c'],
  ['2f265c94b3ae4cc3fc1f3898835977345b933269d901e880e8149d97a739b5a3', 'ec385d2cc40f0f5b4b92ff80a462389e1e569ca9a55b3165ecc25c262afaa29c'],
];

function frameworkFiles(delivery, primitive, framework) {
  if (framework === 'react' || framework === 'solid') {
    const packagePath = `uifn/components-${framework}/src/generated/${primitive.id}.ts`;
    const destination = `components/uifn/${framework}/${primitive.id}.ts`;
    return [{
      destination,
      templatePath: `uifn/registry/generated/templates/${framework}/${primitive.id}.ts`,
      packageSourcePath: packagePath,
      contents: delivery.outputs[packagePath],
    }];
  }

  const prefix = `uifn/components-svelte/src/generated/${primitive.id}/`;
  return Object.entries(delivery.outputs)
    .filter(([relative]) => relative.startsWith(prefix))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([packageSourcePath, contents]) => {
      const basename = packageSourcePath.slice(prefix.length);
      return {
        destination: `components/uifn/svelte/${primitive.id}/${basename}`,
        templatePath: `uifn/registry/generated/templates/svelte/${primitive.id}/${basename}`,
        packageSourcePath,
        contents,
      };
    });
}

function isExactNpmVersion(version) {
  // npm treats a pin beyond node-semver's length or numeric limits as a tag.
  return typeof version === 'string'
    && version.length <= 256
    && exactVersion.test(version)
    && version.split(/[.+-]/, 3).every((part) => Number.isSafeInteger(Number(part)));
}

function runtimeDependency(packageDir) {
  const relative = `uifn/${packageDir}/package.json`;
  const { name, version } = JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
  if (name !== `@uifn/${packageDir}` || !isExactNpmVersion(version)) {
    throw new Error(`Expected @uifn/${packageDir} and an exact SemVer version in ${relative}`);
  }
  return { name, version, relationship: 'runtime' };
}

function dependencies(framework, sharedDependencies) {
  const values = [...sharedDependencies, runtimeDependency(framework)];
  if (framework === 'react') values.push(
    { name: 'react', version: '>=18.2.0 <20', relationship: 'peer' },
    { name: 'react-dom', version: '>=18.2.0 <20', relationship: 'peer' },
  );
  if (framework === 'svelte') values.push({ name: 'svelte', version: '>=5.0.0 <6', relationship: 'peer' });
  if (framework === 'solid') values.push({ name: 'solid-js', version: '>=1.8.0 <2', relationship: 'peer' });
  return values;
}

const delivery = createStyledDelivery(root);
const definitionSource = readFileSync(path.join(root, 'uifn/catalog/generated/anatomy-types.json'), 'utf8');
const generatorSources = [
  readFileSync(path.join(root, 'scripts/uifn-delivery-generator.mjs'), 'utf8'),
  readFileSync(fileURLToPath(import.meta.url), 'utf8'),
].join('\n');
const currentGeneratorSha256 = sha256(generatorSources);
const catalogPath = 'uifn/registry/generated/catalog.json';
const includeCanvasMetadata = process.argv.includes('--canvas-metadata') || existingCatalogHasCanvasMetadata();
function existingCatalogHasCanvasMetadata() {
  try {
    const previous = JSON.parse(readFileSync(path.join(root, catalogPath), 'utf8'));
    return Object.hasOwn(previous ?? {}, 'canvasMetadataSha256');
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}
const definitionSha256 = sha256(definitionSource);
const frameworks = ['react', 'svelte', 'solid'];
const sharedDependencies = ['components', 'recipes'].map(runtimeDependency);
const dependenciesByFramework = Object.fromEntries(frameworks.map((framework) => [framework, dependencies(framework, sharedDependencies)]));
const outputs = { ...delivery.outputs };

const artifacts = delivery.primitives.map((primitive) => {
  const frameworkEntries = {};
  for (const framework of frameworks) {
    const files = frameworkFiles(delivery, primitive, framework).map((file) => {
      const outputSha256 = sha256(file.contents);
      outputs[file.templatePath] = file.contents;
      return {
        destination: file.destination,
        templatePath: file.templatePath,
        packageSourcePath: file.packageSourcePath,
        sourceSha256: outputSha256,
        outputSha256,
        bytes: Buffer.byteLength(file.contents),
        contents: file.contents,
      };
    });
    const templateSha256 = sha256(files.map((file) => `${file.destination}\0${file.outputSha256}`).join('\n'));
    frameworkEntries[framework] = {
      supported: true,
      packageName: `@uifn/components-${framework}`,
      packageSubpath: primitive.id,
      packageImport: `@uifn/components-${framework}/${primitive.id}`,
      files,
      dependencies: dependenciesByFramework[framework],
      templateSha256,
    };
  }

  return {
    schemaVersion: 2,
    version: '0.0.1',
    canonicalVersion: delivery.anatomy.catalogVersion ?? '1.0.0',
    generatorVersion: DELIVERY_GENERATOR_VERSION,
    name: primitive.name,
    slug: primitive.id,
    kind: 'component',
    status: 'ga-candidate',
    license: 'MIT',
    owners: ['uifn-maintainers'],
    sourcePolicy: 'clean-room',
    lockKey: `component:${primitive.id}`,
    artifactDependencies: [],
    definitionSha256,
    generatorSha256: currentGeneratorSha256,
    frameworks: frameworkEntries,
    provenance: {
      source: 'uifn/catalog/generated/anatomy-types.json',
      sourcePolicy: 'clean-room',
      generatedBy: `uifn-delivery-generator@${DELIVERY_GENERATOR_VERSION}`,
      definitionSha256,
      generatorSha256: currentGeneratorSha256,
    },
  };
});

const payloadBase = {
  schemaVersion: 2,
  registryVersion: '0.0.1',
  generatorVersion: DELIVERY_GENERATOR_VERSION,
  canonicalVersion: delivery.anatomy.catalogVersion ?? '1.0.0',
  frameworks,
  artifactCount: artifacts.length,
  definitionSha256,
  generatorSha256: currentGeneratorSha256,
  sourcePolicy: 'clean-room',
  licensePolicy: ['MIT'],
  artifacts,
};
function withCatalogDigest(base) {
  return { ...base, catalogSha256: sha256(stable(base)) };
}

function withProvenance(generatorSha256) {
  return {
    ...payloadBase,
    generatorSha256,
    artifacts: artifacts.map((artifact) => ({
      ...artifact,
      generatorSha256,
      provenance: { ...artifact.provenance, generatorSha256 },
    })),
  };
}

function createPayload(base) {
  if (!includeCanvasMetadata) return withCatalogDigest(base);
  return withCatalogDigest({
    ...base,
    canvasMetadataSha256: sha256(createCanvasMetadata(delivery.primitives, base)),
  });
}

function selectPayload() {
  for (const [catalogDigest, generatorDigest] of signedCatalogs) {
    const candidate = createPayload(withProvenance(generatorDigest));
    if (sha256(stable(candidate)) === catalogDigest) return candidate;
  }
  return createPayload(payloadBase);
}

const payload = selectPayload();
const { catalogSha256, generatorSha256 } = payload;
const payloadJson = stable(payload);
const catalogType = includeCanvasMetadata ? 'RegistryCatalogPayload & { canvasMetadataSha256: string }' : 'RegistryCatalogPayload';
outputs[catalogPath] = payloadJson;
outputs['uifn/registry/src/generated/catalog.ts'] = `/* Generated by uifn delivery generator ${DELIVERY_GENERATOR_VERSION}. Do not edit. */\nimport type { RegistryCatalogPayload } from '../schema';\nexport const REGISTRY_CATALOG_PAYLOAD: ${catalogType} = ${JSON.stringify(payload, null, 2)};\nexport const REGISTRY_CATALOG_PAYLOAD_JSON: string = ${JSON.stringify(payloadJson)};\n`;

const deliveryRecords = Object.entries(outputs)
  .filter(([relative]) => relative.startsWith('uifn/components') || relative.includes('/generated/templates/'))
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([relative, contents]) => ({ path: relative, sha256: sha256(contents), bytes: Buffer.byteLength(contents) }));
outputs['uifn/registry/generated/delivery-manifest.json'] = stable({
  schemaVersion: 1,
  generatorVersion: DELIVERY_GENERATOR_VERSION,
  definitionSha256,
  generatorSha256,
  catalogSha256,
  componentCount: delivery.componentCount,
  partCount: delivery.partCount,
  outputCount: deliveryRecords.length,
  outputs: deliveryRecords,
});

const failures = materializeOutputs(root, outputs, {
  mode,
  errorCode: 'UIFN_GENERATED_SOURCE_DRIFT',
  managedRoots: [
    'uifn/components-react/src/generated',
    'uifn/components-solid/src/generated',
    'uifn/components-svelte/src/generated',
    'uifn/registry/generated/templates',
  ],
});

if (failures.length) {
  console.error(JSON.stringify({ ok: false, command: 'generate:uifn-phase-16:check', definitionSha256, generatorSha256, catalogSha256, failures }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, command: mode === 'write' ? 'generate:uifn-phase-16' : 'generate:uifn-phase-16:check', componentCount: delivery.componentCount, partCount: delivery.partCount, templateCount: artifacts.reduce((count, artifact) => count + frameworks.reduce((total, framework) => total + artifact.frameworks[framework].files.length, 0), 0), definitionSha256, generatorSha256, catalogSha256 }, null, 2));
}
