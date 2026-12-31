import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import committedVersions from '../../generated/own-versions.json';
import { REGISTRY_CATALOG_PAYLOAD_JSON } from '../generated/catalog';
import { checksumContent, lockfilePath } from '../lockfile';
import { UIFN_WORKSPACE_VERSIONS } from '../preset/workspace-versions';
import { REQUIRED_FRAMEWORKS } from '../schema';
import { registryKeyId, registrySigningInput } from '../trust-verify';

const OWN_NAMES = ['@uifn/components', '@uifn/recipes', '@uifn/react', '@uifn/svelte', '@uifn/solid'];
const FINGERPRINT = 'a'.repeat(64);

function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), keyId: registryKeyId(publicKey) };
}

const root = testKey();

function envelope(payload: string, key: { privateKey: KeyObject; keyId: string } = root) {
  return {
    schemaVersion: 2,
    algorithm: 'Ed25519',
    domain: 'uifn-registry-v2',
    keyId: key.keyId,
    catalogSha256: checksumContent(payload),
    signatureBase64: sign(null, registrySigningInput(Buffer.from(payload)), key.privateKey).toString('base64'),
  };
}

/** The installer modules as a package that ships this catalog, signature and version file, pinned to the throwaway key. */
async function load({ payload = REGISTRY_CATALOG_PAYLOAD_JSON, signature = envelope(payload) as unknown, ownVersions = committedVersions as unknown } = {}) {
  vi.resetModules();
  vi.doMock('../trust-root', () => ({ REGISTRY_TRUST_ROOT_PUBLIC_KEY_PEM: root.pem, REGISTRY_TRUST_ROOT_KEY_ID: root.keyId }));
  vi.doMock('../generated/signature', () => ({ REGISTRY_SIGNATURE: signature }));
  vi.doMock('../generated/catalog', () => ({ REGISTRY_CATALOG_PAYLOAD_JSON: payload }));
  vi.doMock('../../generated/own-versions.json', () => ({ default: ownVersions }));
  // One at a time: with parallel imports a module can load before its mock is in place.
  const { buildRegistry } = await import('../build-registry');
  const { addArtifact } = await import('../add');
  const { diffInstalled } = await import('../diff');
  const { updateInstalled } = await import('../update');
  const { runCli } = await import('../cli');
  return { buildRegistry, addArtifact, diffInstalled, updateInstalled, runCli };
}

/** The committed catalog after a change to its first artifact, in the form the generator writes. */
function changed(change: (artifact: any, catalog: any) => void): string {
  const catalog = JSON.parse(REGISTRY_CATALOG_PAYLOAD_JSON);
  change(catalog.artifacts[0], catalog);
  const payload = `${JSON.stringify(catalog, null, 2)}\n`;
  expect(payload).not.toBe(REGISTRY_CATALOG_PAYLOAD_JSON);
  return payload;
}

const dependency = (artifact: any, name: string) => artifact.frameworks.react.dependencies.find((entry: any) => entry.name === name);

afterEach(() => {
  for (const id of ['../trust-root', '../generated/signature', '../generated/catalog', '../../generated/own-versions.json']) vi.doUnmock(id);
  vi.resetModules();
});

describe('a catalog that differs from the signed bytes', () => {
  it.each<[string, (artifact: any) => void]>([
    ['template', (artifact) => { artifact.frameworks.react.files[0].contents += '\n'; }],
    ['path', (artifact) => { artifact.frameworks.react.files[0].destination = 'components/uifn/react/other.ts'; }],
    ['licence', (artifact) => { artifact.license = 'Apache-2.0'; }],
    ['version of another package', (artifact) => { dependency(artifact, 'react').version = '>=1.0.0 <2'; }],
    ['name of one of our packages', (artifact) => { dependency(artifact, '@uifn/recipes').name = '@uifn/other'; }],
  ])('is refused with a changed %s', async (_field, change) => {
    const { buildRegistry } = await load({ payload: changed(change), signature: envelope(REGISTRY_CATALOG_PAYLOAD_JSON) });
    const registry = buildRegistry();
    expect(registry).toMatchObject({ ok: false, artifacts: [], trust: { ok: false, reason: 'digest-mismatch' } });
    expect(registry.errors.map(({ code }) => code)).toEqual(['UIFN_REGISTRY_SIGNATURE_INVALID']);
  });

  it('is refused when a caller passes the changed bytes', async () => {
    const { buildRegistry } = await load();
    const payloadOverride = changed((artifact) => { artifact.license = 'Apache-2.0'; });
    expect(buildRegistry(undefined, { payloadOverride })).toMatchObject({ ok: false, artifacts: [], trust: { reason: 'digest-mismatch' } });
  });

  it.each<[string, (signed: string, unsigned: string) => unknown]>([
    ['bytes that read as other text', (signed, unsigned) => Object.assign(Buffer.from(signed), { toString: () => unsigned })],
    ['a boxed string that reads as other text', (signed, unsigned) => Object.assign(new String(signed), { toString: () => unsigned })],
    ['an array that reads as other text', (signed, unsigned) => Object.assign([...Buffer.from(signed)], { toString: () => unsigned })],
    ['plain signed bytes', (signed) => Buffer.from(signed)],
  ])('is refused when a caller passes %s', async (_form, payload) => {
    const { buildRegistry } = await load();
    const unsigned = changed((artifact) => { artifact.license = 'Apache-2.0'; });
    const payloadOverride = payload(REGISTRY_CATALOG_PAYLOAD_JSON, unsigned) as string;
    expect(() => buildRegistry(undefined, { payloadOverride })).toThrow(TypeError);
  });

  it('is read as the signed bytes when a caller passes text that UTF-8 cannot hold', async () => {
    const replacementCharacter = String.fromCodePoint(0xfffd);
    const unpairedSurrogate = String.fromCharCode(0xd800);
    const payload = changed((artifact) => { artifact.description = replacementCharacter; });
    const { buildRegistry } = await load({ payload });
    const payloadOverride = payload.replace(replacementCharacter, unpairedSurrogate);
    expect(payloadOverride).not.toBe(payload);
    expect(Buffer.from(payloadOverride, 'utf8').equals(Buffer.from(payload, 'utf8'))).toBe(true);
    const registry = buildRegistry(undefined, { payloadOverride });
    expect(registry.trust.ok).toBe(true);
    expect(registry.artifacts).toEqual(buildRegistry().artifacts);
    expect(JSON.parse(payload).artifacts[0].description).toBe(replacementCharacter);
  });
});

describe('reading a verified catalog', () => {
  const quiet = { stdout: vi.fn(), stderr: vi.fn() };
  const catalogError = { code: 'UIFN_REGISTRY_CATALOG_INVALID' };

  it.each([null, undefined])('throws for an explicit %s payload override', async (payloadOverride) => {
    const { buildRegistry } = await load();
    expect(() => buildRegistry(undefined, { payloadOverride } as Parameters<typeof buildRegistry>[1])).toThrow(TypeError);
  });

  it('uses the bundled catalog when no override is supplied', async () => {
    const { buildRegistry, runCli } = await load();
    expect(buildRegistry(undefined, undefined)).toMatchObject({ ok: true, trust: { ok: true } });
    await expect(runCli(['list'], quiet)).resolves.toMatchObject({ exitCode: 0, result: { ok: true, catalogTrusted: true } });
  });

  it.each([
    ['invalid JSON', '{'],
    ['missing artifacts', '{"schemaVersion":2}'],
    ['non-array artifacts', '{"schemaVersion":2,"artifacts":{}}'],
    ['an array', '[]'],
    ['null', 'null'],
    ...[1, 3, '2', undefined].map((schemaVersion) => [
      `schemaVersion ${JSON.stringify(schemaVersion)}`,
      JSON.stringify({ ...JSON.parse(REGISTRY_CATALOG_PAYLOAD_JSON), schemaVersion }),
    ]),
  ])('rejects %s in buildRegistry and uifn list', async (_form, payload) => {
    const { buildRegistry, runCli } = await load({ payload });
    const invalid = { ok: false, artifacts: [], errors: [expect.objectContaining(catalogError)] };
    const cli = await runCli(['list'], quiet);
    expect.soft(cli).toMatchObject({ exitCode: 1, result: { ...invalid, catalogTrusted: true } });
    expect(buildRegistry()).toMatchObject({ ...invalid, bySlug: {}, byLockKey: {}, dependencyGraph: {}, trust: { ok: true } });
  });

  it('rejects unverified malformed bytes at the signature check', async () => {
    const { buildRegistry } = await load();
    expect(buildRegistry(undefined, { payloadOverride: '{' })).toMatchObject({
      ok: false, artifacts: [], trust: { reason: 'digest-mismatch' },
      errors: [expect.objectContaining({ code: 'UIFN_REGISTRY_SIGNATURE_INVALID' })],
    });
  });

  it('reports an invalid catalog when updating a project without a lock', async () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'uifn-empty-update-'));
    try {
      const { runCli } = await load({ payload: '[]' });
      await expect(runCli(['update'], { ...quiet, cwd: rootDir })).resolves.toMatchObject({
        exitCode: 1, result: { ok: false, errors: [expect.objectContaining(catalogError)] },
      });
      expect(readdirSync(rootDir)).toEqual([]);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('a signature that does not cover the catalog', () => {
  const valid = envelope(REGISTRY_CATALOG_PAYLOAD_JSON);
  it.each<[string, unknown, string]>([
    ['missing', undefined, 'envelope-malformed'],
    ['made with another key', envelope(REGISTRY_CATALOG_PAYLOAD_JSON, testKey()), 'key-mismatch'],
    ['changed', { ...valid, signatureBase64: Buffer.alloc(64, 1).toString('base64') }, 'signature-invalid'],
    ['made for other bytes', envelope('{}\n'), 'digest-mismatch'],
    ['made for other bytes under this digest', { ...envelope('{}\n'), catalogSha256: valid.catalogSha256 }, 'signature-invalid'],
  ])('is refused when it is %s', async (_state, signature, reason) => {
    // An explicit undefined would fall back to the default signature.
    const { buildRegistry } = await load({ signature: signature ?? null });
    expect(buildRegistry()).toMatchObject({ ok: false, artifacts: [], trust: { ok: false, reason } });
  });
});

describe('a signed catalog or version file of the wrong form', () => {
  const [first, ...others] = OWN_NAMES;
  const versions: Record<string, string> = committedVersions;
  const without = (name: string) => Object.fromEntries(Object.entries(versions).filter(([key]) => key !== name));

  it.each<[string, { payload?: string; ownVersions?: unknown }, string]>([
    ...OWN_NAMES.map((name): [string, { payload: string }, string] => [`a signed version for ${name}`, {
      payload: changed((artifact) => {
        for (const { dependencies } of Object.values<any>(artifact.frameworks)) for (const entry of dependencies) if (entry.name === name) entry.version = '1.0.0';
      }),
    }, name]),
    ['no version for another package', { payload: changed((artifact) => { delete dependency(artifact, 'react').version; }) }, 'react'],
    ['an empty version for another package', { payload: changed((artifact) => { dependency(artifact, 'react').version = ''; }) }, 'react'],
    ['a fingerprint in the catalog', { payload: changed((_artifact, catalog) => { catalog.generatorSha256 = FINGERPRINT; }) }, 'fingerprint'],
    ['a fingerprint in an artifact', { payload: changed((artifact) => { artifact.generatorSha256 = FINGERPRINT; }) }, 'fingerprint'],
    ['a fingerprint in the provenance', { payload: changed((artifact) => { artifact.provenance.generatorSha256 = FINGERPRINT; }) }, 'fingerprint'],
    ['no version file contents', { ownVersions: null }, first],
    ...OWN_NAMES.map((name): [string, { ownVersions: unknown }, string] => [`no unsigned version for ${name}`, { ownVersions: without(name) }, name]),
    ['an extra name', { ownVersions: { ...versions, '@uifn/theme': '1.0.0' } }, '@uifn/theme'],
    ['a renamed package', { ownVersions: { ...without(first), 'example-package': '1.0.0' } }, 'example-package'],
    ...[
      '^1.0.0', '~1.0.0', '>=1.0.0 <2', '1.0', '1.x', '*', '', 'latest', 'v1.0.0', '=1.0.0', ' 1.0.0', '1.0.0\n', '01.0.0', '1.0.0+',
      `${Number.MAX_SAFE_INTEGER + 1}.0.0`, 'npm:example-package@1.0.0', 'https://example.invalid/package.tgz', 'git+https://example.invalid/package.git', 'file:../package', 'workspace:*',
      1, null, ['1.0.0'],
    ].map((version): [string, { ownVersions: unknown }, string] => [`the unsigned version ${JSON.stringify(version)}`, { ownVersions: { ...versions, [others[0]]: version } }, others[0]]),
  ])('is refused with %s', async (_form, input, named) => {
    const registry = (await load(input)).buildRegistry();
    expect(registry).toMatchObject({ ok: false, artifacts: [], bySlug: {}, trust: { ok: true } });
    expect(new Set(registry.errors.map(({ code }) => code))).toEqual(new Set(['UIFN_REGISTRY_CATALOG_INVALID']));
    expect(registry.errors.map(({ message }) => message).join('\n')).toContain(named);
  });
});

describe('our own versions', () => {
  it('come from the unsigned file and change nothing else in the signed catalog', async () => {
    const next = Object.fromEntries(OWN_NAMES.map((name, index) => [name, `99.0.${index}-rc.1+test`]));
    const { buildRegistry } = await load({ ownVersions: next });
    const registry = buildRegistry();
    expect(registry).toMatchObject({ ok: true, errors: [], trust: { ok: true, catalogSha256: checksumContent(REGISTRY_CATALOG_PAYLOAD_JSON) } });
    const expected = JSON.parse(REGISTRY_CATALOG_PAYLOAD_JSON).artifacts;
    const filled = new Set<string>();
    for (const artifact of expected) {
      for (const framework of REQUIRED_FRAMEWORKS) {
        for (const entry of artifact.frameworks[framework].dependencies) {
          if (!OWN_NAMES.includes(entry.name)) continue;
          entry.version = next[entry.name];
          filled.add(entry.name);
        }
      }
    }
    expect([...filled].sort()).toEqual([...OWN_NAMES].sort());
    expect(registry.artifacts).toEqual(expected);
  });

  it('are the versions that presets pin', () => {
    expect(committedVersions).toEqual(Object.fromEntries(OWN_NAMES.map((name) => [name, UIFN_WORKSPACE_VERSIONS[name as keyof typeof UIFN_WORKSPACE_VERSIONS]])));
  });
});

describe('a project installed before a bump of one of our packages', () => {
  let rootDir: string;
  beforeEach(() => { rootDir = mkdtempSync(path.join(os.tmpdir(), 'uifn-unsigned-fields-')); });
  afterEach(() => { rmSync(rootDir, { recursive: true, force: true }); });

  const manifestVersion = (name: string) => JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).dependencies[name];
  const readLock = () => JSON.parse(readFileSync(lockfilePath(rootDir), 'utf8'));

  it.each([false, true])('reports an invalid catalog without changing installed files (corrupt lock: %s)', async (corruptLock) => {
    expect((await load()).addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
    if (corruptLock) writeFileSync(lockfilePath(rootDir), '{');
    const snapshot = () => readdirSync(rootDir, { recursive: true, encoding: 'utf8' }).sort().map((relative) => {
      const file = path.join(rootDir, relative);
      return [relative, statSync(file).isFile() ? readFileSync(file, 'utf8') : undefined];
    });
    const before = snapshot();
    const { runCli } = await load({ payload: 'null' });
    for (const argv of [['add', 'badge', '--framework', 'react'], ['diff'], ['update'], ['doctor'], ['remove', 'button']]) {
      const stderr = vi.fn();
      const { exitCode } = await runCli(argv, { cwd: rootDir, stderr });
      expect.soft(exitCode, argv[0]).toBe(1);
      expect.soft(stderr, argv[0]).toHaveBeenCalledWith(expect.stringContaining('UIFN_REGISTRY_CATALOG_INVALID'));
      if (corruptLock && ['diff', 'doctor'].includes(argv[0])) {
        expect.soft(stderr, argv[0]).toHaveBeenCalledWith(expect.stringContaining('UIFN_REGISTRY_LOCK_INVALID'));
      }
      expect.soft(snapshot(), argv[0]).toEqual(before);
    }
  });

  it('reports an available update and writes the new version', async () => {
    const before = await load({ ownVersions: { ...committedVersions, '@uifn/react': '99.0.0' } });
    expect(before.addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
    expect(before.diffInstalled(rootDir)).toMatchObject({ ok: true, changed: [] });
    const lock = readLock();

    const after = await load({ ownVersions: { ...committedVersions, '@uifn/react': '99.0.1' } });
    const { changed: entries } = after.diffInstalled(rootDir);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every(({ status }) => status === 'registry-update-available')).toBe(true);
    expect(after.updateInstalled({ rootDir })).toMatchObject({ ok: true, errors: [] });
    expect(manifestVersion('@uifn/react')).toBe('99.0.1');
    expect(after.diffInstalled(rootDir)).toMatchObject({ ok: true, changed: [] });

    // The lock differs only in that version.
    for (const entry of lock.items['component:button'].dependencies) if (entry.name === '@uifn/react') entry.version = '99.0.1';
    expect(readLock()).toEqual(lock);
  });

  it.each<[string, Parameters<typeof load>[0]]>([
    ['has a broken signature', { signature: { ...envelope(REGISTRY_CATALOG_PAYLOAD_JSON), signatureBase64: Buffer.alloc(64, 1).toString('base64') } }],
    ['is refused for its version file', { ownVersions: {} }],
  ])('reports no available update when the catalog %s', async (_state, input) => {
    expect((await load()).addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
    const { diffInstalled } = await load(input);
    const { ok, changed: entries } = diffInstalled(rootDir);
    expect(ok).toBe(false);
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(entries.map(({ status }) => status))).toEqual(new Set(['catalog-mismatch']));
  });

  it('still reads a lock file with a fingerprint, and new entries have none', async () => {
    const { addArtifact, diffInstalled, updateInstalled } = await load();
    const added = addArtifact({ rootDir, artifact: 'button', framework: 'react' });
    expect(added.ok).toBe(true);
    expect(JSON.stringify(added)).not.toContain('generatorSha256');
    const lock = readLock();
    expect(JSON.stringify(lock)).not.toContain('generatorSha256');

    lock.items['component:button'].provenance.generatorSha256 = FINGERPRINT;
    writeFileSync(lockfilePath(rootDir), `${JSON.stringify(lock, null, 2)}\n`);
    expect(diffInstalled(rootDir)).toMatchObject({ ok: true, changed: [] });
    expect(updateInstalled({ rootDir })).toMatchObject({ ok: true, errors: [] });
    expect(JSON.stringify(readLock())).not.toContain('generatorSha256');
  });
});
