import { createHash } from 'node:crypto';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { addArtifact } from '../add';
import { buildRegistry } from '../build-registry';
import { infoArtifact, runCli } from '../cli';
import { diffInstalled } from '../diff';
import { checksumContent, lockfilePath, readLockFile, serializeLockFile } from '../lockfile';
import { planInstall } from '../plan';
import { encodePreset } from '../preset/codec';
import { applyPreset, initProject, PRESET_STATE_PATH, readProjectPreset } from '../preset/project';
import { removeInstalled } from '../remove';
import { updateInstalled } from '../update';

function snapshot(rootDir: string): string {
  const entries: string[] = [];
  const walk = (relative = '') => {
    for (const name of readdirSync(path.join(rootDir, relative)).sort()) {
      const child = path.join(relative, name);
      const stat = lstatSync(path.join(rootDir, child));
      if (stat.isDirectory()) walk(child);
      else if (stat.isSymbolicLink()) entries.push(`${child}\0symlink:${readlinkSync(path.join(rootDir, child))}`);
      else entries.push(`${child}\0${createHash('sha256').update(readFileSync(path.join(rootDir, child))).digest('hex')}`);
    }
  };
  walk();
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

function withProject(callback: (rootDir: string) => void) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'uifn-phase16-registry-'));
  try { callback(rootDir); } finally { rmSync(rootDir, { recursive: true, force: true }); }
}

async function withProjectAsync(callback: (rootDir: string) => Promise<void>) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'uifn-phase16-registry-'));
  try { await callback(rootDir); } finally { rmSync(rootDir, { recursive: true, force: true }); }
}

function previousPin(rootDir: string, name: string, installedPin?: string) {
  const lock = readLockFile(rootDir);
  const dependencies = Object.values(lock.items).flatMap((entry) => entry.dependencies);
  const current = dependencies.find((dependency) => dependency.name === name)!.version;
  const [major, minor, patch] = current.split('.').map(Number);
  const previous = `${major}.${minor}.${patch - 1}`;
  for (const dependency of dependencies) {
    if (dependency.name === name) dependency.version = previous;
  }
  lock.catalogSha256 = 'test-previous-catalog';
  writeFileSync(lockfilePath(rootDir), serializeLockFile(lock));
  const packagePath = path.join(rootDir, 'package.json');
  const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
  manifest.dependencies[name] = installedPin ?? previous;
  writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { current, previous };
}

describe('TV-REG-001-P/N transaction-safe registry', () => {
  it('dry-run returns the exact plan and makes no writes', () => {
    withProject((rootDir) => {
      writeFileSync(path.join(rootDir, 'package.json'), '{"name":"consumer","private":true}\n');
      const before = snapshot(rootDir);
      const result = addArtifact({ rootDir, artifact: 'button', framework: 'react', dryRun: true });
      expect(result.ok).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.plan?.resolved).toEqual(['button']);
      expect(result.plan?.dependencies.map((dependency) => dependency.name)).toEqual(['@uifn/components', '@uifn/react', '@uifn/recipes', 'react', 'react-dom']);
      expect(result.plan?.files.map((file) => file.path)).toEqual(expect.arrayContaining(['components/uifn/react/button.ts', 'package.json', '.uifn/registry.lock', '.uifn/selected-components.json']));
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it('commits atomically, records provenance, and is byte-idempotent', () => {
    withProject((rootDir) => {
      const first = addArtifact({ rootDir, artifact: 'button', framework: 'react' });
      expect(first.ok).toBe(true);
      const lock = readLockFile(rootDir);
      expect(lock.schemaVersion).toBe(2);
      expect(lock.catalogSha256).toHaveLength(64);
      expect(lock.signatureKeyId).toHaveLength(24);
      expect(lock.items['component:button']).toMatchObject({ license: 'MIT', framework: 'react', mode: 'source' });
      expect(lock.items['component:button'].provenance).toMatchObject({ sourcePolicy: 'clean-room' });
      const afterFirst = snapshot(rootDir);
      const second = addArtifact({ rootDir, artifact: 'button', framework: 'react' });
      expect(second.ok).toBe(true);
      expect(second.written).toEqual([]);
      expect(snapshot(rootDir)).toBe(afterFirst);
      expect(diffInstalled(rootDir)).toMatchObject({ ok: true, changed: [] });
    });
  });

  it('rejects dirty conflicts with three-way hashes and preserves bytes', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const target = path.join(rootDir, 'components/uifn/react/button.ts');
      writeFileSync(target, 'local edit\n');
      const before = snapshot(rootDir);
      const result = addArtifact({ rootDir, artifact: 'button', framework: 'react' });
      expect(result).toMatchObject({ ok: false, error: { code: 'UIFN_REGISTRY_DIRTY_CONFLICT' } });
      expect(result.error?.conflicts?.[0]).toMatchObject({ baseSha256: expect.any(String), localSha256: expect.any(String), incomingSha256: expect.any(String) });
      expect(snapshot(rootDir)).toBe(before);
      expect(updateInstalled({ rootDir })).toMatchObject({ ok: false, errors: [{ code: 'UIFN_REGISTRY_DIRTY_CONFLICT' }] });
    });
  });

  it('rejects explicitly requested lock keys that are not installed', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const before = snapshot(rootDir);
      expect(updateInstalled({
        rootDir,
        lockKeys: ['button', 'component:not-installed'],
      })).toMatchObject({
        ok: false,
        updated: [],
        errors: [{
          code: 'UIFN_REGISTRY_ARTIFACT_NOT_INSTALLED',
          message: 'Not installed: component:not-installed',
        }],
      });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it('plans and applies an earlier first-party exact pin when upgrading installed source', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const { current } = previousPin(rootDir, '@uifn/recipes');
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir, dryRun: true })).toMatchObject({
        ok: true,
        plan: { dependencies: expect.arrayContaining([
          expect.objectContaining({ name: '@uifn/recipes', operation: 'update', resolvedVersion: current }),
        ]) },
      });
      expect(snapshot(rootDir)).toBe(before);
      expect(planInstall({ rootDir, artifacts: ['button'], framework: 'react' })).toMatchObject({
        ok: false, error: { code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT' },
      });
      expect(updateInstalled({ rootDir }).ok).toBe(true);
      const manifest = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
      expect(manifest.dependencies['@uifn/recipes']).toBe(current);
      const updated = snapshot(rootDir);
      expect(updateInstalled({ rootDir }).ok).toBe(true);
      expect(snapshot(rootDir)).toBe(updated);
    });
  });

  it('preserves an explicit dependency pin that differs from the recorded catalog pin', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      previousPin(rootDir, '@uifn/recipes', '0.0.1');
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir })).toMatchObject({
        ok: false, errors: [{ code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT' }],
      });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it('keeps shared dependency pins until all installed users are included in the update', () => {
    withProject((rootDir) => {
      for (const artifact of ['button', 'badge']) {
        expect(addArtifact({ rootDir, artifact, framework: 'react' }).ok).toBe(true);
      }
      previousPin(rootDir, '@uifn/recipes');
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir, lockKeys: ['button'] })).toMatchObject({
        ok: false, errors: [{ code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT' }],
      });
      expect(snapshot(rootDir)).toBe(before);
      expect(updateInstalled({ rootDir }).ok).toBe(true);
    });
  });

  it('advances shared pins across installed frameworks in one transaction', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      expect(addArtifact({ rootDir, artifact: 'badge', framework: 'solid' }).ok).toBe(true);
      const { current } = previousPin(rootDir, '@uifn/components');
      const before = snapshot(rootDir);
      const plan = updateInstalled({ rootDir, dryRun: true });
      expect(plan).toMatchObject({ ok: true, plan: { framework: 'mixed', dependencies: expect.arrayContaining([
        expect.objectContaining({ name: '@uifn/components', operation: 'update', resolvedVersion: current }),
      ]) } });
      expect(snapshot(rootDir)).toBe(before);
      expect(updateInstalled({ rootDir }).ok).toBe(true);
      expect(readLockFile(rootDir).items).toMatchObject({
        'component:button': { framework: 'react', dependencies: expect.arrayContaining([expect.objectContaining({ name: '@uifn/components', version: current })]) },
        'component:badge': { framework: 'solid', dependencies: expect.arrayContaining([expect.objectContaining({ name: '@uifn/components', version: current })]) },
      });
    });
  });

  it('advances a remaining old pin after a partial update records the latest catalog', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      expect(addArtifact({ rootDir, artifact: 'badge', framework: 'solid' }).ok).toBe(true);
      const { current } = previousPin(rootDir, '@uifn/solid');
      expect(updateInstalled({ rootDir, lockKeys: ['button'] }).ok).toBe(true);
      expect(readLockFile(rootDir).catalogSha256).toBe(buildRegistry().trust.catalogSha256);
      expect(diffInstalled(rootDir)).toMatchObject({ ok: false, changed: [{ lockKey: 'component:badge', status: 'registry-update-available' }] });
      expect(updateInstalled({ rootDir, lockKeys: ['badge'] }).ok).toBe(true);
      expect(JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).dependencies['@uifn/solid']).toBe(current);
      expect(diffInstalled(rootDir)).toMatchObject({ ok: true, changed: [] });
    });
  });

  it.each(['plain', 'matching', 'excluded', 'earlier'] as const)('checks the npm %s override for the proposed version', (shape) => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const name = '@uifn/recipes';
      const { current, previous } = previousPin(rootDir, name);
      const packagePath = path.join(rootDir, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      const overrides = {
        plain: { [name]: previous },
        matching: { [`${name}@>=${previous}`]: { '.': previous } },
        excluded: { [`${name}@<${current}`]: previous },
        earlier: { [`${name}@${current}`]: `$${name}`, [name]: previous },
      };
      manifest.overrides = overrides[shape];
      writeFileSync(packagePath, JSON.stringify(manifest));
      const before = snapshot(rootDir);
      const planned = updateInstalled({ rootDir, dryRun: true });
      if (shape === 'plain' || shape === 'matching') {
        expect(planned).toMatchObject({ ok: false, errors: [{ code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT', message: expect.stringContaining('npm override') }] });
      } else {
        expect(planned).toMatchObject({ ok: true, plan: { dependencies: expect.arrayContaining([
          expect.objectContaining({ name, operation: 'update', resolvedVersion: current }),
        ]) } });
      }
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it.for([
    'root', 'ancestor-fallback', 'workspace-scoped', 'unnamed-member', 'member-only', 'excluded-member', 'reintroduced-sibling',
    'overlapping-exclusions', 'trailing-slash', 'backslash', 'esm-default', 'null-workspaces', 'literal-wildcard', 'referenced-wildcard',
  ] as const)('uses npm workspace override precedence (%s)', (shape, { skip }) => {
    const useEsmDefault = shape === 'esm-default';
    skip(useEsmDefault && !process.allowedNodeEnvironmentFlags.has('--experimental-default-type'), 'Node does not support --experimental-default-type');
    withProject((workspaceRoot) => {
      const member = 'test-workspace-ui';
      const name = '@uifn/recipes';
      const isLegacy = shape === 'reintroduced-sibling' || shape === 'overlapping-exclusions';
      const rootDir = path.join(workspaceRoot, isLegacy ? 'apps/legacy/admin' : 'apps/ui');
      mkdirSync(rootDir, { recursive: true });
      const packagePath = path.join(rootDir, 'package.json');
      writeFileSync(packagePath, JSON.stringify({ name: shape === 'unnamed-member' ? undefined : member, version: '0.0.0' }));
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const { current, previous } = previousPin(rootDir, name);
      const allowsUpgrade = ['member-only', 'excluded-member', 'esm-default', 'null-workspaces', 'literal-wildcard'].includes(shape);
      const workspaces: Partial<Record<typeof shape, string[]>> = {
        'excluded-member': ['apps/*', '!apps/ui'],
        'reintroduced-sibling': ['apps/**', '!apps/legacy/**', 'apps/legacy/ui'],
        'overlapping-exclusions': ['apps/**', '!apps/legacy/**', '!apps/legacy/*', 'apps/legacy/ui'],
        'trailing-slash': ['apps/*/'],
        'backslash': ['apps\\*'],
      };
      const rootOverrides: Partial<Record<typeof shape, Record<string, unknown>>> = {
        'workspace-scoped': { [name]: current, [member]: { [name]: previous } },
        'unnamed-member': { [name]: current, ui: { [name]: previous } },
        'member-only': {},
        'overlapping-exclusions': {},
        'esm-default': {},
        'literal-wildcard': { [name]: '*' },
        'referenced-wildcard': { [name]: '$react' },
      };
      const rootManifest = {
        name: 'test-workspace-root',
        private: true,
        workspaces: shape === 'null-workspaces' ? null : workspaces[shape] ?? ['apps/*'],
        dependencies: shape === 'referenced-wildcard' ? { react: '*' } : undefined,
        overrides: rootOverrides[shape] ?? { [name]: previous },
      };
      const rootPackagePath = path.join(workspaceRoot, 'package.json');
      const rootSource = JSON.stringify(rootManifest);
      writeFileSync(rootPackagePath, rootSource);
      if (shape === 'ancestor-fallback') {
        writeFileSync(path.join(workspaceRoot, 'apps', 'package.json'), JSON.stringify({
          name: 'test-nearer-workspace', private: true, workspaces: ['unrelated/*'],
        }));
      }
      if (shape === 'member-only' || shape === 'overlapping-exclusions') {
        const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
        writeFileSync(packagePath, JSON.stringify({ ...manifest, overrides: { [name]: previous } }));
      }
      const before = snapshot(workspaceRoot);
      if (useEsmDefault) {
        vi.stubEnv('NODE_OPTIONS', [process.env.NODE_OPTIONS, '--experimental-default-type=module'].filter(Boolean).join(' '));
      }
      let dry: ReturnType<typeof updateInstalled>;
      let applied: ReturnType<typeof updateInstalled>;
      try {
        dry = updateInstalled({ rootDir, dryRun: true });
        expect(snapshot(workspaceRoot)).toBe(before);
        applied = updateInstalled({ rootDir });
      } finally {
        if (useEsmDefault) vi.unstubAllEnvs();
      }
      if (!allowsUpgrade) {
        for (const result of [dry, applied]) {
          const message = shape === 'overlapping-exclusions' ? 'npm override' : 'npm workspace root override';
          expect(result).toMatchObject({ ok: false, errors: [{ code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT', message: expect.stringContaining(message) }] });
        }
        expect(snapshot(workspaceRoot)).toBe(before);
      } else {
        expect(dry.ok).toBe(true);
        expect(applied.ok).toBe(true);
        expect(JSON.parse(readFileSync(packagePath, 'utf8')).dependencies[name]).toBe(current);
        expect(readFileSync(rootPackagePath, 'utf8')).toBe(rootSource);
      }
    });
  });

  it.each(['dependencies', 'devDependencies'])('checks unchanged %s with overrides that reference an advanced pin', (section) => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const { previous } = previousPin(rootDir, '@uifn/recipes');
      const packagePath = path.join(rootDir, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      manifest[section] = { ...manifest[section], '@uifn/theme': previous };
      manifest.overrides = { '@uifn/theme': '$@uifn/recipes' };
      writeFileSync(packagePath, JSON.stringify(manifest));
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir, dryRun: true })).toMatchObject({
        ok: false, errors: [{ code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT', message: expect.stringContaining('@uifn/theme') }],
      });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it.each(['optionalDependencies', 'devDependencies'])('preserves a user pin in %s that takes precedence over the advanced pin', (section) => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const { previous } = previousPin(rootDir, '@uifn/recipes');
      const packagePath = path.join(rootDir, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      manifest[section] = { '@uifn/recipes': previous };
      writeFileSync(packagePath, JSON.stringify(manifest));
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir, dryRun: true })).toMatchObject({
        ok: false, errors: [{ code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT', message: expect.stringContaining('@uifn/recipes') }],
      });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it.each(['caret', 'union with an empty alternative'])('keeps a compatible optional dependency range (%s)', (shape) => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const { current, previous } = previousPin(rootDir, '@uifn/recipes');
      const packagePath = path.join(rootDir, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      const range = shape === 'caret' ? `^${current}` : `>=${previous} <${previous} || ^${current}`;
      manifest.optionalDependencies = { '@uifn/recipes': range };
      writeFileSync(packagePath, JSON.stringify(manifest));
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir, dryRun: true }).ok).toBe(true);
      expect(snapshot(rootDir)).toBe(before);
      expect(updateInstalled({ rootDir }).ok).toBe(true);
      expect(JSON.parse(readFileSync(packagePath, 'utf8'))).toMatchObject({
        dependencies: { '@uifn/recipes': current },
        optionalDependencies: manifest.optionalDependencies,
      });
    });
  });

  it.each(['earlier stable release', 'older prerelease'])('refuses an optional dependency range that permits an %s', (shape) => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      const { current, previous } = previousPin(rootDir, '@uifn/recipes');
      const [major, minor, patch] = previous.split('.').map(Number);
      const earlier = `${major}.${minor}.${patch - 1}`;
      const packagePath = path.join(rootDir, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      const older = shape === 'earlier stable release' ? earlier : `>${previous} <${current}-rc.2`;
      manifest.optionalDependencies = { '@uifn/recipes': `${older} || ^${current}` };
      writeFileSync(packagePath, JSON.stringify(manifest));
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir, dryRun: true })).toMatchObject({
        ok: false, errors: [{ code: 'UIFN_REGISTRY_DEPENDENCY_CONFLICT', message: expect.stringContaining('@uifn/recipes') }],
      });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it('refuses to recreate missing tracked source during a catalog upgrade', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      previousPin(rootDir, '@uifn/recipes');
      const deleted = readLockFile(rootDir).items['component:button'].files[0].path;
      unlinkSync(path.join(rootDir, deleted));
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir })).toMatchObject({
        ok: false,
        errors: [{ code: 'UIFN_REGISTRY_DIRTY_CONFLICT', conflicts: [expect.objectContaining({ path: deleted, status: 'missing-file' })] }],
      });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it('preserves lockfile bytes written after the update read its dependency records', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      previousPin(rootDir, '@uifn/recipes');
      const packagePath = path.join(rootDir, 'package.json');
      const packageBefore = readFileSync(packagePath, 'utf8');
      const lockPath = lockfilePath(rootDir);
      const concurrent = serializeLockFile({ ...readLockFile(rootDir), catalogSha256: 'test-concurrent-catalog' });
      const read = fs.readFileSync;
      let wroteLock = false;
      const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((filename, options) => {
        if (filename === packagePath && !wroteLock) {
          wroteLock = true;
          writeFileSync(lockPath, concurrent);
        }
        return read(filename, options);
      });
      syncBuiltinESMExports();
      try {
        expect(updateInstalled({ rootDir })).toMatchObject({ ok: false, errors: [{ code: 'UIFN_REGISTRY_PRECONDITION_FAILED' }] });
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      expect(readFileSync(lockPath, 'utf8')).toBe(concurrent);
      expect(readFileSync(packagePath, 'utf8')).toBe(packageBefore);
    });
  });

  it('updates clean preset manifest tracking atomically and preserves full apply', () => {
    withProject((rootDir) => {
      const preset = encodePreset({ installMode: 'source' });
      expect(initProject({ rootDir, preset }).ok).toBe(true);
      previousPin(rootDir, '@uifn/recipes');
      const packagePath = path.join(rootDir, 'package.json');
      const statePath = path.join(rootDir, PRESET_STATE_PATH);
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      state.files['package.json'] = checksumContent(readFileSync(packagePath));
      writeFileSync(statePath, JSON.stringify(state));
      const before = snapshot(rootDir);
      const dryRun = updateInstalled({ rootDir, dryRun: true });
      expect(dryRun.plan?.files).toContainEqual(expect.objectContaining({ path: PRESET_STATE_PATH, operation: 'update' }));
      expect(snapshot(rootDir)).toBe(before);
      const writes = dryRun.plan!.files.filter(file => file.operation !== 'unchanged').length;
      expect(updateInstalled({ rootDir, faultAfterWrites: writes })).toMatchObject({ ok: false, rolledBack: true });
      expect(snapshot(rootDir)).toBe(before);
      expect(updateInstalled({ rootDir }).ok).toBe(true);
      expect(readProjectPreset(rootDir)).toMatchObject({ ok: true, state: { files: { 'package.json': checksumContent(readFileSync(packagePath)) } } });
      expect(applyPreset({ rootDir, preset }).ok).toBe(true);
    });
  });

  it('preserves the project if its preset ownership metadata cannot be read', () => {
    withProject((rootDir) => {
      const preset = encodePreset({ installMode: 'source' });
      expect(initProject({ rootDir, preset }).ok).toBe(true);
      previousPin(rootDir, '@uifn/recipes');
      writeFileSync(path.join(rootDir, PRESET_STATE_PATH), 'test-invalid-preset-json');
      const before = snapshot(rootDir);
      expect(updateInstalled({ rootDir })).toMatchObject({ ok: false, errors: [{ code: 'UIFN_PRESET_INVALID_JSON' }] });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it.each(['unsafe-path', 'missing-file'] as const)('reports a tracked %s alongside the other source files and blocks updating it', async (status) => {
    await withProjectAsync(async (rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'svelte' }).ok).toBe(true);
      expect(addArtifact({ rootDir, artifact: 'badge', framework: 'react' }).ok).toBe(true);
      const lock = readLockFile(rootDir);
      const tracked = lock.items['component:button'].files[0];
      if (status === 'unsafe-path') {
        tracked.path = 'components/uifn/../test-unsafe-source.ts';
        writeFileSync(lockfilePath(rootDir), serializeLockFile(lock));
      } else {
        const parent = path.join(rootDir, path.dirname(tracked.path));
        rmSync(parent, { recursive: true });
        writeFileSync(parent, 'test-file-replacing-directory');
      }
      const before = snapshot(rootDir);
      const conflict = expect.objectContaining({ lockKey: 'component:button', path: tracked.path, status });
      const diff = diffInstalled(rootDir);
      expect(diff).toMatchObject({
        ok: false,
        entries: expect.arrayContaining([conflict, expect.objectContaining({ lockKey: 'component:badge', status: 'unchanged' })]),
      });
      const doctor = await runCli(['doctor', '--json'], { cwd: rootDir, stderr: () => {} });
      expect(doctor).toMatchObject({ exitCode: 1, result: { ok: false, changed: expect.arrayContaining([conflict]) } });
      expect(updateInstalled({ rootDir })).toMatchObject({
        ok: false, errors: [{ code: 'UIFN_REGISTRY_DIRTY_CONFLICT', conflicts: expect.arrayContaining([conflict]) }],
      });
      expect(snapshot(rootDir)).toBe(before);
    });
  });

  it('rejects symlink escape before writes and leaves the outside byte-identical', () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'uifn-phase16-outside-'));
    try {
      withProject((rootDir) => {
        const parent = path.join(rootDir, 'components/uifn');
        mkdirSync(parent, { recursive: true });
        symlinkSync(outside, path.join(parent, 'react'));
        const beforeProject = snapshot(rootDir);
        const beforeOutside = snapshot(outside);
        const result = addArtifact({ rootDir, artifact: 'button', framework: 'react' });
        expect(result).toMatchObject({ ok: false, error: { code: 'UIFN_REGISTRY_SYMLINK_ESCAPE' } });
        expect(snapshot(rootDir)).toBe(beforeProject);
        expect(snapshot(outside)).toBe(beforeOutside);
      });
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it('kills bad checksum, traversal, cycle, and unsupported framework catalogs', () => {
    const base = buildRegistry();
    const checksumArtifacts = structuredClone(base.artifacts);
    checksumArtifacts[0].frameworks.react.files[0].contents += 'tamper';
    expect(buildRegistry(undefined, { catalogOverride: checksumArtifacts }).errors.map((error) => error.code)).toContain('UIFN_REGISTRY_CHECKSUM_MISMATCH');
    const traversalArtifacts = structuredClone(base.artifacts);
    traversalArtifacts[0].frameworks.react.files[0].destination = '../outside.ts';
    expect(buildRegistry(undefined, { catalogOverride: traversalArtifacts }).errors.map((error) => error.code)).toContain('UIFN_REGISTRY_PATH_ESCAPE');
    const cycleArtifacts = structuredClone(base.artifacts);
    cycleArtifacts[0].artifactDependencies = [cycleArtifacts[1].slug];
    cycleArtifacts[1].artifactDependencies = [cycleArtifacts[0].slug];
    expect(buildRegistry(undefined, { catalogOverride: cycleArtifacts }).errors.map((error) => error.code)).toContain('UIFN_REGISTRY_DEPENDENCY_CYCLE');
    expect(infoArtifact(
      { artifact: 'button', framework: 'react' },
      buildRegistry(undefined, { payloadOverride: 'tampered catalog' }),
    )).toMatchObject({ ok: false, error: { code: 'UIFN_REGISTRY_SIGNATURE_INVALID' } });
    withProject((rootDir) => expect(planInstall({ rootDir, artifacts: ['button'], framework: 'vue' })).toMatchObject({ ok: false, error: { code: 'UIFN_REGISTRY_UNSUPPORTED_FRAMEWORK' } }));
  });

  it('rolls back an injected mid-commit interruption byte-for-byte', () => {
    withProject((rootDir) => {
      writeFileSync(path.join(rootDir, 'package.json'), '{"name":"consumer","private":true}\n');
      const before = snapshot(rootDir);
      const result = addArtifact({ rootDir, artifact: 'select', framework: 'solid', faultAfterWrites: 2 });
      expect(result).toMatchObject({ ok: false, rolledBack: true, error: { code: 'UIFN_REGISTRY_TRANSACTION_INTERRUPTED' } });
      expect(snapshot(rootDir)).toBe(before);
      expect(existsSync(path.join(rootDir, '.uifn'))).toBe(false);
    });
  });

  it('removes only unchanged installed files and preserves dirty files', () => {
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'svelte' }).ok).toBe(true);
      const dry = removeInstalled({ rootDir, lockKeys: ['button'], dryRun: true });
      expect(dry.ok).toBe(true);
      expect(readLockFile(rootDir).items['component:button']).toBeTruthy();
      const removed = removeInstalled({ rootDir, lockKeys: ['button'] });
      expect(removed.ok).toBe(true);
      expect(readLockFile(rootDir).items['component:button']).toBeUndefined();
    });
    withProject((rootDir) => {
      expect(addArtifact({ rootDir, artifact: 'button', framework: 'react' }).ok).toBe(true);
      writeFileSync(path.join(rootDir, 'components/uifn/react/button.ts'), 'local edit\n');
      expect(removeInstalled({ rootDir, lockKeys: ['button'] })).toMatchObject({ ok: false, error: { code: 'UIFN_REGISTRY_DIRTY_CONFLICT' } });
    });
  });

  it('exposes list/info/validate/doctor/add/remove through the CLI', async () => {
    await withProjectAsync(async (rootDir) => {
      expect((await runCli(['validate', '--json'], { cwd: rootDir })).exitCode).toBe(0);
      expect((await runCli(['list', '--json'], { cwd: rootDir })).exitCode).toBe(0);
      expect((await runCli(['info', 'button', '--framework', 'react', '--json'], { cwd: rootDir })).exitCode).toBe(0);
      expect((await runCli(['add', 'button', '--framework', 'react', '--json'], { cwd: rootDir })).exitCode).toBe(0);
      expect((await runCli(['doctor', '--json'], { cwd: rootDir })).exitCode).toBe(0);
      expect((await runCli(['remove', 'button', '--json'], { cwd: rootDir })).exitCode).toBe(0);
    });
  });
});
