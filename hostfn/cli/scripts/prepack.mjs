import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sdkName = '@hostfn/cloudflare';
const require = createRequire(import.meta.url);
const installedSdk = require.resolve.paths(sdkName)
  ?.map(directory => join(directory, sdkName))
  .find(directory => existsSync(join(directory, 'package.json')));
const workspaceSdk = fileURLToPath(new URL('../../cloudflare', import.meta.url));

function build(cwd) {
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'build', '--workspaces=false'], {
    cwd,
    stdio: 'inherit',
  });
}

// A registry install already contains dist. A workspace link can point to a clean source tree.
if (installedSdk && existsSync(workspaceSdk) && realpathSync(installedSdk) === realpathSync(workspaceSdk)) {
  build(workspaceSdk);
}
build(fileURLToPath(new URL('../', import.meta.url)));
