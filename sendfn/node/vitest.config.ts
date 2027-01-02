import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const sendfnSource = (path: string) => source(`../typescript/src/${path}`);

// The tests read the source of `sendfn` and of the workspace packages it loads, so they run without a build.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^#sendfn-sdk\/(.+)$/, replacement: sendfnSource('utils/provider-sdks/$1.cjs') },
      { find: /^sendfn$/, replacement: sendfnSource('index.ts') },
      { find: /^sendfn\/(errors|internal)$/, replacement: sendfnSource('$1.ts') },
      { find: /^sendfn\/adapters\/aws-ses$/, replacement: sendfnSource('email/aws-ses-adapter.ts') },
      { find: /^sendfn\/adapters\/(apns|fcm)$/, replacement: sendfnSource('push/$1.ts') },
      {
        find: /^@superfunctions\/(delivery|observability)$/,
        replacement: source('../../packages/$1/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Published packages that load `@superfunctions/observability`, which the alias reaches only when inlined.
    server: { deps: { inline: [/@superfunctions\/(db|http)\//] } },
  },
});
