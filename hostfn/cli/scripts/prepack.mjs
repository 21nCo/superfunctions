import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sdkName = '@hostfn/cloudflare';
const require = createRequire(import.meta.url);
const installedSdk = require.resolve.paths(sdkName)
  ?.map(directory => join(directory, sdkName))
  .find(directory => existsSync(join(directory, 'package.json')));
const workspaceSdk = fileURLToPath(new URL('../../cloudflare', import.meta.url));

function build(cwd) {
  const args = ['run', 'build', '--workspaces=false'];
  const options = { cwd, stdio: 'inherit' };
  const npmCli = process.env.npm_execpath;
  if (npmCli && basename(npmCli) === 'npm-cli.js') {
    execFileSync(process.execPath, [npmCli, ...args], options);
  } else if (process.platform === 'win32') {
    const bundledNpm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    execFileSync(process.execPath, [bundledNpm, ...args], options);
  } else {
    execFileSync('npm', args, options);
  }
}

// A registry install already contains dist. A workspace link can point to a clean source tree.
if (installedSdk && existsSync(workspaceSdk) && realpathSync(installedSdk) === realpathSync(workspaceSdk)) {
  build(workspaceSdk);
}
build(fileURLToPath(new URL('../', import.meta.url)));
