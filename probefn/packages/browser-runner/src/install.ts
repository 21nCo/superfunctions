import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * The Playwright CLI script of the Playwright this package launches browsers with. Installing a browser with this
 * script downloads the revision the runner expects, whichever other Playwright a project has.
 */
export function resolvePlaywrightCli(): string {
  const manifest = createRequire(import.meta.url).resolve('playwright/package.json');
  return path.join(path.dirname(manifest), 'cli.js');
}
