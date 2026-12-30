import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import ownVersions from '../../generated/own-versions.json';
import { REGISTRY_CATALOG_PAYLOAD } from '../generated/catalog';
import { fillOwnVersions } from '../own-versions';
import { inferFrameworkDependencies } from '../plan';
import { REQUIRED_FRAMEWORKS } from '../schema';

describe('source dependency inference', () => {
  const { artifacts } = fillOwnVersions(REGISTRY_CATALOG_PAYLOAD, ownVersions);

  it.each(REQUIRED_FRAMEWORKS)('includes direct recipe imports for %s templates', (framework) => {
    const recipesPackage = JSON.parse(readFileSync(new URL('../../../recipes/package.json', import.meta.url), 'utf8'));
    const recipesDependency = {
      name: '@uifn/recipes',
      version: recipesPackage.version,
      relationship: 'runtime',
    };
    const manifest = structuredClone(artifacts[0]);
    expect(inferFrameworkDependencies(manifest, framework)).toContainEqual(recipesDependency);

    const target = manifest.frameworks[framework];
    target.dependencies = target.dependencies.filter(({ name }) => name !== '@uifn/recipes');
    expect(inferFrameworkDependencies(manifest, framework)).toContainEqual(recipesDependency);
  });

  it.each(REQUIRED_FRAMEWORKS)('pins %s source installs and styled packages to the current adapter version', (framework) => {
    const adapterPackage = JSON.parse(readFileSync(new URL(`../../../${framework}/package.json`, import.meta.url), 'utf8'));
    const componentsPackage = JSON.parse(readFileSync(new URL(`../../../components-${framework}/package.json`, import.meta.url), 'utf8'));
    const manifest = artifacts[0];
    const generatedDependency = manifest.frameworks[framework].dependencies.find((dependency) => dependency.name === `@uifn/${framework}`);

    expect(generatedDependency?.version).toBe(adapterPackage.version);
    expect(componentsPackage.dependencies[`@uifn/${framework}`]).toBe(adapterPackage.version);
  });
});
