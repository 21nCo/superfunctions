import { defineConfig, type Options } from 'tsup';

const shared: Options = {
  format: ['cjs', 'esm'],
  dts: true,
  // Keep literal requires visible to a downstream Node bundler or file tracer.
  external: [/^#sendfn-sdk\//, 'sendfn/errors', 'sendfn/adapters/aws-ses'],
  splitting: false,
  sourcemap: true,
};

export default defineConfig([
  { ...shared, entry: { index: 'src/index.ts' } },
  {
    ...shared,
    // Roll up these declarations separately. Sharing chunks with the Node
    // entry would make edge imports resolve server-only optional peers.
    entry: {
      edge: 'src/edge.ts',
      errors: 'src/errors.ts',
      'adapters/aws-ses': 'src/email/aws-ses-adapter.ts',
      'adapters/cloudflare-email': 'src/email/cloudflare-email-adapter.ts',
      'adapters/connected-mailbox': 'src/email/connected-mailbox-adapter.ts',
      'adapters/meta-whatsapp': 'src/whatsapp/meta-cloud-adapter.ts',
      'adapters/apns': 'src/push/apns.ts',
      'adapters/fcm': 'src/push/fcm.ts',
    },
  },
]);
