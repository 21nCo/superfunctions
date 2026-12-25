#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = process.cwd();
const holdingRoot = path.join(repoRoot, 'uifn', '.conduct', '.phase-01-experimental-absent');
export const experimentalPackages = ['patterns', 'sf', 'shell', 'shell-svelte', 'design'];

export function runPhase01Verification() {
  mkdirSync(holdingRoot, { recursive: true });

  try {
    for (const packageName of experimentalPackages) {
      const source = path.join(repoRoot, 'uifn', packageName);
      const target = path.join(holdingRoot, packageName);
      if (existsSync(source)) renameSync(source, target);
    }
    const result = spawnSync(process.execPath, ['scripts/verify-uifn-stable.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, UIFN_EXPERIMENTAL_ABSENT: '1' },
      encoding: 'utf8',
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.status ?? 1;
  } finally {
    for (const packageName of [...experimentalPackages].reverse()) {
      const source = path.join(holdingRoot, packageName);
      const target = path.join(repoRoot, 'uifn', packageName);
      if (existsSync(source)) renameSync(source, target);
    }
    rmSync(holdingRoot, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = runPhase01Verification();
}
