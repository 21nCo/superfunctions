import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vitest/config';

const repository = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/');
// The quota tests run on BillFn's source, and the policy tests on SecFn's. They are no dependencies of this package: a
// release would then wait until that exact version is on npm. So the packages that they import come from their sources
// too, for their files only.
const sources = [
  'billfn/core', 'secfn/core', 'secfn/server',
  ...['envelope', 'errors', 'http', 'metrics', 'observability'].map((name) => `packages/${name}`)
];

export const productsFromSource: Plugin = {
  name: 'products-from-source',
  enforce: 'pre',
  resolveId(id, importer = '') {
    const file = importer.replaceAll('\\', '/');
    if (!sources.some((path) => file.startsWith(`${repository}${path}/src/`))) return null;
    const path = id.replace(/^@superfunctions\//, 'packages/').replace(/^@secfn\//, 'secfn/');
    return path !== id && sources.includes(path) ? `${repository}${path}/src/index.ts` : null;
  }
};
