// Builds a package's dependencies for a build script that a developer can run on its own, and does nothing inside a Turbo task:
//
//   node scripts/build-outside-turbo.mjs --filter=<package>...
//
// Turbo has already built a package's dependencies by the time it builds the package. A second Turbo started there restores them from
// its cache again, which rewrites their dist while other packages' builds are reading it.
//
// A release installs only the package it publishes, in the package's own folder and without the repository root. npm has then installed
// the published dependencies, already built, and there is no Turbo to run. The package's script runs in that folder.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const turbo = path.join(root, 'node_modules/turbo/bin/turbo');

if (process.env.TURBO_HASH) {
  console.log('Turbo has already built the dependencies.');
} else if (!existsSync(path.join(root, 'node_modules')) && existsSync(path.resolve('node_modules'))) {
  console.log('This package is installed on its own, with its dependencies already built.');
} else {
  try {
    execFileSync(process.execPath, [turbo, 'run', 'build', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
  } catch (error) {
    process.exit(error.status || 1);
  }
}
