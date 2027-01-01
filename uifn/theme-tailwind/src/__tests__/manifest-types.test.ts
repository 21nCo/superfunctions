import { expect, it } from 'vitest';
import { createUtilityManifest, type VersionedUtilityManifest } from '../index';

it('exposes the producer as a read-only manifest', () => {
  const manifest: VersionedUtilityManifest = createUtilityManifest();
  expect(manifest.manifestVersion).toBe(1);
  expect(manifest.utilities.color.accent?.[0].cssVariable).toMatch(/^--uifn-/);
});

function verifyReadOnly(manifest: VersionedUtilityManifest) {
  // @ts-expect-error Manifest metadata is read-only.
  manifest.themeName = 'other';
  // @ts-expect-error Utility groups cannot be replaced.
  manifest.utilities.fontSize = [];
  // @ts-expect-error Utility entries cannot be removed.
  manifest.utilities.color.accent?.pop();
  // @ts-expect-error An entry's fields cannot be reassigned.
  manifest.utilities.fontSize[0].value = '0px';
  // @ts-expect-error Prefix lists cannot be mutated.
  manifest.utilities.fontSize[0].prefixes.push('other-');
}
void verifyReadOnly;

function verifyColorLookups(manifest: VersionedUtilityManifest, role: string) {
  // @ts-expect-error A color role may be absent.
  manifest.utilities.color[role].length;
  // @ts-expect-error A prefix list may be absent.
  manifest.colorRolePrefixes[role].length;
}
void verifyColorLookups;
