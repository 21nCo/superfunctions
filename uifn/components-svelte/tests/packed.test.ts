import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
// Inside the package so the packed copy resolves its dependencies from the workspace.
let workDir = '';
let installed = '';

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

beforeAll(() => {
  workDir = mkdtempSync(path.join(packageRoot, '.pack-test-'));
  const staged = path.join(workDir, 'staged');
  mkdirSync(staged);
  for (const file of ['package.json', 'README.md', 'tsconfig.json']) cpSync(path.join(packageRoot, file), path.join(staged, file));
  cpSync(path.join(packageRoot, 'src'), path.join(staged, 'src'), { recursive: true });
  const svelteKitPackage = path.dirname(fileURLToPath(import.meta.resolve('@sveltejs/package/package.json')));
  const cli = path.join(svelteKitPackage, 'src', 'cli.js');
  run(process.execPath, [cli, '-i', 'src', '-o', 'dist', '--tsconfig', './tsconfig.json'], staged);
  const [packed] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', workDir], staged)) as { filename: string }[];
  const consumer = path.join(workDir, 'consumer');
  installed = path.join(consumer, 'node_modules', '@uifn', 'components-svelte');
  mkdirSync(installed, { recursive: true });
  // Its own package scope, so the package name resolves through node_modules and not to the source package.
  writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ name: 'uifn-composed-pack-consumer', private: true, type: 'module' }));
  run('tar', ['-xzf', path.join(workDir, packed.filename), '-C', installed, '--strip-components=1'], workDir);
}, 300_000);

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('packed @uifn/components-svelte', () => {
  it('resolves the composed entry to the packed files', () => {
    const consumer = path.join(workDir, 'consumer');
    const resolved = run(process.execPath, ['--input-type=module', '-e', "console.log(import.meta.resolve('@uifn/components-svelte/composed'))"], consumer).trim();
    expect(fileURLToPath(resolved)).toBe(path.join(installed, 'dist', 'composed', 'index.js'));
    for (const file of ['index.d.ts', 'items.d.ts', ...['Select', 'Combobox', 'Menu', 'Dialog', 'Tabs', 'Tooltip'].flatMap((name) => [`${name}.svelte`, `${name}.svelte.d.ts`])]) {
      expect(existsSync(path.join(installed, 'dist', 'composed', file)), file).toBe(true);
    }
    const types = readFileSync(path.join(installed, 'dist', 'composed', 'index.d.ts'), 'utf8');
    expect(types).toContain('ComposedSelectProps');
    expect(types).toContain('ComposedItem');
  });

  it('imports and server-renders a composed component from the packed files', async () => {
    const entry = await import(/* @vite-ignore */ pathToFileURL(path.join(installed, 'dist', 'composed', 'index.js')).href) as typeof import('../src/composed/index.js');
    expect(Object.keys(entry).sort()).toEqual(['Combobox', 'Dialog', 'Menu', 'Select', 'Tabs', 'Tooltip']);
    const { render } = await import('svelte/server');
    const { body } = render(entry.Select, { props: { items: [{ value: 'one', label: 'One' }], value: 'one', label: 'Pick' } });
    expect(body).toContain('data-uifn-component="select"');
    expect(body).toMatch(/data-uifn-part="trigger"[^>]*>[\s\S]*One/);
  });
});
