import semver from 'semver';
import { REGISTRY_CATALOG_SCHEMA_VERSION, type RegistryCatalogPayload, type RegistryManifest, type RegistryValidationIssue } from './schema';

/** Our packages whose versions are not signed. The catalog signs their names and relationships. */
export const OWN_PACKAGES: readonly string[] = ['@uifn/components', '@uifn/recipes', '@uifn/react', '@uifn/svelte', '@uifn/solid'];

// semver.parse also reads "v1.0.0" and surrounding spaces, so compare with the normal form.
function isExactVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = semver.parse(value);
  return parsed !== null && value === [parsed.version, parsed.build.join('.')].filter(Boolean).join('+');
}

/**
 * Fills our package versions from own-versions.json into the artifacts of a catalog whose signature was verified.
 * The unsigned file can only choose an exact version for the five fixed names. Any other shape of either file is
 * refused, and then no artifact is returned.
 */
export function fillOwnVersions(catalog: unknown, ownVersions: unknown): { artifacts: RegistryManifest[]; errors: RegistryValidationIssue[] } {
  const errors: RegistryValidationIssue[] = [];
  const refuse = (field: string, message: string, manifest?: string) => errors.push({ code: 'UIFN_REGISTRY_CATALOG_INVALID', manifest, field, message });

  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || !('artifacts' in catalog) || !Array.isArray(catalog.artifacts)) {
    refuse('catalog.artifacts', 'The signed catalog must be an object with an artifacts array.');
    return { artifacts: [], errors };
  }
  if (!('schemaVersion' in catalog) || catalog.schemaVersion !== REGISTRY_CATALOG_SCHEMA_VERSION) {
    refuse('catalog.schemaVersion', `The signed catalog schemaVersion must be ${REGISTRY_CATALOG_SCHEMA_VERSION}.`);
    return { artifacts: [], errors };
  }
  const signedArtifacts = (catalog as RegistryCatalogPayload).artifacts;

  const versions = new Map<string, unknown>(ownVersions && typeof ownVersions === 'object' ? Object.entries(ownVersions) : []);
  for (const name of OWN_PACKAGES) {
    if (!versions.has(name)) refuse('ownVersions', `own-versions.json has no version for ${name}.`);
    else if (!isExactVersion(versions.get(name))) refuse('ownVersions', `own-versions.json needs an exact semver version for ${name}.`);
  }
  for (const name of versions.keys()) if (!OWN_PACKAGES.includes(name)) refuse('ownVersions', `own-versions.json names an unexpected package: ${name}.`);

  if (Object.hasOwn(catalog, 'generatorSha256')) refuse('generatorSha256', 'The signed catalog must not record a generator fingerprint.');
  for (const artifact of signedArtifacts) {
    if (Object.hasOwn(artifact, 'generatorSha256') || Object.hasOwn(artifact.provenance, 'generatorSha256')) refuse('generatorSha256', 'The signed catalog must not record a generator fingerprint.', artifact.lockKey);
    for (const [framework, { dependencies }] of Object.entries(artifact.frameworks)) {
      for (const dependency of dependencies) {
        const field = `frameworks.${framework}.dependencies`;
        if (!OWN_PACKAGES.includes(dependency.name)) {
          if (typeof dependency.version !== 'string' || !dependency.version) refuse(field, `The signed catalog has no version for ${dependency.name}.`, artifact.lockKey);
        } else if (Object.hasOwn(dependency, 'version')) refuse(field, `The signed catalog must not record a version for ${dependency.name}.`, artifact.lockKey);
      }
    }
  }
  if (errors.length) return { artifacts: [], errors };

  const artifacts = structuredClone(signedArtifacts) as RegistryManifest[];
  for (const { frameworks } of artifacts) {
    for (const target of Object.values(frameworks)) {
      target.dependencies = target.dependencies.map(({ name, version, relationship }) => ({ name, version: (versions.get(name) as string | undefined) ?? version, relationship }));
    }
  }
  return { artifacts, errors };
}
