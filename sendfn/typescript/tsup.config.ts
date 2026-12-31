import { defineConfig, type Options } from 'tsup';

const adapterEntries = {
  'adapters/aws-ses': 'src/email/aws-ses-adapter.ts',
  'adapters/cloudflare-email': 'src/email/cloudflare-email-adapter.ts',
  'adapters/connected-mailbox': 'src/email/connected-mailbox-adapter.ts',
  'adapters/meta-whatsapp': 'src/whatsapp/meta-cloud-adapter.ts',
  'adapters/apns': 'src/push/apns.ts',
  'adapters/fcm': 'src/push/fcm.ts',
};
const edgeEntry = { edge: 'src/edge.ts' };
const authFnEntry = { authfn: 'src/authfn.ts' };
const internalEntry = { internal: 'src/internal.ts' };

const shared: Options = {
  format: ['cjs', 'esm'],
  splitting: false,
  sourcemap: true,
};

const declarations: Options = {
  ...shared,
  dts: { only: true },
  external: [/^#sendfn-sdk\//, 'sendfn/errors', 'sendfn/adapters/aws-ses'],
};

function relativePackageImports(prefix: './' | '../'): NonNullable<Options['esbuildPlugins']>[number] {
  return {
    name: 'relative-package-imports',
    setup(build) {
      const esm = build.initialOptions.format === 'esm';
      // Both module formats use the same runtime error constructors.
      build.onResolve({ filter: /^sendfn\/errors$/ }, () => ({
        path: prefix + 'errors.js',
        external: true,
      }));
      build.onResolve({ filter: /^sendfn\/adapters\/aws-ses$/ }, () => ({
        path: prefix + (esm ? 'adapters/aws-ses.mjs' : 'adapters/aws-ses.js'),
        external: true,
      }));
      // Ship the CommonJS loaders as source so downstream bundlers see each literal require.
      build.onResolve({ filter: /^#sendfn-sdk\// }, ({ path }) => ({
        path: `${prefix}../src/utils/provider-sdks/${path.slice('#sendfn-sdk/'.length)}.cjs`,
        external: true,
      }));
    },
  };
}

export default defineConfig([
  {
    ...shared,
    entry: { index: 'src/index.ts', ...edgeEntry, ...authFnEntry, ...internalEntry },
    esbuildPlugins: [relativePackageImports('./')],
  },
  { ...shared, entry: adapterEntries, esbuildPlugins: [relativePackageImports('../')] },
  // Keeping Node and edge declarations separate keeps server-only peer types out of edge imports.
  { ...declarations, entry: { index: 'src/index.ts' } },
  { ...declarations, entry: { ...edgeEntry, ...adapterEntries } },
  { ...declarations, entry: internalEntry },
  // Separate, so no declaration that another entry shares mentions AuthFn.
  { ...declarations, entry: authFnEntry },
  { ...shared, entry: { errors: 'src/errors.ts' }, format: ['cjs'], dts: true },
]);
