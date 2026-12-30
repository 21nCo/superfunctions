import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { detectInstalledLibraries, findConfig, parseInitCalls, readSuperfunctionsField } from '../index.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
let root: string;

function write(file: string, content = ''): string {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sf-project-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('findConfig', () => {
  it('prefers ts, mts, mjs, js, cjs, then json', async () => {
    const files = ['ts', 'mts', 'mjs', 'js', 'cjs', 'json'].map((extension) =>
      write(`superfunctions.config.${extension}`));
    for (const file of files) {
      expect(await findConfig(root)).toEqual({ configPath: file, nested: [] });
      fs.rmSync(file);
    }
    expect(await findConfig(root)).toEqual({ configPath: null, nested: [] });
  });

  it('lists one config for each nested package and skips installed and built files', async () => {
    const configPath = write('superfunctions.config.json');
    const web = write('apps/web/superfunctions.config.mjs');
    write('apps/web/superfunctions.config.json');
    const worker = write('apps/worker/superfunctions.config.js');
    write('node_modules/lib/superfunctions.config.js');
    write('apps/web/node_modules/lib/superfunctions.config.js');
    write('apps/web/dist/superfunctions.config.js');

    expect(await findConfig(root)).toEqual({ configPath, nested: [web, worker] });
    expect(await findConfig(path.join(root, 'apps'))).toEqual({ configPath: null, nested: [web, worker] });
  });
});

describe('readSuperfunctionsField', () => {
  it('returns the whole field, including keys it does not know', () => {
    const superfunctions = { initFunction: 'init', fn: { name: 'example' }, lint: { packs: ['./lint'] }, later: 1 };
    expect(readSuperfunctionsField({ name: 'example', superfunctions })).toEqual(superfunctions);
  });

  it.each([undefined, null, 'text', {}, { superfunctions: null }, { superfunctions: 'text' }, { superfunctions: [] }])(
    'returns undefined for %j', (pkgJson) => {
      expect(readSuperfunctionsField(pkgJson)).toBeUndefined();
    });
});

describe('detectInstalledLibraries', () => {
  it('lists libraries, not the packages the CLI itself installs', () => {
    for (const name of ['cli', 'db', 'project', 'example']) {
      write(`node_modules/@superfunctions/${name}/package.json`, '{"version":"1.0.0"}');
    }
    expect(detectInstalledLibraries(root).map(({ name }) => name)).toEqual(['@superfunctions/example']);
  });
});

describe('parseInitCalls', () => {
  it('returns the parsed calls when typescript is installed', async () => {
    const file = write('src/auth.ts', "createExample({ namespace: 'example' });");
    expect(await parseInitCalls(file, { createExample: 'example' })).toMatchObject({
      status: 'parsed',
      inits: [{ packageName: 'example', config: { namespace: 'example' } }],
    });
  });

  it('skips a config with a cyclic value, with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = write('src/auth.ts', 'const a = b; const b = { a }; createExample({ a });');
    try {
      expect(await parseInitCalls(file, { createExample: 'example' })).toEqual({ status: 'parsed', inits: [] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not extract config from createExample call'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('the built package without typescript or jiti', () => {
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  let project: string;

  beforeAll(() => {
    project = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sf-project-built-'));
    const installed = path.join(project, 'node_modules/@superfunctions/project');
    execFileSync(process.execPath, [tsc, '-p', packageRoot, '--outDir', path.join(installed, 'dist')]);
    fs.copyFileSync(path.join(packageRoot, 'package.json'), path.join(installed, 'package.json'));
    const glob = createRequire(import.meta.url).resolve('glob/package.json');
    fs.symlinkSync(path.dirname(glob), path.join(project, 'node_modules/glob'), 'junction');
    fs.writeFileSync(path.join(project, 'auth.ts'), "createExample({ namespace: 'example' });");
  }, 60_000);

  afterAll(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  /** Runs in a plain Node process, so the package's own `exports` and Node's resolver are used. */
  function run(source: string): unknown {
    const script = path.join(project, 'run.mjs');
    fs.writeFileSync(script, source);
    return JSON.parse(execFileSync(process.execPath, [script], { cwd: project, encoding: 'utf8' }));
  }

  it.each(['@superfunctions/project', '@superfunctions/project/source'])(
    'parseInitCalls from %s returns typescript-unavailable', (entry) => {
      expect(run(`
        import { parseInitCalls } from '${entry}';
        const { status, cause } = await parseInitCalls('auth.ts', { createExample: 'example' });
        console.log(JSON.stringify({ status, code: cause.code }));
      `)).toEqual({ status: 'typescript-unavailable', code: 'ERR_MODULE_NOT_FOUND' });
    });

  it('type-checks a consumer of the root entry, declarations included', () => {
    const consumer = path.join(project, 'consumer.mts');
    fs.writeFileSync(consumer, `
      import { loadConfig, parseInitCalls, type InitCallsResult } from '@superfunctions/project';
      export const config = loadConfig('superfunctions.config.json');
      export const result: Promise<InitCallsResult> = parseInitCalls('auth.ts', {});
    `);
    const options = ['--noEmit', '--strict', '--skipLibCheck', 'false', '--module', 'nodenext', '--target', 'es2022'];
    const { status, stdout } = spawnSync(process.execPath, [tsc, ...options, consumer], { cwd: project, encoding: 'utf8' });
    expect({ status, stdout }).toEqual({ status: 0, stdout: '' });
  }, 60_000);

  it('installs next to TypeScript 7, which has no compiler API', () => {
    const consumer = path.join(root, 'consumer');
    // Local stand-ins, so npm resolves the real tarball and its peers without a network.
    const link = (name: string, version: string) => {
      write(`${name}/package.json`, JSON.stringify({ name, version, exports: './index.cjs' }));
      write(`${name}/index.cjs`, `exports.version = '${version}'; exports.glob = async () => [];`);
      return `file:../${name}`;
    };
    const npm = (args: string[], cwd: string) => {
      const options = { cwd, encoding: 'utf8', stdio: 'pipe' } as const;
      const npmCli = process.env.npm_execpath;
      if (npmCli && path.isAbsolute(npmCli) && path.basename(npmCli) === 'npm-cli.js') {
        return execFileSync(process.execPath, [npmCli, ...args], options);
      }
      if (process.platform === 'win32') {
        const bundledCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
        return execFileSync(process.execPath, [bundledCli, ...args], options);
      }
      return execFileSync('npm', args, options);
    };
    const tarball = npm(['pack', '--silent', '--pack-destination', root], path.join(project, 'node_modules/@superfunctions/project')).trim();
    write('consumer/package.json', JSON.stringify({
      private: true,
      dependencies: {
        '@superfunctions/project': `file:../${tarball}`,
        glob: link('glob', '10.5.0'),
        json5: link('json5', '2.2.3'),
        minimatch: link('minimatch', '9.0.9'),
        typescript: link('typescript', '7.1.2'),
        yaml: link('yaml', '2.8.3'),
      },
    }));
    write('consumer/superfunctions.config.json', '{}');
    write('consumer/run.mjs', `
      import { loadConfigModule, parseInitCalls } from '@superfunctions/project';
      const { value } = await loadConfigModule('superfunctions.config.json');
      const { status, cause } = await parseInitCalls('auth.ts', {});
      console.log(JSON.stringify({ value, status, cause: cause.message }));
    `);
    npm(['install', '--offline', '--no-audit', '--no-fund', '--cache', path.join(root, 'cache')], consumer);
    expect(JSON.parse(execFileSync(process.execPath, ['run.mjs'], { cwd: consumer, encoding: 'utf8' }))).toEqual({
      value: {},
      status: 'typescript-unavailable',
      cause: expect.stringContaining('typescript 7.1.2 has no compiler API'),
    });
  }, 60_000);

  it('loadSource returns typescript-unavailable', () => {
    expect(run(`
      import { loadSource } from '@superfunctions/project/source';
      console.log(JSON.stringify({ status: (await loadSource()).status }));
    `)).toEqual({ status: 'typescript-unavailable' });
  });

  it.each([
    ['json', '{"adapter":{"type":"kysely"}}'],
    ['mjs', "export default { adapter: { type: 'kysely' } };"],
  ])('still loads a .%s config', (extension, source) => {
    const file = `superfunctions.config.${extension}`;
    fs.writeFileSync(path.join(project, file), source);
    const config = { adapter: { type: 'kysely' } };
    expect(run(`
      import { loadConfig, loadConfigModule } from '@superfunctions/project';
      console.log(JSON.stringify([await loadConfig('${file}'), (await loadConfigModule('${file}')).value]));
    `)).toEqual([config, config]);
  });
});
