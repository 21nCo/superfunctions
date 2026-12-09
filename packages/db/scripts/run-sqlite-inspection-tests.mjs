import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';

if (!isBuiltin('node:sqlite')) {
  console.log(`Skipping SQLite inspection acceptance tests: node:sqlite is unavailable on ${process.version}`);
} else {
  const testFile = fileURLToPath(new URL('../src/testing/sqlite-inspection.acceptance.test.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--test', '--test-timeout=85000', testFile,
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
