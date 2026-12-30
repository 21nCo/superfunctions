import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error The build script is plain JavaScript without declarations.
import { importedPackages } from '../scripts/declare-generated-props.mjs';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
// Inside the package so the packed copy resolves its dependencies from the workspace.
let workDir = '';
let installed = '';

// A stalled child would block the worker past Vitest's hook timeout, so each one gets its own limit.
const CHILD_TIMEOUT_MS = 120_000;

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
}

beforeAll(() => {
  workDir = mkdtempSync(path.join(packageRoot, '.pack-test-'));
  const staged = path.join(workDir, 'staged');
  mkdirSync(staged);
  for (const file of ['package.json', 'README.md', 'tsconfig.json']) cpSync(path.join(packageRoot, file), path.join(staged, file));
  for (const dir of ['src', 'scripts']) cpSync(path.join(packageRoot, dir), path.join(staged, dir), { recursive: true });
  // The manifest's own build script, as the release pack runs it; npm finds svelte-package in the ancestors' node_modules/.bin.
  run('npm', ['run', 'build'], staged);
  const packDir = path.join(workDir, 'packed');
  mkdirSync(packDir);
  run('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], staged);
  const tarballs = readdirSync(packDir).filter((file) => file.endsWith('.tgz'));
  expect(tarballs).toHaveLength(1);
  const consumer = path.join(workDir, 'consumer');
  installed = path.join(consumer, 'node_modules', '@uifn', 'components-svelte');
  mkdirSync(installed, { recursive: true });
  // Its own package scope, so the package name resolves through node_modules and not to the source package.
  writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ name: 'uifn-composed-pack-consumer', private: true, type: 'module' }));
  run('tar', ['-xzf', path.join(packDir, tarballs[0]!), '-C', installed, '--strip-components=1'], workDir);
}, 300_000);

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('packed @uifn/components-svelte', () => {
  it('resolves the composed entry to the packed files', () => {
    const consumer = path.join(workDir, 'consumer');
    const resolved = run(process.execPath, ['--input-type=module', '-e', "console.log(import.meta.resolve('@uifn/components-svelte/composed'))"], consumer).trim();
    expect(fileURLToPath(resolved)).toBe(path.join(installed, 'dist', 'composed', 'index.js'));
    for (const file of ['index.d.ts', 'items.d.ts', ...['Checkbox', 'Select', 'Combobox', 'FileUpload', 'Menu', 'Dialog', 'RadioGroup', 'Tabs', 'Tooltip'].flatMap((name) => [`${name}.svelte`, `${name}.svelte.d.ts`])]) {
      expect(existsSync(path.join(installed, 'dist', 'composed', file)), file).toBe(true);
    }
    const manifest = JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(['@uifn/components', '@uifn/recipes', '@uifn/svelte']);
    expect(manifest.peerDependencies?.svelte).toBeTruthy();
    const types = readFileSync(path.join(installed, 'dist', 'composed', 'index.d.ts'), 'utf8');
    expect(types).toContain('ComposedSelectProps');
    expect(types).toContain('ComposedItem');
  });

  // The packed copy resolves from the workspace, so a missing dependency would not fail the type checks below.
  it('declares every package its declarations import from', () => {
    const { dependencies, peerDependencies } = JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;
    const files = readdirSync(path.join(installed, 'dist'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.d.ts'));
    const imported = new Set(files.flatMap((file) => importedPackages(readFileSync(path.join(installed, 'dist', file), 'utf8')) as string[]));
    expect([...imported].sort()).toEqual(['@uifn/recipes', '@uifn/svelte', 'svelte']);
    expect(Object.keys({ ...dependencies, ...peerDependencies })).toEqual(expect.arrayContaining([...imported]));
  });

  it('imports and server-renders a composed component from the packed files', async () => {
    const entry = await import(/* @vite-ignore */ pathToFileURL(path.join(installed, 'dist', 'composed', 'index.js')).href) as typeof import('../src/composed/index.js');
    expect(Object.keys(entry).sort()).toEqual(['Checkbox', 'Combobox', 'Dialog', 'FileUpload', 'Menu', 'RadioGroup', 'SegmentGroup', 'Select', 'Switch', 'Tabs', 'Tooltip', 'TooltipLayer']);
    const { render } = await import('svelte/server');
    const { body } = render(entry.Select, { props: { items: [{ value: 'one', label: 'One' }], value: 'one', label: 'Pick' } });
    const trigger = /<button\b[^>]*data-uifn-part="trigger"[^>]*>([\s\S]*?)<\/button>/.exec(body);
    expect(trigger?.[1]?.split(/<[^>]*>/).join('').trim()).toBe('One');
  });

  it('accepts native string styles and omitted recipe props in a packed Svelte consumer', () => {
    const consumer = path.join(workDir, 'consumer', 'string-style');
    mkdirSync(consumer);
    const fixture = 'StringStyle.svelte';
    writeFileSync(path.join(consumer, fixture), `<script lang="ts">
  import { Button } from '@uifn/components-svelte/button';
  import { Dialog } from '@uifn/components-svelte/dialog';
  import { Input } from '@uifn/components-svelte/input';
</script>

<Button.Root type="button" style="width: 40%">Save</Button.Root>
<Dialog.Root><Dialog.Content>Details</Dialog.Content></Dialog.Root>
<Input.Root style={{ width: '20%' }} aria-label="Name" />
`);
    const config = 'tsconfig.string-style.json';
    // A workspace install can hold two copies of svelte's types, which conflict with each other. The declarations
    // themselves are checked by the test that type-checks a consumer below.
    writeFileSync(path.join(consumer, config), JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true, noEmit: true, types: [] },
      files: [fixture],
    }));
    run('npm', ['exec', '--offline', '--', 'svelte-check', '--tsconfig', config], consumer);
  }, CHILD_TIMEOUT_MS);

  it('server-renders a string style from the packed Button with caller declarations last', async () => {
    const { Button } = await import(/* @vite-ignore */ pathToFileURL(path.join(installed, 'dist', 'generated', 'button', 'index.js')).href) as typeof import('../src/generated/button/index.js');
    const { render } = await import('svelte/server');
    const { body } = render(Button.Root, { props: { style: 'width: 40%', styles: { root: { width: 24, opacity: 0.5 } } } });
    expect(body).toContain('style="width:24px;opacity:0.5;width: 40%"');
  });

  // A consumer type-checks against the published declarations, not the package source the workspace resolves. A
  // generated part takes every styled prop as optional and still rejects a value outside its recipe's types.
  it('type-checks a Svelte consumer against the packed declarations', () => {
    const consumer = path.join(workDir, 'consumer');
    const compilerOptions = { target: 'ES2022', strict: true, skipLibCheck: false, noEmit: true, types: [] };
    writeFileSync(path.join(consumer, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...compilerOptions, module: 'ESNext', moduleResolution: 'Bundler' }, include: ['*.svelte'] }));
    // @uifn/svelte's own declarations do not resolve under NodeNext, so this pass skips library checks; Rejected.svelte
    // still fails only if this package's part declarations resolve, since an unresolved one would type variant as any.
    writeFileSync(path.join(consumer, 'tsconfig.nodenext.json'), JSON.stringify({ compilerOptions: { ...compilerOptions, module: 'NodeNext', moduleResolution: 'NodeNext', skipLibCheck: true }, include: ['*.svelte'] }));
    writeFileSync(path.join(consumer, 'Consumer.svelte'), `<script lang="ts">
  import { Button } from '@uifn/components-svelte';
  import { ButtonRoot } from '@uifn/components-svelte/button';
  import { CardContent, CardHeader, CardRoot, CardTitle } from '@uifn/components-svelte/card';
  import { InputRoot } from '@uifn/components-svelte/input';
  let comment = $state('');
</script>

<CardRoot data-surface="review"><CardHeader><CardTitle>Review</CardTitle></CardHeader><CardContent>
  <InputRoot aria-label="Comment" value={comment} oninput={(event: Event) => comment = (event.currentTarget as HTMLInputElement).value} />
  <ButtonRoot type="button" disabled={comment === ''} onclick={() => comment = ''}>Clear</ButtonRoot>
  <ButtonRoot type="button" variant="ghost" size="sm" density="compact" unstyled={false}>Styled</ButtonRoot>
  <Button.Root type="submit">Send</Button.Root>
</CardContent></CardRoot>
`);
    writeFileSync(path.join(consumer, 'Rejected.svelte'), `<script lang="ts">
  import { ButtonRoot } from '@uifn/components-svelte/button';
</script>

<ButtonRoot type="button" variant="not-a-variant">Rejected</ButtonRoot>
`);
    const svelteCheckManifest = fileURLToPath(import.meta.resolve('svelte-check/package.json'));
    const { bin } = JSON.parse(readFileSync(svelteCheckManifest, 'utf8')) as { bin: string };
    // Bundler and NodeNext resolve the declarations' relative imports differently; both must type the parts.
    for (const tsconfig of ['./tsconfig.json', './tsconfig.nodenext.json']) {
      const result = spawnSync(process.execPath, [path.join(path.dirname(svelteCheckManifest), bin), '--workspace', consumer, '--tsconfig', tsconfig, '--output', 'machine'], { cwd: consumer, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
      expect(result.error).toBeUndefined();
      // Errors inside other libraries' declarations are left out: a workspace install can hold two copies of svelte's
      // types, which conflict with each other. Errors in this package's packed declarations and the consumer count.
      const errors = result.stdout.split('\n').filter((line) => / ERROR /.test(line)).filter((line) => {
        const file = / ERROR "([^"]*)"/.exec(line)?.[1] ?? '';
        return !file.includes('node_modules/') || file.includes('node_modules/@uifn/components-svelte/');
      });
      expect(errors.filter((line) => !line.includes('"Rejected.svelte"')), `${tsconfig}\n${result.stdout}`).toEqual([]);
      expect(errors.filter((line) => line.includes('"Rejected.svelte"')).join('\n'), `${tsconfig}\n${result.stdout}`).toContain('not-a-variant');
      expect(result.status).toBe(1);
    }
  }, 240_000);
});
