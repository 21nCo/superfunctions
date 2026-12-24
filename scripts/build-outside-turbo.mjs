// Builds workspace packages with Turbo for a script that a developer can run on its own, and does nothing inside a Turbo task:
//
//   node scripts/build-outside-turbo.mjs --filter=<package>...
//
// Turbo has already built a task's dependencies by the time it runs the task. A second Turbo started there restores them from
// its cache again, which rewrites their dist while other packages' builds are reading it.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

if (process.env.TURBO_HASH) {
  console.log('Turbo has already built the dependencies.');
} else {
  const root = path.join(import.meta.dirname, '..');
  const turbo = path.join(root, 'node_modules/turbo/bin/turbo');
  try {
    execFileSync(process.execPath, [turbo, 'run', 'build', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
  } catch (error) {
    process.exit(error.status || 1);
  }
}
