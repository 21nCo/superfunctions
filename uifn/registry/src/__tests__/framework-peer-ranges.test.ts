import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ownVersions from '../../generated/own-versions.json';
import type { BuiltRegistry } from '../build-registry';
import { REGISTRY_CATALOG_PAYLOAD } from '../generated/catalog';
import { fillOwnVersions } from '../own-versions';
import { planInstall } from '../plan';
import { REQUIRED_FRAMEWORKS, type RegistryFramework } from '../schema';

it.each(REQUIRED_FRAMEWORKS)('generates %s peer ranges from the framework manifest', (framework) => {
  const { peerDependencies } = JSON.parse(readFileSync(new URL(`../../../${framework}/package.json`, import.meta.url), 'utf8'));
  for (const artifact of REGISTRY_CATALOG_PAYLOAD.artifacts) {
    const peers = artifact.frameworks[framework].dependencies.filter(({ relationship }) => relationship === 'peer');
    expect(Object.fromEntries(peers.map(({ name, version }) => [name, version])), artifact.slug).toEqual(peerDependencies);
    for (const { name, version } of peers) {
      expect(semver.validRange(version), `${artifact.slug}: ${name}@${version}`).not.toBeNull();
    }
  }
});

describe('framework peer compatibility in the install plan', () => {
  const button = fillOwnVersions(REGISTRY_CATALOG_PAYLOAD, ownVersions).artifacts.find(({ slug }) => slug === 'button')!;
  // Exercise planning on generated metadata while the signing workflow is pending.
  const registry: BuiltRegistry = {
    ok: true,
    artifacts: [button],
    bySlug: { button },
    byLockKey: { [button.lockKey]: button },
    dependencyGraph: { button: button.artifactDependencies },
    errors: [],
    trust: { ok: true, keyId: 'test-catalog', catalogSha256: REGISTRY_CATALOG_PAYLOAD.catalogSha256 },
  };
  let rootDir: string;

  beforeEach(() => { rootDir = mkdtempSync(path.join(os.tmpdir(), 'uifn-peer-ranges-')); });
  afterEach(() => { rmSync(rootDir, { recursive: true, force: true }); });

  type Sections = Partial<Record<'dependencies' | 'optionalDependencies' | 'devDependencies' | 'peerDependencies', Record<string, string>>>;

  function planManifest(framework: RegistryFramework, manifest: Sections) {
    writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify(manifest));
    return planInstall({ rootDir, artifacts: ['button'], framework, registry });
  }

  function plan(framework: RegistryFramework, dependencies: Record<string, string>) {
    return planManifest(framework, { dependencies });
  }

  it.each([
    { framework: 'react', name: 'react', version: '18.2.0' },
    { framework: 'react', name: 'react-dom', version: '18.2.0' },
    { framework: 'react', name: 'react', version: '^18.2.0' },
    { framework: 'svelte', name: 'svelte', version: '5.19.0' },
    { framework: 'solid', name: 'solid-js', version: '1.8.0' },
    { framework: 'react', name: 'react', version: 'npm:react@^18.2.0' },
    { framework: 'react', name: 'react', version: 'npm:react' },
    { framework: 'react', name: 'react', version: 'npm:another-package@^18.3.0' },
    { framework: 'react', name: 'react', version: '>=18.3.0 <=20.0.0' },
    { framework: 'react', name: 'react', version: '>=18.3.0 <20.0.0-rc.1' },
    { framework: 'react', name: 'react', version: '>=20.0.0-alpha <20.0.0' },
  ] as const)('refuses $name@$version', ({ framework, name, version }) => {
    const supportedReact: Record<string, string> = framework === 'react' ? { react: '18.3.0', 'react-dom': '18.3.0' } : {};
    expect(plan(framework, { ...supportedReact, [name]: version })).toMatchObject({
      ok: false,
      error: { code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT', message: expect.stringContaining(`${name}@${version}`) },
    });
  });

  it.each<{ framework: RegistryFramework; dependencies: Record<string, string> }>([
    { framework: 'react', dependencies: { react: '18.3.0', 'react-dom': '18.3.0' } },
    { framework: 'react', dependencies: { react: '^18.3.0 || ^19.0.0', 'react-dom': '^19.0.0' } },
    { framework: 'svelte', dependencies: { svelte: '5.20.0' } },
    { framework: 'solid', dependencies: { 'solid-js': '1.9.0' } },
    { framework: 'react', dependencies: { react: '>=18.3.0 <20.0.0', 'react-dom': '>=18.3.0 <20' } },
    { framework: 'svelte', dependencies: { svelte: '>=5.20.0 <6.0.0' } },
    { framework: 'solid', dependencies: { 'solid-js': '>=1.9.0 <2.0.0' } },
    { framework: 'react', dependencies: { react: 'npm:react@^19.0.0', 'react-dom': 'npm:react-dom@18.3.1' } },
  ])('accepts $framework with $dependencies', ({ framework, dependencies }) => {
    const result = plan(framework, dependencies);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.dependencies).toEqual(expect.arrayContaining(Object.entries(dependencies).map(([name, resolvedVersion]) =>
        expect.objectContaining({ name, operation: 'present', resolvedVersion }),
      )));
    }
  });

  // npm installs the devDependencies entry over the optionalDependencies one, and that over the dependencies one.
  it.each<{ title: string; manifest: Sections }>([
    { title: 'devDependencies', manifest: { devDependencies: { svelte: '5.19.0' } } },
    { title: 'optionalDependencies', manifest: { optionalDependencies: { svelte: '5.19.0' } } },
    { title: 'optionalDependencies over dependencies', manifest: { dependencies: { svelte: '5.20.0' }, optionalDependencies: { svelte: '5.19.0' } } },
    { title: 'devDependencies over dependencies', manifest: { dependencies: { svelte: '5.20.0' }, devDependencies: { svelte: '5.19.0' } } },
    { title: 'devDependencies over optionalDependencies', manifest: { optionalDependencies: { svelte: '5.20.0' }, devDependencies: { svelte: '5.19.0' } } },
  ])('refuses an unsupported framework in $title', ({ manifest }) => {
    expect(planManifest('svelte', manifest)).toMatchObject({
      ok: false,
      error: { code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT', message: expect.stringContaining('svelte@5.19.0') },
    });
  });

  it.each<{ title: string; manifest: Sections; operation: 'present' | 'add'; resolvedVersion: string }>([
    { title: 'keeps devDependencies', manifest: { devDependencies: { svelte: '^5.20.0' } }, operation: 'present', resolvedVersion: '^5.20.0' },
    { title: 'keeps optionalDependencies', manifest: { optionalDependencies: { svelte: '^5.20.0' } }, operation: 'present', resolvedVersion: '^5.20.0' },
    { title: 'keeps devDependencies over dependencies', manifest: { dependencies: { svelte: '5.19.0' }, devDependencies: { svelte: '^5.20.0' } }, operation: 'present', resolvedVersion: '^5.20.0' },
    { title: 'adds the default beside peerDependencies', manifest: { peerDependencies: { svelte: '^5.0.0' } }, operation: 'add', resolvedVersion: '5.46.4' },
  ])('$title', ({ manifest, operation, resolvedVersion }) => {
    const result = planManifest('svelte', manifest);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.plan.dependencies.filter(({ name }) => name === 'svelte')).toEqual([expect.objectContaining({ operation, resolvedVersion })]);
    const change = result.plan.changes.find(({ path: file }) => file === 'package.json');
    const written = JSON.parse(String(change?.contents)) as Sections;
    expect(written.dependencies?.svelte).toBe(operation === 'add' ? resolvedVersion : manifest.dependencies?.svelte);
    for (const section of ['optionalDependencies', 'devDependencies', 'peerDependencies'] as const) {
      expect(written[section]).toEqual(manifest[section]);
    }
  });
});
