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
    // These compositions join the fixture parents, which stay listed.
    ['select', 'root', 'trigger'],
    ['select', 'control', 'trigger'],
    ['combobox', 'root', 'input'],
    ['combobox', 'control', 'input'],
    ...['combobox', 'menu', 'context-menu'].flatMap((id) => [[id, 'root', 'content'], [id, 'positioner', 'content']]),
  ]) {
    assert.ok(slot(id, parent).allowedChildren.includes(child), `${id}.${parent} accepts ${child}`);
  }
  for (const [id, name] of [['pagination', 'pageTrigger'], ['carousel', 'item'], ['carousel', 'indicator'], ['marquee', 'item']]) {
    assert.deepEqual(slot(id, name).props, [{ name: 'value', type: 'number', required: true }]);
  }
  for (const name of ['scrollbar', 'thumb']) {
    assert.deepEqual(slot('scroll-area', name).props, [{ name: 'value', type: '"horizontal" | "vertical"', required: true }]);
  }

  const badge = metadata.primitives.find(({ id }) => id === 'badge');
  assert.deepEqual(badge.variants, ['default', 'secondary', 'outline', 'destructive', 'success', 'warning', 'info']);
  assert.equal(badge.props.find(({ name }) => name === 'variant').type, badge.variants.map((value) => JSON.stringify(value)).join(' | '));
  for (const [id, name, type] of [
    ['accordion', 'value', 'string | string[]'],
    ['accordion', 'defaultValue', 'string | string[]'],
    ['accordion', 'orientation', '"horizontal" | "vertical"'],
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
    'uifn/recipes/src/component.ts',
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
  // An unreadable catalog no longer tells the generator that it uses the packages' peer ranges and leaves our own versions out, so say it here.
  generate('--write', '--canvas-metadata', '--package-peer-ranges', '--unsigned-own-versions');
  assert.deepEqual(readFileSync(materializedCatalog), bytes);

  // The catalog has no generator fingerprint, so a generator revision ahead of the next signing run keeps this exact payload.
  const generator = path.join(directory, deliveryGenerator);
  const revisedSource = `${readFileSync(generator, 'utf8')}// test revision\n`;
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
  assert.deepEqual(readFileSync(materializedCatalog), bytes);
  const solid = path.join(directory, 'uifn/solid/package.json');
  writeFileSync(solid, JSON.stringify({ ...JSON.parse(readFileSync(solid)), peerDependencies: { 'solid-js': '>=1.9.5 <2' } }));
  generate('--write');
  const otherCatalog = JSON.parse(readFileSync(materializedCatalog));
  const otherMetadata = createCanvasMetadata(primitives, otherCatalog);
  assert.equal(otherCatalog.canvasMetadataSha256, sha256(otherMetadata));
  assert.equal(verify(otherMetadata).reason, 'metadata-digest-mismatch');
});

function registryCheckout(t) {
  const directory = temporaryDirectory(t);
  const manifests = ['components', 'recipes', 'react', 'svelte', 'solid'].map((name) => `uifn/${name}/package.json`);
  const copy = (relative) => cpSync(path.join(root, relative), path.join(directory, relative), { recursive: true });
  for (const relative of ['scripts', 'uifn/catalog/generated', 'uifn/components/src/styles.css', 'uifn/recipes/src/component.ts', ...manifests]) copy(relative);
  const file = path.join(directory, catalogPath);
  const manifestPath = (name) => path.join(directory, `uifn/${name}/package.json`);
  const manifest = (name) => JSON.parse(readFileSync(manifestPath(name), 'utf8'));
  return {
    directory,
    file,
    copy,
    written: (relative) => readFileSync(path.join(directory, relative)),
    setVersion: (name, version) => writeFileSync(manifestPath(name), JSON.stringify({ ...manifest(name), version })),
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
  const withDependencies = (dependencies) => ({ artifacts: [null, { frameworks: { react: { dependencies } } }] });
  const malformed = [
    null,
    { artifacts: {} },
    withDependencies({}),
    withDependencies([null, { name: 'react', version: 1, relationship: 'peer' }]),
  ].map((catalog) => JSON.stringify(catalog));
  for (const contents of ['{', ...malformed]) {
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
  setPackagePeers('solid', { 'solid-js': '>=1.9.0 <2' });
  generate('--write');
  assertPeers(packagePeers());
  setPackagePeers('solid', { 'solid-js': '>=1.9.5 <2' });
  assert.throws(() => generate('--check'), /UIFN_GENERATED_SOURCE_DRIFT/);
  generate('--write');
  assertPeers(packagePeers());

  setPackagePeers('solid', {});
  assert.throws(() => generate('--write'), /Expected peer dependency ranges in uifn\/solid\/package\.json/);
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

const ownNames = ['components', 'recipes', 'react', 'svelte', 'solid'];
const ownVersionsPath = 'uifn/registry/generated/own-versions.json';
const catalogModulePath = 'uifn/registry/src/generated/catalog.ts';
const signaturePath = 'uifn/registry/generated/catalog-signature.json';
const signatureModulePath = 'uifn/registry/src/generated/signature.ts';
const deliveryManifestPath = 'uifn/registry/generated/delivery-manifest.json';

function signedCheckout(t) {
  const checkout = registryCheckout(t);
  // The signed catalog also depends on the bindings that the styled Svelte package asks for.
  for (const relative of [catalogPath, 'uifn/components-svelte/package.json', 'uifn/svelte/lib/generated']) checkout.copy(relative);
  return checkout;
}

test('a plain registry write reproduces the signed catalog byte for byte', (t) => {
  const { generate, written } = signedCheckout(t);
  generate('--write');
  for (const relative of [catalogPath, ownVersionsPath, catalogModulePath, deliveryManifestPath]) {
    assert.ok(written(relative).equals(read(relative)), relative);
  }
  const signature = JSON.parse(read('uifn/registry/generated/catalog-signature.json'));
  const trustRoot = read('uifn/registry/trust/registry-ed25519-public.pem').toString('utf8');
  assert.equal(verifyRegistrySignatureEnvelope(written(catalogPath), signature, trustRoot).ok, true);
});

test('one opt-in registry write takes only our own versions and the fingerprint out of the catalog', (t) => {
  const { file, generate, written, setVersion } = signedCheckout(t);
  const versions = Object.fromEntries(ownNames.map((name) => [`@uifn/${name}`, JSON.parse(read(`uifn/${name}/package.json`)).version]));
  const expected = JSON.parse(read(catalogPath));
  delete expected.generatorSha256;
  for (const artifact of expected.artifacts) {
    delete artifact.generatorSha256;
    delete artifact.provenance.generatorSha256;
    for (const { dependencies } of Object.values(artifact.frameworks)) {
      for (const dependency of dependencies) if (Object.hasOwn(versions, dependency.name)) delete dependency.version;
    }
  }
  delete expected.catalogSha256;
  expected.catalogSha256 = sha256(`${JSON.stringify(expected, null, 2)}\n`);

  generate('--write', '--unsigned-own-versions');
  const bytes = written(catalogPath);
  assert.ok(bytes.equals(Buffer.from(`${JSON.stringify(expected, null, 2)}\n`)), 'only the named fields leave the catalog');
  assert.ok(written(catalogModulePath).toString('utf8').endsWith(`
export const REGISTRY_CATALOG_PAYLOAD: RegistryCatalogPayload = ${JSON.stringify(expected, null, 2)};
export const REGISTRY_CATALOG_PAYLOAD_JSON: string = ${JSON.stringify(bytes.toString('utf8'))};
`), 'the module exports the same catalog');
  assert.deepEqual(JSON.parse(written(ownVersionsPath)), versions);
  const generatorSources = ['uifn-delivery-generator.mjs', 'generate-uifn-phase-16.mjs'].map((name) => read(`scripts/${name}`)).join('\n');
  assert.equal(JSON.parse(written(deliveryManifestPath)).generatorSha256, sha256(generatorSources));
  generate('--check');

  // The form carries forward, so a version bump reaches only the unsigned file.
  const unchanged = [catalogPath, catalogModulePath, deliveryManifestPath].map((relative) => [relative, written(relative)]);
  for (const [index, name] of ownNames.entries()) {
    setVersion(name, `99.0.${index}`);
    versions[`@uifn/${name}`] = `99.0.${index}`;
    assert.throws(() => generate('--check'), /own-versions\.json/);
    generate('--write');
    assert.deepEqual(JSON.parse(written(ownVersionsPath)), versions);
    for (const [relative, before] of unchanged) assert.ok(written(relative).equals(before), `${relative} after a bump of ${name}`);
    generate('--check');
  }
  setVersion('solid', '^99.0.0');
  assert.throws(() => generate('--write'), /Expected @uifn\/solid and an exact SemVer version/);

  // A missing, unreadable or mixed catalog carries no opt-in.
  setVersion('solid', '99.0.4');
  const damage = (change) => () => {
    const catalog = JSON.parse(bytes);
    change(catalog);
    writeFileSync(file, JSON.stringify(catalog));
  };
  for (const discard of [
    () => rmSync(file),
    () => writeFileSync(file, '{'),
    damage((catalog) => { catalog.generatorSha256 = 'test-fingerprint'; }),
    damage(({ artifacts }) => { artifacts.at(-1).provenance.generatorSha256 = 'test-fingerprint'; }),
    damage(({ artifacts }) => { artifacts.at(-1).frameworks.solid.dependencies[0].version = '99.0.0'; }),
    damage(({ artifacts }) => { artifacts.at(-1).frameworks.solid.dependencies.shift(); }),
    damage(({ artifacts }) => { artifacts.at(-1).frameworks.solid.dependencies[0].relationship = 'peer'; }),
  ]) {
    generate('--write', '--unsigned-own-versions');
    const leftover = written(ownVersionsPath);
    discard();
    generate('--write');
    assert.throws(() => written(ownVersionsPath), { code: 'ENOENT' });
    generate('--check');
    writeFileSync(path.join(path.dirname(file), 'own-versions.json'), leftover);
    assert.throws(() => generate('--check'), /own-versions\.json/);
    const catalog = JSON.parse(written(catalogPath));
    for (const { generatorSha256, provenance, frameworks } of catalog.artifacts) {
      assert.equal(generatorSha256, catalog.generatorSha256);
      assert.equal(provenance.generatorSha256, catalog.generatorSha256);
      for (const { dependencies } of Object.values(frameworks)) {
        for (const { name, version } of dependencies) if (Object.hasOwn(versions, name)) assert.equal(version, versions[name]);
      }
    }
    assert.match(catalog.generatorSha256, /^[0-9a-f]{64}$/);
  }
});

test('a bump of our own packages keeps the catalog and its signature, and any other change breaks the signature', (t) => {
  const { directory, generate, written, setVersion } = signedCheckout(t);
  generate('--write');
  const bytes = written(catalogPath);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ format: 'pem', type: 'spki' });
  const signature = {
    schemaVersion: REGISTRY_SIGNATURE_SCHEMA_VERSION,
    algorithm: 'Ed25519',
    domain: REGISTRY_SIGNATURE_DOMAIN,
    keyId: registryKeyId(publicKey),
    catalogSha256: sha256(bytes),
    signatureBase64: sign(null, registrySigningInput(bytes), privateKey).toString('base64'),
  };
  const signatureFiles = [
    [signaturePath, `${JSON.stringify(signature, null, 2)}\n`],
    [signatureModulePath, `export const REGISTRY_SIGNATURE = ${JSON.stringify(signature, null, 2)} as const;\n`],
  ];
  for (const [relative, contents] of signatureFiles) writeFileSync(path.join(directory, relative), contents);
  for (const [index, name] of ownNames.entries()) {
    setVersion(name, `99.0.${index}`);
    generate('--write');
    assert.ok(written(catalogPath).equals(bytes), `catalog after a bump of ${name}`);
    for (const [relative, contents] of signatureFiles) assert.ok(written(relative).equals(Buffer.from(contents)), `${relative} after a bump of ${name}`);
    assert.equal(verifyRegistrySignatureEnvelope(written(catalogPath), JSON.parse(written(signaturePath)), pem).ok, true);
    assert.equal(JSON.parse(written(ownVersionsPath))[`@uifn/${name}`], `99.0.${index}`);
  }

  const committed = JSON.parse(read('uifn/registry/generated/catalog-signature.json'));
  const trustRoot = read('uifn/registry/trust/registry-ed25519-public.pem').toString('utf8');
  for (const [field, change] of [
    ['template', ({ frameworks }) => { frameworks.react.files[0].contents += '\n'; }],
    ['path', ({ frameworks }) => { frameworks.react.files[0].destination = 'components/uifn/react/other.ts'; }],
    ['licence', (artifact) => { artifact.license = 'Apache-2.0'; }],
    ['version of another package', ({ frameworks }) => { frameworks.solid.dependencies.find(({ name }) => name === 'solid-js').version = '>=1.0.0 <2'; }],
  ]) {
    const catalog = JSON.parse(bytes);
    change(catalog.artifacts[0]);
    const changed = `${JSON.stringify(catalog, null, 2)}\n`;
    assert.equal(verifyRegistrySignatureEnvelope(changed, signature, pem).reason, 'digest-mismatch', field);
    assert.equal(verifyRegistrySignatureEnvelope(changed, committed, trustRoot).ok, false, `${field} with the committed signature`);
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
  for (const relative of ['uifn/catalog/generated', 'uifn/components/src/styles.css', 'uifn/recipes/src/component.ts', 'uifn/svelte/lib/generated', manifestPath]) {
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

test('Badge recipe generation reads quoted tones and rejects unsupported declarations', (t) => {
  const { directory } = registryCheckout(t);
  const recipe = path.join(directory, 'uifn/recipes/src/component.ts');
  const variant = 'export type BadgeRecipeVariant = ComponentRecipeVariant';
  const props = 'export type BadgeRecipeProps = ComponentRecipeProps<BadgeRecipeVariant>;';
  const badge = (source) => {
    writeFileSync(recipe, source);
    return readCanonicalPrimitives(directory).primitives.find(({ id }) => id === 'badge').badgeRecipe;
  };
  assert.deepEqual(badge(`${variant} | "warning" | 'info';\n${props}`).tones, ['warning', 'info']);
  assert.throws(() => badge(`${variant};\n${props}`), /Expected BadgeRecipeVariant .* literal tones/);
  assert.throws(() => badge(`${variant} | 'warning';\nexport interface BadgeRecipeProps {}`), /Expected BadgeRecipeProps to alias/);
});

test('styled Svelte generation rejects an unsupported given binding', (t) => {
  const { directory } = signedCheckout(t);
  writeFileSync(path.join(directory, 'uifn/components-svelte/package.json'), '{"uifn":{"bindings":true}}');
  writeFileSync(path.join(directory, 'uifn/svelte/lib/generated/textarea/Root.svelte'), `<script>
  let { value = $bindable(), value: /* app value */ given, ...rest } = $props();
  const runtimeProps = $derived({ ...rest, value: given ?? undefined, });
</script>\n`);
  assert.throws(() => createStyledDelivery(directory), /Unsupported Svelte binding for textarea\.root\.value/);
});
