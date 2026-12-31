import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'authfn-svelte-packed-'));

function npm(args, cwd, capture = false) {
  // Under pnpm, npm_execpath names pnpm's CLI, which does not take these npm arguments. Windows cannot
  // start npm.cmd without a shell, so there npm's CLI script next to node.exe runs through Node.
  const execPath = process.env.npm_execpath;
  let cli = execPath && basename(execPath) === 'npm-cli.js' ? execPath : undefined;
  if (!cli && process.platform === 'win32') cli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  return execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    timeout: 180_000,
  });
}

function pack(workspace) {
  const output = npm(['pack', '--workspace', workspace, '--ignore-scripts', '--json', '--pack-destination', scratch], repo, true);
  const packages = JSON.parse(output);
  assert.equal(packages.length, 1, `expected one tarball for ${workspace}`);
  return packages[0];
}

function writeJson(dir, file, value) {
  writeFileSync(join(dir, file), JSON.stringify(value, null, 2));
}

function install(name, dependencies) {
  const dir = join(scratch, name);
  mkdirSync(dir);
  writeJson(dir, 'package.json', { name, private: true, type: 'module', dependencies });
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
  return dir;
}

try {
  // Run with turbo run verify:packed --filter=@authfn/svelte to build the adapter and its dependencies first.
  // Pack the matching workspace peers because those versions can precede npm publication.
  const adapter = pack('authfn/svelte');
  const paths = adapter.files.map(({ path }) => path);
  for (const entry of ['dist/index.js', 'dist/index.d.ts', 'dist/ui/index.js', 'dist/ui/index.d.ts']) {
    assert.ok(paths.includes(entry), `missing from tarball: ${entry}`);
  }
  assert.ok(paths.every((path) => !path.includes('/__tests__/') && !path.startsWith('tests/')));

  const dependencies = {
    [adapter.name]: `file:${join(scratch, adapter.filename)}`,
    typescript: '5.9.3',
  };
  for (const workspace of ['authfn/client', 'authfn/core', 'packages/middleware']) {
    const { name, filename } = pack(workspace);
    dependencies[name] = `file:${join(scratch, filename)}`;
  }

  const root = install('authfn-svelte-root-consumer', { ...dependencies, svelte: '5.0.0' });
  assert.ok(!existsSync(join(root, 'node_modules/@uifn')), 'root-only install brought in UIfn');
  copyFileSync(new URL('./root-consumer.ts', import.meta.url), join(root, 'index.ts'));
  npm(['exec', '--', 'tsc', '--strict', '--module', 'NodeNext', '--target', 'ES2022', 'index.ts'], root);
  execFileSync(process.execPath, ['index.js'], { cwd: root, stdio: 'inherit', timeout: 30_000 });
  console.log('Packed root imports compiled and ran without UIfn');

  const ui = install('authfn-svelte-ui-consumer', {
    ...dependencies,
    svelte: '5.59.2',
    '@sveltejs/kit': '2.70.4',
    '@sveltejs/vite-plugin-svelte': '5.1.1',
    '@uifn/components-svelte': '0.0.33',
    'svelte-check': '4.7.6',
    vite: '6.4.3',
  });
  mkdirSync(join(ui, 'src/routes'), { recursive: true });
  writeJson(ui, 'tsconfig.json', { extends: './.svelte-kit/tsconfig.json', compilerOptions: { strict: true, skipLibCheck: true } });
  writeFileSync(join(ui, 'vite.config.js'), `import { sveltekit } from '@sveltejs/kit/vite';
export default { plugins: [sveltekit()] };
`);
  writeFileSync(join(ui, 'src/app.html'), '<!doctype html><html lang="en"><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>');
  writeFileSync(join(ui, 'src/routes/+page.svelte'), `<script lang="ts">
  import * as authUi from '@authfn/svelte/ui';
</script>
{Object.keys(authUi).length}
`);
  npm(['exec', '--', 'svelte-kit', 'sync'], ui);
  npm(['exec', '--', 'svelte-check', '--tsconfig', './tsconfig.json'], ui);
  npm(['exec', '--', 'vite', 'build'], ui);
  console.log('Packed UI entry compiled in SvelteKit with @uifn/components-svelte@0.0.33');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
