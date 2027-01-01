import ownVersions from '../generated/own-versions.json';
import { REGISTRY_CATALOG_PAYLOAD_JSON } from './generated/catalog';
import { fillOwnVersions } from './own-versions';
import {
  validateDependencyGraph,
  validateManifest,
  type RegistryManifest,
  type RegistryValidationIssue,
} from './schema';
import { verifyRegistryCatalogSignature } from './trust';

export interface BuiltRegistry {
  ok: boolean;
  artifacts: RegistryManifest[];
  bySlug: Record<string, RegistryManifest>;
  byLockKey: Record<string, RegistryManifest>;
  dependencyGraph: Record<string, string[]>;
  errors: RegistryValidationIssue[];
  trust: ReturnType<typeof verifyRegistryCatalogSignature>;
}

export interface BuildRegistryOptions {
  catalogOverride?: readonly RegistryManifest[];
  payloadOverride?: string;
}

/**
 * The text whose UTF-8 bytes the verifier checks. JavaScript callers can pass anything: a value that is not a string can
 * give the verifier other bytes than JSON.parse reads, and an unpaired surrogate is replaced when it is encoded.
 */
function signedText(payload: unknown): string {
  if (typeof payload !== 'string') throw new TypeError('payloadOverride must be a string.');
  return Buffer.from(payload, 'utf8').toString('utf8');
}

function readCatalog(payload: string): ReturnType<typeof fillOwnVersions> {
  let catalog: unknown;
  try {
    catalog = JSON.parse(payload);
  } catch {
    return { artifacts: [], errors: [{ code: 'UIFN_REGISTRY_CATALOG_INVALID', field: 'catalog', message: 'The signed catalog contains invalid JSON.' }] };
  }
  return fillOwnVersions(catalog, ownVersions);
}

export function buildRegistry(_rootDir?: string, options: BuildRegistryOptions = {}): BuiltRegistry {
  const payload = signedText('payloadOverride' in options ? options.payloadOverride : REGISTRY_CATALOG_PAYLOAD_JSON);
  const trust = verifyRegistryCatalogSignature(payload);
  // Only verified bytes are parsed, and our own versions are filled in after that.
  const filled = trust.ok ? readCatalog(payload) : { artifacts: [], errors: [] };
  const artifacts = options.catalogOverride && !filled.errors.length ? structuredClone([...options.catalogOverride]) : filled.artifacts;
  const errors = [...filled.errors, ...artifacts.flatMap((manifest) => validateManifest(manifest).errors)];
  errors.push(...validateDependencyGraph(artifacts).errors);
  if (!trust.ok) errors.push({ code: 'UIFN_REGISTRY_SIGNATURE_INVALID', field: 'catalog.signature', message: 'The offline registry catalog signature is invalid.' });
  const bySlug = Object.fromEntries(artifacts.map((manifest) => [manifest.slug, manifest]));
  const byLockKey = Object.fromEntries(artifacts.map((manifest) => [manifest.lockKey, manifest]));
  const dependencyGraph = Object.fromEntries(artifacts.map((manifest) => [manifest.slug, [...manifest.artifactDependencies]]));
  return { ok: errors.length === 0, artifacts, bySlug, byLockKey, dependencyGraph, errors, trust };
}

export function buildExperimentalRegistry(): BuiltRegistry {
  const trust = verifyRegistryCatalogSignature();
  return { ok: trust.ok, artifacts: [], bySlug: {}, byLockKey: {}, dependencyGraph: {}, errors: trust.ok ? [] : [{ code: 'UIFN_REGISTRY_SIGNATURE_INVALID', message: 'The offline registry catalog signature is invalid.' }], trust };
}
