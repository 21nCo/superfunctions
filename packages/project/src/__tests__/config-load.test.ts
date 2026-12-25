import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { detectInstalledLibraries, findConfig, readSuperfunctionsField } from '../index.js';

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
    const { parseInitCalls } = await import('../index.js');
    const file = write('src/auth.ts', "createExample({ namespace: 'example' });");
    expect(await parseInitCalls(file, { createExample: 'example' })).toMatchObject({
      status: 'parsed',
      inits: [{ packageName: 'example', config: { namespace: 'example' } }],
    });
  });

  describe('without typescript', () => {
    beforeEach(() => {
      vi.resetModules();
      vi.doMock('typescript', () => {
        throw new Error("Cannot find package 'typescript'");
      });
    });

    afterEach(() => {
      vi.doUnmock('typescript');
      vi.resetModules();
    });

    it('returns typescript-unavailable', async () => {
      const { parseInitCalls } = await import('../index.js');
      const file = write('src/auth.ts', "createExample({ namespace: 'example' });");
      expect(await parseInitCalls(file, { createExample: 'example' })).toMatchObject({
        status: 'typescript-unavailable',
      });
    });

    it.each([
      ['json', '{"adapter":{"type":"kysely"}}'],
      ['mjs', "export default { adapter: { type: 'kysely' } };"],
    ])('still loads a .%s config', async (extension, source) => {
      const { loadConfig, loadConfigModule } = await import('../index.js');
      const file = write(`superfunctions.config.${extension}`, source);
      const config = { adapter: { type: 'kysely' } };
      expect(await loadConfig(file)).toEqual(config);
      expect((await loadConfigModule(file)).value).toEqual(config);
    });
  });
});
