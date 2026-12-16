import { spawnSync } from 'node:child_process';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';

const testFiles = [];
if (nodeModule.isBuiltin('node:sqlite')) {
  testFiles.push('sqlite-inspection.acceptance.test.mjs');
} else {
  console.log(`Skipping SQLite inspection acceptance tests: node:sqlite is unavailable on ${process.version}`);
}
if (nodeModule.registerHooks && nodeModule.stripTypeScriptTypes) {
  testFiles.push('postgres-delete-returning.acceptance.test.mjs');
} else {
  console.log(`Skipping PostgreSQL delete returning acceptance tests: Node module hooks are unavailable on ${process.version}`);
}
if (nodeModule.registerHooks && nodeModule.stripTypeScriptTypes) {
  testFiles.push('related-page.acceptance.test.mjs');
} else {
  console.log(`Skipping offline Memory paging acceptance tests: Node module hooks are unavailable on ${process.version}`);
}

if (testFiles.length > 0) {
  const paths = testFiles.map((file) => fileURLToPath(new URL(`../src/testing/${file}`, import.meta.url)));
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--test', '--test-timeout=85000', ...paths,
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
