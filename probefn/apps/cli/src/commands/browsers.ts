import { spawn } from 'node:child_process';
import { resolvePlaywrightCli } from '@probefn/browser-runner';
import { createProbefnError } from '@probefn/contracts';

const SUPPORTED_BROWSERS = ['chromium', 'firefox', 'webkit'];
// Installer options passed through to Playwright: --with-deps installs the system libraries a CI runner or container needs.
const INSTALLER_FLAGS = ['--with-deps', '--dry-run'];

/**
 * `probefn browsers install [browser...]`: runs the installer of the Playwright that the browser runner resolves, so the
 * browser revision downloaded is the one ProbeFn launches (a project's own, different Playwright would fetch another).
 * Returns the installer's exit code.
 */
export async function runBrowsersCommand(args: string[]): Promise<number> {
  if (args[0] !== 'install') {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: 'Usage: probefn browsers install [--with-deps] [--dry-run] [chromium|firefox|webkit]',
      retryable: false,
    });
  }
  // The installer prints text; the global --json option is accepted and has no other effect here.
  const rest = args.slice(1).filter(arg => arg !== '--json');
  const flags = rest.filter(arg => INSTALLER_FLAGS.includes(arg));
  const browsers = rest.filter(arg => !INSTALLER_FLAGS.includes(arg));
  const unknownOption = browsers.find(arg => arg.startsWith('-'));
  if (unknownOption !== undefined) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown option ${unknownOption}. Supported options: ${INSTALLER_FLAGS.join(', ')}.`,
      retryable: false,
    });
  }
  const unknown = browsers.find(browser => !SUPPORTED_BROWSERS.includes(browser));
  if (unknown !== undefined) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown browser ${unknown}. Use one of: ${SUPPORTED_BROWSERS.join(', ')}.`,
      retryable: false,
    });
  }
  const playwrightCli = resolvePlaywrightCli();
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, [playwrightCli, 'install', ...flags, ...(browsers.length > 0 ? browsers : ['chromium'])], {
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
}
