import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BuiltRegistry } from '../build-registry';
import { REGISTRY_CATALOG_PAYLOAD } from '../generated/catalog';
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
  const button = REGISTRY_CATALOG_PAYLOAD.artifacts.find(({ slug }) => slug === 'button')!;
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

  function plan(framework: RegistryFramework, dependencies: Record<string, string>) {
    writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ dependencies }));
    return planInstall({ rootDir, artifacts: ['button'], framework, registry });
  }

  it.each([
    { framework: 'react', name: 'react', version: '18.2.0' },
    { framework: 'react', name: 'react-dom', version: '18.2.0' },
    { framework: 'react', name: 'react', version: '^18.2.0' },
    { framework: 'svelte', name: 'svelte', version: '5.19.0' },
    { framework: 'solid', name: 'solid-js', version: '1.8.0' },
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
  ])('accepts $framework with $dependencies', ({ framework, dependencies }) => {
    const result = plan(framework, dependencies);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.dependencies).toEqual(expect.arrayContaining(Object.entries(dependencies).map(([name, resolvedVersion]) =>
        expect.objectContaining({ name, operation: 'present', resolvedVersion }),
      )));
    }
  });
});
