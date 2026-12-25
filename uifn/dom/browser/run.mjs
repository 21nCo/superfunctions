// Runs the Playwright suite with the given arguments. A run of one whole desktop engine, which is
// how CI calls it, also runs the navigation cases in that engine's mobile project.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const args = process.argv.slice(2);

function run(extra, env) {
  const { status, error } = spawnSync(process.execPath, [cli, 'test', '--config', 'playwright.config.ts', ...extra], {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (error) throw error;
  return status ?? 1;
}

let status = run(args);
const engine = args.length === 1 ? /^--project=(chromium|webkit)$/.exec(args[0])?.[1] : undefined;
if (engine) {
  // Also after a desktop failure, so one run reports both. Its results go into their own folder.
  status = run(['navigation-primitives', `--project=mobile-${engine}`], { UIFN_BROWSER_OUTPUT_SUBDIR: 'mobile' }) || status;
}
process.exit(status);
