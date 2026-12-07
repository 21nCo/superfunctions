import { buildRegistry } from './build-registry';
import { diffInstalled, type DiffEntry } from './diff';
import { checksumContent, readLockFile } from './lockfile';
import { planUpdate, type RegistryInstallPlan } from './plan';
import { planPresetManifestTracking } from './preset/project';
import type { RegistryFramework } from './schema';
import { commitTransaction } from './transaction';

export interface UpdateOptions {
  rootDir: string;
  lockKeys?: string[];
  dryRun?: boolean;
  faultAfterWrites?: number;
  registryRoot?: string;
}

export interface UpdateResult {
  ok: boolean;
  dryRun: boolean;
  updated: string[];
  plan?: Omit<RegistryInstallPlan<RegistryFramework | 'mixed'>, 'rootDir' | 'changes'>;
  rolledBack?: boolean;
  errors: Array<{ code: string; message: string; path?: string; conflicts?: DiffEntry[] | unknown[] }>;
}

export function updateInstalled(options: UpdateOptions): UpdateResult {
  const registry = buildRegistry();
  const lockfile = readLockFile(options.rootDir, { catalogSha256: registry.trust.catalogSha256, signatureKeyId: registry.trust.keyId });
  const requestedKeys = (options.lockKeys ?? Object.keys(lockfile.items))
    .map((value) => value.includes(':') ? value : `component:${value}`);
  if (options.lockKeys) {
    const missing = requestedKeys.filter((key) => !lockfile.items[key]);
    if (missing.length) return { ok: false, dryRun: Boolean(options.dryRun), updated: [], errors: [{ code: 'UIFN_REGISTRY_ARTIFACT_NOT_INSTALLED', message: `Not installed: ${missing.join(', ')}` }] };
  }
  const entries = requestedKeys.map((key) => [key, lockfile.items[key]] as const).filter((pair): pair is readonly [string, NonNullable<typeof pair[1]>] => Boolean(pair[1]));
  if (!entries.length) return { ok: true, dryRun: Boolean(options.dryRun), updated: [], errors: [] };
  const conflicts = diffInstalled(options.rootDir).changed.filter((entry) => requestedKeys.includes(entry.lockKey) && entry.status !== 'registry-update-available' && entry.status !== 'catalog-mismatch');
  if (conflicts.length) return { ok: false, dryRun: Boolean(options.dryRun), updated: [], errors: [{ code: 'UIFN_REGISTRY_DIRTY_CONFLICT', message: 'Update refuses to overwrite modified, missing, or invalid files.', conflicts }] };
  const planned = planUpdate(options.rootDir, entries.map(([, entry]) => entry), registry);
  if (!planned.ok) return { ok: false, dryRun: Boolean(options.dryRun), updated: [], errors: [planned.error] };
  const { rootDir: _rootDir, changes, ...publicPlan } = planned.plan;
  const manifest = publicPlan.files.find(file => file.path === 'package.json' && file.operation === 'update');
  if (manifest?.previousSha256) {
    try {
      const tracking = planPresetManifestTracking(planned.plan.rootDir, manifest.previousSha256, manifest.nextSha256);
      if (tracking?.contents !== undefined) {
        changes.push(tracking);
        publicPlan.files.push({ path: tracking.path, operation: 'update', previousSha256: tracking.expectedSha256, nextSha256: checksumContent(tracking.contents) });
      }
    } catch (cause) {
      const code = cause instanceof Error && 'code' in cause ? String(cause.code) : 'UIFN_PRESET_INVALID_JSON';
      const message = cause instanceof Error ? cause.message : String(cause);
      return { ok: false, dryRun: Boolean(options.dryRun), updated: [], errors: [{ code, message }] };
    }
  }
  if (options.dryRun) return { ok: true, dryRun: true, updated: [], plan: publicPlan, errors: [] };
  const committed = commitTransaction({ rootDir: planned.plan.rootDir, changes }, { faultAfterWrites: options.faultAfterWrites });
  return committed.ok
    ? { ok: true, dryRun: false, updated: planned.plan.resolved, plan: publicPlan, errors: [] }
    : { ok: false, dryRun: false, updated: [], rolledBack: committed.rolledBack, errors: [committed.error!] };
}
