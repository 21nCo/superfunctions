import { defineConfig, type Options } from 'tsup';

const entries: Record<string, string> = {
  index: 'src/index.ts',
  'adapters/aws-ses': 'src/adapters/aws-ses.ts',
  'adapters/apns': 'src/adapters/apns.ts',
  'adapters/fcm': 'src/adapters/fcm.ts',
};

const shared: Options = {
  format: ['cjs', 'esm'],
  splitting: false,
  sourcemap: true,
};

export default defineConfig([
  { ...shared, entry: entries },
  // Built together, one entry's declarations import those of the others, and with them their provider SDKs.
  ...Object.entries(entries).map(([name, path]): Options => ({
    ...shared,
    entry: { [name]: path },
    dts: { only: true },
  })),
]);
