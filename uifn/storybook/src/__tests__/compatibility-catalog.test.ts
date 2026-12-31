import { expect, it, vi } from 'vitest';
import { buildCompatibilityPanel } from '../panel';

vi.mock('@uifn/registry', () => ({
  buildRegistry: () => ({
    ok: false,
    bySlug: {},
    errors: [{ code: 'UIFN_REGISTRY_CATALOG_INVALID', message: 'The signed catalog contains invalid JSON.' }],
  }),
}));

it('reports why compatibility metadata is unavailable when the catalog is invalid', () => {
  expect(() => buildCompatibilityPanel({ slug: 'button', repoRoot: '.' }))
    .toThrow('UIFN_REGISTRY_CATALOG_INVALID: The signed catalog contains invalid JSON.');
});
