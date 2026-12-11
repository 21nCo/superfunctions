import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfigFile } from '../src/utils/load-config-file.js';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const provider = { name: 'test-provider' };
const commands = [
  { name: 'providers list', args: ['providers', 'list'], result: { providers: [provider] } },
  { name: 'doctor', args: ['doctor'], result: { ok: true } },
  {
    name: 'test',
    args: ['test', '--provider', provider.name, '--user-id', 'test-user', '--action', 'lookup'],
    result: { ok: true, connectionId: 'test-connection' },
  },
];
const hint = '--config <path> --trust-config';

function withWorkspace(test: (cwd: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'plugfn-config-trust-'));
  try {
    test(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function writeRuntime(cwd: string, name: string) {
  const observer = join(cwd, 'config-ran');
  const cjs = name.endsWith('.cjs');
  if (name.endsWith('.js')) {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'module' }));
  }
  writeFileSync(join(cwd, name), `
    ${cjs ? "const { writeFileSync } = require('node:fs');" : "import { writeFileSync } from 'node:fs';"}
    writeFileSync(${JSON.stringify(observer)}, 'loaded');
    const provider = ${JSON.stringify(provider)};
    ${cjs ? 'module.exports = { plug: {' : 'export const plug = {'}
      config: { baseUrl: 'https://app.example.test', integrations: { [provider.name]: {} } },
      providers: {
        get: (name) => name === provider.name ? provider : undefined,
        list: () => [provider],
      },
      connections: {
        list: async () => [{ id: 'test-connection' }],
        getAuthUrl: async () => 'https://app.example.test/oauth',
      },
      webhooks: { handle: async () => ({ ok: true }) },
      [provider.name]: { lookup: async () => ({ ok: true }) },
    ${cjs ? '} };' : '};'}
  `);
  return observer;
}

describe('workspace config trust in the PlugFn binary', () => {
  let buildDir: string | undefined;

  beforeAll(() => {
    // Build the real bin in an ignored directory that can still resolve the package's dependencies.
    const cacheDir = join(packageDir, '.cache');
    mkdirSync(cacheDir, { recursive: true });
    buildDir = mkdtempSync(join(cacheDir, 'plugfn-cli-test-'));
    copyFileSync(join(packageDir, 'package.json'), join(buildDir, 'package.json'));
    execFileSync(process.execPath, [
      require.resolve('typescript/bin/tsc'), '--project', join(packageDir, 'tsconfig.json'),
      '--outDir', join(buildDir, 'dist'),
    ], { timeout: 20_000 });
  }, 25_000);

  afterAll(() => {
    if (buildDir) {
      rmSync(buildDir, { recursive: true, force: true });
    }
  });

  function runCli(cwd: string, args: string[]) {
    const result = spawnSync(process.execPath, [join(buildDir!, 'dist', 'index.js'), ...args, '--json'], {
      cwd,
      env: { ...process.env, CI: '1', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (result.error) {
      throw result.error;
    }
    return result;
  }

  function expectConfigFailure(run: ReturnType<typeof runCli>, args: string[], message: string) {
    expect(run.status).toBe(1);
    if (args[0] === 'test') {
      expect(JSON.parse(run.stdout)).toMatchObject({
        ok: false,
        error: { code: 'CLI_RUNTIME_LOAD_FAILED', message: expect.stringContaining(message) },
      });
    } else {
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain(message);
    }
  }

  describe.each(commands)('$name', ({ args, result }) => {
    it.each(['ts', 'js', 'mjs', 'cjs'])('runs a %s config only with an explicit path and trust', (extension) => {
      withWorkspace((cwd) => {
        const config = `plugfn.config.${extension}`;
        const observer = writeRuntime(cwd, config);

        for (const flags of [[], ['--trust-config'], ['--config', config]]) {
          const run = runCli(cwd, [...args, ...flags]);
          expectConfigFailure(run, args, hint);
          const output = run.stdout + run.stderr;
          expect(output).toContain(config);
          expect(output).not.toContain('a .json config');
          expect(existsSync(observer)).toBe(false);
        }

        const trusted = runCli(cwd, [...args, '--config', config, '--trust-config']);
        expect(trusted.status, trusted.stderr || trusted.stdout).toBe(0);
        expect(JSON.parse(trusted.stdout)).toMatchObject(result);
        expect(existsSync(observer)).toBe(true);
      });
    }, 25_000);

    it('selects JSON as data even beside an executable config', () => {
      withWorkspace((cwd) => {
        const observer = writeRuntime(cwd, 'plugfn.config.ts');
        for (const file of ['plugfn.config.json', 'selected.json']) {
          writeFileSync(join(cwd, file), JSON.stringify({ config: { baseUrl: 'https://app.example.test' } }));
        }

        for (const trustFlags of [[], ['--trust-config']]) {
          const discovered = runCli(cwd, [...args, ...trustFlags]);
          expectConfigFailure(discovered, args, 'plugfn.config.json was read as JSON data');
          expect(discovered.stdout + discovered.stderr).toContain(hint);

          const explicit = runCli(cwd, [...args, '--config', 'selected.json', ...trustFlags]);
          expectConfigFailure(explicit, args, 'selected.json was read as JSON data');
          expect(explicit.stdout + explicit.stderr).toContain(hint);
          expect(existsSync(observer)).toBe(false);
        }
      });
    }, 25_000);
  });
});

it('returns discovered and explicit JSON data to an injected caller', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'plugfn-config-data-'));
  try {
    const config = { trustConfig: true, config: 'plugfn.config.ts' };
    const path = join(cwd, 'plugfn.config.json');
    const observer = writeRuntime(cwd, 'plugfn.config.ts');
    writeFileSync(path, JSON.stringify(config));

    await expect(loadConfigFile({}, cwd)).resolves.toEqual({ path, config });
    await expect(loadConfigFile({ config: path }, cwd)).resolves.toEqual({ path, config });
    expect(existsSync(observer)).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
