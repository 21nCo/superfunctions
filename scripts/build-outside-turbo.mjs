// Builds a package's dependencies for a build script that a developer can run on its own, and does nothing inside a Turbo task:
//
//   node scripts/build-outside-turbo.mjs --filter=<package>...
//
// Turbo has already built a package's dependencies by the time it builds the package. A second Turbo started there restores them from
// its cache again, which rewrites their dist while other packages' builds are reading it.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

if (process.env.TURBO_HASH) {
  console.log('Turbo has already built the dependencies.');
} else {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const turbo = path.join(root, 'node_modules/turbo/bin/turbo');
  try {
    execFileSync(process.execPath, [turbo, 'run', 'build', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
  } catch (error) {
    process.exit(error.status || 1);
  }
}
