import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CATALOG_SOURCE } from '../uifn/catalog/src/catalog-source.mjs';
import {
  REGISTRY_SIGNATURE_DOMAIN,
  REGISTRY_SIGNATURE_SCHEMA_VERSION,
  registryKeyId,
  registrySigningInput,
  verifyRegistrySignatureEnvelope,
} from '../uifn/registry/src/trust-verify-core.mjs';
import { verifyRegistryCanvasMetadata } from '../uifn/registry/trust/canvas-metadata.mjs';
import { createCanvasMetadata, createStyledDelivery, readCanonicalPrimitives } from './uifn-delivery-generator.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const catalogPath = 'uifn/registry/generated/catalog.json';
const registryGenerator = 'scripts/generate-uifn-registry.mjs';
const deliveryGenerator = 'scripts/generate-uifn-phase-16.mjs';
const read = (relative) => readFileSync(path.join(root, relative));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const run = (cwd, script, ...args) => execFileSync(process.execPath, [script, ...args], { cwd, timeout: 20_000 });

function temporaryDirectory(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'uifn-canvas-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('catalog build emits identical bytes and metadata for every canonical primitive', (t) => {
  const output = temporaryDirectory(t);
  const generate = (mode) => run(root, 'scripts/generate-uifn-catalog.mjs', mode, '--canvas-metadata', '--output-dir', output);
  const file = path.join(output, 'canvas-metadata.json');
  generate('--write');
  const first = readFileSync(file);
  generate('--write');
  assert.deepEqual(readFileSync(file), first);
  generate('--check');

  const metadata = JSON.parse(first);
  assert.equal(metadata.catalogVersion, CATALOG_SOURCE.catalogVersion);
  assert.deepEqual(metadata.primitives.map(({ id }) => id), CATALOG_SOURCE.primitives.map(({ id }) => id));
  const accordion = metadata.primitives.find(({ id }) => id === 'accordion');
  const expected = JSON.parse(read('uifn/catalog/fixtures/accordion-canvas.json'));
  assert.deepEqual(accordion.props.find(({ name }) => name === expected.prop.name), expected.prop);
  assert.ok(!accordion.props.some(({ name }) => name === 'multiple'));
  assert.deepEqual(accordion.props.find(({ name }) => name === 'items'), { name: 'items', type: 'string[]', required: false });
  assert.deepEqual(accordion.slots.find(({ name }) => name === expected.slot.name), expected.slot);
  assert.ok(accordion.variants.includes(expected.variant));
  assert.deepEqual(accordion.tokens.find(({ name }) => name === expected.token.name), expected.token);

  const slots = (id) => metadata.primitives.find((primitive) => primitive.id === id).slots;
  const slot = (id, wanted) => slots(id).find(({ name }) => name === wanted);
  for (const [id, parent, child] of [
    ['dialog', 'root', 'content'],
    ['popover', 'root', 'content'],
    ['select', 'root', 'content'],
    ['tooltip', 'root', 'content'],
    ['table', 'header', 'row'],
    ['table', 'body', 'row'],
    ['table', 'footer', 'row'],
    ['tree-view', 'branch', 'item'],
    ['select', 'group', 'item'],
    ['pagination', 'list', 'ellipsis'],
    ['menu', 'group', 'item'],
    ['context-menu', 'submenuContent', 'item'],
  ]) {
    assert.ok(slot(id, parent).allowedChildren.includes(child), `${id}.${parent} accepts ${child}`);
  }
  for (const [id, name] of [['pagination', 'pageTrigger'], ['carousel', 'item'], ['carousel', 'indicator']]) {
    assert.deepEqual(slot(id, name).props, [{ name: 'value', type: 'number', required: true }]);
  }

  const badge = metadata.primitives.find(({ id }) => id === 'badge');
  assert.deepEqual(badge.variants, ['default', 'secondary', 'outline', 'destructive', 'success']);
  assert.equal(badge.props.find(({ name }) => name === 'variant').type, badge.variants.map((value) => JSON.stringify(value)).join(' | '));
  for (const [id, name, type] of [
    ['accordion', 'value', 'string | string[]'],
    ['accordion', 'defaultValue', 'string | string[]'],
    ['button', 'type', '"button" | "submit" | "reset"'],
    ['checkbox', 'checked', 'boolean | "indeterminate"'],
    ['checkbox', 'defaultChecked', 'boolean | "indeterminate"'],
    ['tabs', 'orientation', '"horizontal" | "vertical"'],
    ['scroll-area', 'orientation', '"horizontal" | "vertical" | "both"'],
  ]) {
    const component = metadata.primitives.find((primitive) => primitive.id === id);
    assert.equal(component.props.find((prop) => prop.name === name).type, type);
  }
});

test('registry generation binds metadata bytes to the signed catalog', (t) => {
  const directory = temporaryDirectory(t);
  const recipesPath = 'uifn/recipes/package.json';
  for (const relative of [
    registryGenerator,
    deliveryGenerator,
    'scripts/uifn-delivery-generator.mjs',
    'scripts/uifn-component-fixtures.mjs',
    'uifn/catalog/generated/anatomy-types.json',
    'uifn/catalog/generated/catalog.json',
    'uifn/components/src/styles.css',
    ...['components', 'react', 'svelte', 'solid'].map((name) => `uifn/${name}/package.json`),
    recipesPath,
    catalogPath,
  ]) {
    const destination = path.join(directory, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(root, relative), destination);
  }
  const generate = (...args) => run(directory, registryGenerator, ...args);
  const materializedCatalog = path.join(directory, catalogPath);
  generate('--write', '--canvas-metadata');
  generate('--check');

  const bytes = readFileSync(materializedCatalog);
  const { primitives } = readCanonicalPrimitives(directory);
  const catalog = JSON.parse(bytes);
  const first = createCanvasMetadata(primitives, catalog);
  assert.equal(catalog.canvasMetadataSha256, sha256(first));
  writeFileSync(materializedCatalog, '{');
  generate('--write', '--canvas-metadata');
  assert.deepEqual(readFileSync(materializedCatalog), bytes);

  // Simulate preserving this exact payload while landing a generator revision ahead of the next signing run.
  const generator = path.join(directory, deliveryGenerator);
  const pin = JSON.stringify([sha256(bytes), catalog.generatorSha256]);
  const revisedSource = readFileSync(generator, 'utf8').replace('const signedCatalogs = [', `const signedCatalogs = [
  ${pin},`);
  writeFileSync(generator, revisedSource);
  generate('--write');
  assert.deepEqual(readFileSync(materializedCatalog), bytes);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signature = {
    schemaVersion: REGISTRY_SIGNATURE_SCHEMA_VERSION,
    algorithm: 'Ed25519',
    domain: REGISTRY_SIGNATURE_DOMAIN,
    keyId: registryKeyId(publicKey),
    catalogSha256: sha256(bytes),
    signatureBase64: sign(null, registrySigningInput(bytes), privateKey).toString('base64'),
  };
  const pem = publicKey.export({ format: 'pem', type: 'spki' });
  const verify = (metadata, payload = bytes) => verifyRegistryCanvasMetadata(metadata, payload, signature, pem);
  assert.equal(verify(Buffer.from(first)).canvasMetadataSha256, sha256(first));
  assert.equal(verify(first.trimEnd()).reason, 'metadata-digest-mismatch');
  assert.equal(verify(first, Buffer.concat([bytes, Buffer.from(' ')])).code, 'UIFN_REGISTRY_SIGNATURE_INVALID');

  const recipes = path.join(directory, recipesPath);
  writeFileSync(recipes, JSON.stringify({ ...JSON.parse(readFileSync(recipes)), version: '99.0.1' }));
  generate('--write');
  const otherCatalog = JSON.parse(readFileSync(materializedCatalog));
  const otherMetadata = createCanvasMetadata(primitives, otherCatalog);
  assert.equal(otherCatalog.canvasMetadataSha256, sha256(otherMetadata));
  assert.equal(verify(otherMetadata).reason, 'metadata-digest-mismatch');
});

function registryCheckout(t) {
  const directory = temporaryDirectory(t);
  const manifests = ['components', 'recipes', 'react', 'svelte', 'solid'].map((name) => `uifn/${name}/package.json`);
  for (const relative of ['scripts', 'uifn/catalog/generated', 'uifn/components/src/styles.css', ...manifests]) {
    cpSync(path.join(root, relative), path.join(directory, relative), { recursive: true });
  }
  const file = path.join(directory, catalogPath);
  const manifestPath = (framework) => path.join(directory, `uifn/${framework}/package.json`);
  const manifest = (framework) => JSON.parse(readFileSync(manifestPath(framework), 'utf8'));
  return {
    file,
    generate: (...args) => run(directory, registryGenerator, ...args),
    packagePeers: () => Object.fromEntries(['react', 'svelte', 'solid'].map((framework) => [framework, manifest(framework).peerDependencies])),
    setPackagePeers: (framework, peerDependencies) => writeFileSync(manifestPath(framework), JSON.stringify({ ...manifest(framework), peerDependencies })),
    assertPeers(expected) {
      const { artifacts } = JSON.parse(readFileSync(file, 'utf8'));
      assert.ok(artifacts.length > 0);
      for (const { slug, frameworks } of artifacts) {
        const peers = Object.fromEntries(Object.entries(frameworks).map(([framework, { dependencies }]) => [
          framework,
          Object.fromEntries(dependencies.filter(({ relationship }) => relationship === 'peer').map(({ name, version }) => [name, version])),
        ]));
        assert.deepEqual(peers, expected, slug);
      }
    },
  };
}

const signedPeers = {
  react: { react: '>=18.2.0 <20', 'react-dom': '>=18.2.0 <20' },
  svelte: { svelte: '>=5.0.0 <6' },
  solid: { 'solid-js': '>=1.8.0 <2' },
};

test('a plain registry write keeps the signed framework peer ranges', (t) => {
  const { file, generate, packagePeers, assertPeers } = registryCheckout(t);
  assert.notDeepEqual(packagePeers(), signedPeers);

  // Without a catalog, then with one that has the signed ranges.
  generate('--write');
  assertPeers(signedPeers);
  const bytes = readFileSync(file);
  generate('--write');
  assert.deepEqual(readFileSync(file), bytes);
  generate('--check');

  // Unreadable or malformed catalogs carry no opt-in and are rebuilt.
  const malformed = JSON.stringify({ artifacts: [{ frameworks: { react: { dependencies: {} } } }] });
  for (const contents of ['{', 'null', malformed]) {
    writeFileSync(file, contents);
    generate('--write');
    assert.deepEqual(readFileSync(file), bytes);
  }
});

test('one opt-in registry write moves every framework to its package peer ranges', (t) => {
  const { file, generate, packagePeers, setPackagePeers, assertPeers } = registryCheckout(t);
  generate('--write');
  generate('--write', '--package-peer-ranges');
  assertPeers(packagePeers());
  const bytes = readFileSync(file);

  generate('--check');
  generate('--write');
  assert.deepEqual(readFileSync(file), bytes);

  // A later manifest change is drift, and a plain write follows it.
  setPackagePeers('solid', { 'solid-js': '>=1.9.5 <2' });
  assert.throws(() => generate('--check'), /UIFN_GENERATED_SOURCE_DRIFT/);
  generate('--write');
  assertPeers(packagePeers());

  setPackagePeers('solid', {});
  assert.throws(() => generate('--write'), /Expected peer dependency ranges in uifn\/solid\/package\.json/);
});

test('the package peer range opt-in survives manifests that equal the signed ranges', (t) => {
  const { file, generate, setPackagePeers, assertPeers } = registryCheckout(t);
  for (const [framework, ranges] of Object.entries(signedPeers)) setPackagePeers(framework, ranges);
  generate('--write', '--package-peer-ranges');
  assertPeers(signedPeers);
  const bytes = readFileSync(file);
  generate('--check');
  generate('--write');
  assert.deepEqual(readFileSync(file), bytes);

  const solid = { 'solid-js': '>=1.9.5 <2' };
  setPackagePeers('solid', solid);
  assert.throws(() => generate('--check'), /UIFN_GENERATED_SOURCE_DRIFT/);
  generate('--write');
  assertPeers({ ...signedPeers, solid });
});

test('package peer ranges accept only SemVer ranges for the known framework peers', (t) => {
  const { file, generate, setPackagePeers } = registryCheckout(t);
  generate('--write');
  const bytes = readFileSync(file);
  for (const peers of [
    { 'solid-js': '>=1.9.0 <2', 'example-extra-peer': '>=1.0.0' },
    { 'example-extra-peer': '>=1.0.0' },
    ...[
      'npm:example-package@1.0.0',
      'git+https://example.invalid/solid.git',
      'https://example.invalid/solid.tgz',
      'example-owner/example-repo',
      'file:../solid',
      'workspace:*',
      'latest',
      '*',
      '',
      '>=1.9.0 <2 || npm:example-package@1.0.0',
      '>=1.9.0\n<2',
      'x',
      '1.9.0 -',
      '1.9.0 - latest',
      '1.9.0 - 1.9.x - 2',
      '1.x || file:../solid',
      '1.9.x/example-repo',
      '1.9.x ||',
      '>=99999999999999999999.0.0',
      '>=0.0.0',
      '> 1.9.0',
      '>=1.x',
      '>=1.9.0 >1.9.5',
      '>=1.9.0 <2 || >=3.0.0',
      1,
    ].map((range) => ({ 'solid-js': range })),
  ]) {
    setPackagePeers('solid', peers);
    assert.throws(() => generate('--write', '--package-peer-ranges'), /Expected peer dependency ranges in uifn\/solid\/package\.json/, JSON.stringify(peers));
    assert.deepEqual(readFileSync(file), bytes);
  }

  // Every bounded form npm accepts is copied verbatim.
  for (const range of [
    '^1.9.0 || >=2.0.0-beta.1 <3',
    '1.9.0 - 1.9.13',
    '1.9.x',
    '1.x || 2.0.*',
    '1.9 - 2.x||~3.1',
    '>= 1.9.0  < 2',
    '<2',
    '>=1.9.0 ^1.9.5',
    '~>1.9.0',
  ]) {
    setPackagePeers('solid', { 'solid-js': range });
    generate('--write', '--package-peer-ranges');
    const { artifacts } = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(artifacts[0].frameworks.solid.dependencies.filter(({ relationship }) => relationship === 'peer'), [
      { name: 'solid-js', version: range, relationship: 'peer' },
    ]);
  }
});

test('the existing KMS-signed catalog remains valid without a canvas digest', () => {
  const catalog = read(catalogPath);
  const signature = JSON.parse(read('uifn/registry/generated/catalog-signature.json'));
  const trustRoot = read('uifn/registry/trust/registry-ed25519-public.pem').toString('utf8');
  assert.equal(verifyRegistrySignatureEnvelope(catalog, signature, trustRoot).ok, true);
  if (!Object.hasOwn(JSON.parse(catalog), 'canvasMetadataSha256')) {
    assert.equal(verifyRegistryCanvasMetadata('{}', catalog, signature, trustRoot).reason, 'metadata-not-listed');
  }
});

test('styled Svelte parts pass bindings through once their package asks for them', (t) => {
  const directory = temporaryDirectory(t);
  const manifestPath = 'uifn/components-svelte/package.json';
  const partPath = 'uifn/components-svelte/src/generated/checkbox/CheckboxRoot.svelte';
  for (const relative of ['uifn/catalog/generated', 'uifn/components/src/styles.css', 'uifn/svelte/lib/generated', manifestPath]) {
    cpSync(path.join(root, relative), path.join(directory, relative), { recursive: true });
  }
  const manifest = JSON.parse(read(manifestPath));
  const part = (bindings) => {
    writeFileSync(path.join(directory, manifestPath), JSON.stringify({ ...manifest, uifn: { ...manifest.uifn, bindings } }));
    return createStyledDelivery(directory).outputs[partPath];
  };
  assert.equal(part(manifest.uifn.bindings), read(partPath).toString('utf8'));
  assert.doesNotMatch(part(undefined), /\$bindable|bind:/);
  const bound = part(true);
  assert.match(bound, /    checked = \$bindable\(\),\n    ref = \$bindable\(\),\n    class: className/);
  assert.match(bound, /Record<string, unknown> & Pick<ComponentProps<typeof HeadlessPart>, 'checked' \| 'ref'> & \{/);
  assert.match(bound, / bind:checked bind:ref=\{\(\) => ref \?\? null, \(next\) => \{ ref = next; \}\} class=/);
});
