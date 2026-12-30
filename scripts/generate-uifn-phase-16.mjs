#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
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
// npm's bounded range forms: comparators, x-ranges with a fixed major, hyphen ranges.
const smallNumber = '(?:0|[1-9][0-9]{0,8})';
const wildcard = '[xX*]';
const partialVersion = `v?${smallNumber}(?:\\.${wildcard}(?:\\.${wildcard})?|\\.${smallNumber}(?:\\.${wildcard}|\\.${smallNumber}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?)?)?`;
const comparator = `(?:(?:~>|[<>]=?|[=~^]) *)?${partialVersion}`;
const semverRangeSet = new RegExp(`^(?:${partialVersion} +- +${partialVersion}|${comparator}(?: +${comparator})*)$`);
const lowerBound = `>=? *${partialVersion}`;
const lowerBoundsOnly = new RegExp(`^${lowerBound}(?: +${lowerBound})*$`);

// Preserve provenance only when generation reproduces an exact previously signed
// payload. This lets changes to the trusted generator land before KMS signs again.
const signedCatalogs = [
  ['2d2c471207f78bf44fc7475561522c76d56bd3e66975a65b84f510d18701ab10', 'd932bfc784cfbfeb401661943b3bcb65da012e1b4862d257075461429d769a14'],
  ['53bf50cdacb8fe548024987505c3ca7f1a25dfa00ca4e4c1caed9488fd0c2adb', '103b1433ed0a92acf9775b091404f15a04f43a990b2b34a52f3878302d6fc91e'],
  ['c8cd96978444ec8e2a62b62f0e6e087cb71746823f99e8db4cd5c6f4131064d7', 'ec385d2cc40f0f5b4b92ff80a462389e1e569ca9a55b3165ecc25c262afaa29c'],
  ['2f265c94b3ae4cc3fc1f3898835977345b933269d901e880e8149d97a739b5a3', 'ec385d2cc40f0f5b4b92ff80a462389e1e569ca9a55b3165ecc25c262afaa29c'],
  ['70f029d347b92f653b5075d8850f4cf86d5934f3099d1a71a4666681e729ff95', '07bea1fafa2104fdefc480d89a4254cb08ffd1eefb21e499b7499bb6d0db29d3'],
  // The list of UIF-195, not signed yet. An entry only keeps the bytes of a list; it does
  // not make the list valid, because the signature is checked separately.
  ['ecb51dd5f2bce7ba5facd81fcbd72aabd4ce8155190dd1eb2c8373315a72424d', '07bea1fafa2104fdefc480d89a4254cb08ffd1eefb21e499b7499bb6d0db29d3'],
  ['04fe47a3f81513585677e15a894de14f2cbb13744ec08e1865e393d07b77eb3e', '8cd0ce482f58e4650ab7aebbed7b15854e62b39e78b1a5c8a69adddd5a7dc79e'],
  ['e04a1173b80950408e16f3bf24e4a9d5603703476c488c03ea7eb54181844ead', '8cd0ce482f58e4650ab7aebbed7b15854e62b39e78b1a5c8a69adddd5a7dc79e'],
];

// Our own packages in the catalog's dependencies. --unsigned-own-versions moves their
// versions to own-versions.json and leaves the generator fingerprint to the delivery
// manifest, so neither a version bump nor a generator change needs a new signature.
const frameworks = ['react', 'svelte', 'solid'];
const sharedPackages = ['components', 'recipes'];
const ownPackages = [...sharedPackages, ...frameworks];

// The ranges signed before peers were read from the framework manifests. A catalog
// keeps them until --package-peer-ranges records other ranges. The names stay fixed
// either way: a new peer needs a reviewed change here, not only in a manifest.
const signedPeerRanges = {
  react: { react: '>=18.2.0 <20', 'react-dom': '>=18.2.0 <20' },
  svelte: { svelte: '>=5.0.0 <6' },
  solid: { 'solid-js': '>=1.8.0 <2' },
};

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

function readUifnPackage(packageDir) {
  const relative = `uifn/${packageDir}/package.json`;
  const manifest = JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
  const { name, version } = manifest;
  if (name !== `@uifn/${packageDir}` || !isExactNpmVersion(version)) {
    throw new Error(`Expected @uifn/${packageDir} and an exact SemVer version in ${relative}`);
  }
  return manifest;
}

function runtimeDependency(packageDir) {
  const { name, version } = readUifnPackage(packageDir);
  return unsignedOwnVersions ? { name, relationship: 'runtime' } : { name, version, relationship: 'runtime' };
}

// npm also accepts aliases, URLs, git and file specs here. Only version ranges may
// reach the signed catalog, because uifn add copies them into a consumer's manifest.
// Every alternative needs an upper bound, so a new major is never admitted unreviewed.
function isBoundedSemverRange(range) {
  return typeof range === 'string'
    && range.length <= 256
    && range.split(/ *\|\| */).every((set) => semverRangeSet.test(set) && !lowerBoundsOnly.test(set));
}

function peerRanges(framework) {
  const signed = signedPeerRanges[framework];
  if (!usePackagePeerRanges) return signed;
  const ranges = readUifnPackage(framework).peerDependencies ?? {};
  const names = Object.keys(signed);
  if (Object.keys(ranges).length !== names.length || !names.every((name) => Object.hasOwn(ranges, name) && isBoundedSemverRange(ranges[name]))) {
    throw new Error(`Expected peer dependency ranges in uifn/${framework}/package.json: bounded SemVer ranges for exactly ${names.join(', ')}`);
  }
  return Object.fromEntries(names.map((name) => [name, ranges[name]]));
}

function dependencies(framework, sharedDependencies) {
  const peers = Object.entries(peerRanges(framework)).map(([name, version]) => ({ name, version, relationship: 'peer' }));
  return [...sharedDependencies, runtimeDependency(framework), ...peers];
}

const delivery = createStyledDelivery(root);
const definitionSource = readFileSync(path.join(root, 'uifn/catalog/generated/anatomy-types.json'), 'utf8');
const generatorSources = [
  readFileSync(path.join(root, 'scripts/uifn-delivery-generator.mjs'), 'utf8'),
  readFileSync(fileURLToPath(import.meta.url), 'utf8'),
].join('\n');
const currentGeneratorSha256 = sha256(generatorSources);
const catalogPath = 'uifn/registry/generated/catalog.json';
const ownVersionsPath = 'uifn/registry/generated/own-versions.json';
const existingCatalog = readExistingCatalog();
const includeCanvasMetadata = process.argv.includes('--canvas-metadata') || Object.hasOwn(existingCatalog ?? {}, 'canvasMetadataSha256');
const usePackagePeerRanges = process.argv.includes('--package-peer-ranges') || recordsPackagePeerRanges(existingCatalog);
const unsignedOwnVersions = process.argv.includes('--unsigned-own-versions') || recordsUnsignedOwnVersions(existingCatalog);
const fingerprint = unsignedOwnVersions ? {} : { generatorSha256: currentGeneratorSha256 };
function readExistingCatalog() {
  try {
    return JSON.parse(readFileSync(path.join(root, catalogPath), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
function list(value) {
  return Array.isArray(value) ? value : [];
}
// Any range other than the signed one shows an earlier opt-in, also after a manifest
// has moved on. Malformed entries are ignored.
function recordsPackagePeerRanges(catalog) {
  return list(catalog?.artifacts).some((artifact) => Object.entries(signedPeerRanges).some(([framework, signed]) => (
    list(artifact?.frameworks?.[framework]?.dependencies).some((dependency) => dependency?.relationship === 'peer'
      && Object.entries(signed).some(([name, range]) => dependency.name === name && dependency.version !== range)
      && isBoundedSemverRange(dependency.version))
  )));
}
// Only a catalog that has the opt-in form throughout keeps it: no fingerprint, and our own
// packages exactly as that form writes them. A damaged or mixed one gives the old form.
function recordsUnsignedOwnVersions(catalog) {
  const artifacts = list(catalog?.artifacts);
  return artifacts.length > 0
    && [catalog, ...artifacts, ...artifacts.map((artifact) => artifact?.provenance)].every((entry) => !Object.hasOwn(entry ?? {}, 'generatorSha256'))
    && artifacts.every((artifact) => frameworks.every((framework) => isDeepStrictEqual(
      list(artifact?.frameworks?.[framework]?.dependencies).filter((dependency) => ownPackages.some((packageDir) => dependency?.name === `@uifn/${packageDir}`)),
      [...sharedPackages, framework].map((packageDir) => ({ name: `@uifn/${packageDir}`, relationship: 'runtime' })),
    )));
}
const definitionSha256 = sha256(definitionSource);
const sharedDependencies = sharedPackages.map(runtimeDependency);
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
    ...fingerprint,
    frameworks: frameworkEntries,
    provenance: {
      source: 'uifn/catalog/generated/anatomy-types.json',
      sourcePolicy: 'clean-room',
      generatedBy: `uifn-delivery-generator@${DELIVERY_GENERATOR_VERSION}`,
      definitionSha256,
      ...fingerprint,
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
  ...fingerprint,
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
  if (unsignedOwnVersions) return createPayload(payloadBase);
  for (const [catalogDigest, generatorDigest] of signedCatalogs) {
    const candidate = createPayload(withProvenance(generatorDigest));
    if (sha256(stable(candidate)) === catalogDigest) return candidate;
  }
  return createPayload(payloadBase);
}

const payload = selectPayload();
const { catalogSha256, generatorSha256 = currentGeneratorSha256 } = payload;
const payloadJson = stable(payload);
const catalogType = includeCanvasMetadata ? 'RegistryCatalogPayload & { canvasMetadataSha256: string }' : 'RegistryCatalogPayload';
outputs[catalogPath] = payloadJson;
if (unsignedOwnVersions) {
  outputs[ownVersionsPath] = stable(Object.fromEntries(ownPackages.map((packageDir) => {
    const { name, version } = readUifnPackage(packageDir);
    return [name, version];
  })));
}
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

// The old form has no own-versions.json, so one left behind would go stale unnoticed.
if (!unsignedOwnVersions) {
  const leftover = path.join(root, ownVersionsPath);
  if (mode === 'write') rmSync(leftover, { force: true });
  else if (existsSync(leftover)) failures.push({ code: 'UIFN_GENERATED_SOURCE_DRIFT', path: ownVersionsPath, reason: 'unexpected-output' });
}

if (failures.length) {
  console.error(JSON.stringify({ ok: false, command: 'generate:uifn-phase-16:check', definitionSha256, generatorSha256, catalogSha256, failures }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, command: mode === 'write' ? 'generate:uifn-phase-16' : 'generate:uifn-phase-16:check', componentCount: delivery.componentCount, partCount: delivery.partCount, templateCount: artifacts.reduce((count, artifact) => count + frameworks.reduce((total, framework) => total + artifact.frameworks[framework].files.length, 0), 0), definitionSha256, generatorSha256, catalogSha256 }, null, 2));
}
