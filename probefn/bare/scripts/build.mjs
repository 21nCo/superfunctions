// Bundles the ProbeFn CLI and MCP server into dist/bin.js. The ten private @probefn workspaces are compiled from
// their TypeScript sources into the one file, so the published package needs none of them on npm. Third-party
// dependencies stay external: they are this package's own dependencies and npm installs them.
import { chmod, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const packageDir = path.resolve(import.meta.dirname, '..');
const probefnDir = path.resolve(packageDir, '..');
const manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));

const workspaces = {
  '@probefn/analyzers': 'packages/analyzers',
  '@probefn/browser-runner': 'packages/browser-runner',
  '@probefn/contracts': 'packages/contracts',
  '@probefn/core': 'packages/core',
  '@probefn/dev-server': 'packages/dev-server',
  '@probefn/mcp-server': 'packages/mcp-server',
  '@probefn/session-reporter': 'packages/session-reporter',
  '@probefn/storage': 'packages/storage',
  '@probefn/visual-baselines': 'packages/visual-baselines',
};

const bundled = { name: 'probefn-workspaces', setup(b) {
  b.onResolve({ filter: /^@probefn\// }, args => {
    // A subpath export such as @probefn/contracts/config is the file of that name under the package's src.
    const [scope, name, ...subpath] = args.path.split('/');
    const dir = workspaces[`${scope}/${name}`];
    if (!dir) return { errors: [{ text: `${args.path} is not a bundled ProbeFn workspace` }] };
    return { path: path.join(probefnDir, dir, 'src', `${subpath.length ? subpath.join('/') : 'index'}.ts`) };
  });
} };

// The CLI and the MCP server run themselves when their file is the process entry point. In the bundle every module is
// the one entry file, so both checks would be true and run the commands a second time next to bin.ts; bin.ts is the
// one entry point, so those two checks are replaced with false.
const entryChecks = {
  'packages/mcp-server/src/index.ts': /process\.argv\[1\] && process\.argv\[1\] === fileURLToPath\(import\.meta\.url\)/,
  'apps/cli/src/index.ts': /process\.argv\[1\] !== undefined\s*&& path\.resolve\(process\.argv\[1\]\) === fileURLToPath\(import\.meta\.url\)/,
};
const withoutSelfRun = { name: 'probefn-no-self-run', setup(b) {
  for (const [file, check] of Object.entries(entryChecks)) {
    b.onLoad({ filter: new RegExp(`${file.replaceAll('/', '[\\\\/]')}$`) }, async args => {
      const source = await readFile(args.path, 'utf8');
      if (!check.test(source)) return { errors: [{ text: `${file}: the entry point check changed; update scripts/build.mjs` }] };
      return { contents: source.replace(check, 'false'), loader: 'ts' };
    });
  }
} };

await rm(path.join(packageDir, 'dist'), { recursive: true, force: true });
await build({
  entryPoints: [path.join(probefnDir, 'apps/cli/src/bin.ts')],
  outfile: path.join(packageDir, 'dist/bin.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // The imports of everything this package declares as a dependency (and their subpaths) stay as imports.
  external: Object.keys(manifest.dependencies).flatMap(name => [name, `${name}/*`]),
  plugins: [bundled, withoutSelfRun],
  logLevel: 'warning',
});
await chmod(path.join(packageDir, 'dist/bin.js'), 0o755);
