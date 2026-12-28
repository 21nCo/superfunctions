import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('loads the packed HTTP entry through CommonJS and ESM', () => {
  const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
  const temporary = mkdtempSync(join(tmpdir(), 'superfunctions-http-pack-'));
  try {
    const [{ filename }] = JSON.parse(execFileSync('npm', [
      'pack', '--json', '--ignore-scripts', '--workspaces=false', '--pack-destination', temporary,
    ], { cwd: packageRoot, encoding: 'utf8', timeout: 15_000 }));
    const scope = join(temporary, 'node_modules', '@superfunctions');
    const installed = join(scope, 'http');
    mkdirSync(installed, { recursive: true });
    execFileSync('tar', ['-xzf', join(temporary, filename), '--strip-components=1', '-C', installed], {
      timeout: 15_000,
    });
    const require = createRequire(join(packageRoot, 'package.json'));
    const observability = dirname(dirname(require.resolve('@superfunctions/observability')));
    symlinkSync(observability, join(scope, 'observability'), 'junction');

    for (const [mode, load] of [
      ['commonjs', "require('@superfunctions/http')"],
      ['module', "await import('@superfunctions/http')"],
    ]) {
      const type = execFileSync(process.execPath, [
        `--input-type=${mode}`, '-e', `console.log(typeof (${load}).createRouter)`,
      ], { cwd: temporary, encoding: 'utf8', timeout: 15_000 });
      expect(type.trim()).toBe('function');
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}, 65_000);
