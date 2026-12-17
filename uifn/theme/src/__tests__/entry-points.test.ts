import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import manifest from '../../package.json';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const parserPackage = /(?:^|[/\\])(?:css-tree|mdn-data)(?:[/\\]|$)/;

it('keeps the CSS parser out of the CommonJS root', async () => {
  const result = await build({
    absWorkingDir: packageRoot,
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    external: ['@uifn/tokens', 'css-tree'],
    metafile: true,
    write: false,
  });
  const imports = Object.values(result.metafile.outputs).flatMap((file) => file.imports);
  expect(imports.map(({ path }) => path).filter((path) => parserPackage.test(path))).toEqual([]);
});

it('keeps the CSS parser out of a browser bundle using the theme root', async () => {
  const result = await build({
    absWorkingDir: packageRoot,
    tsconfig: 'tsconfig.json',
    stdin: {
      contents: 'import { getTheme, themeToVars } from "./src/index.ts"; window.themeVars = themeToVars(getTheme("uifn-light"));',
      resolveDir: packageRoot,
    },
    bundle: true,
    platform: 'browser',
    metafile: true,
    write: false,
  });
  expect(Object.keys(result.metafile.inputs).filter((path) => parserPackage.test(path))).toEqual([]);
  expect(manifest.exports['./palette']).toEqual({
    types: './dist/palette.d.ts', import: './dist/palette.mjs', require: './dist/palette.js',
  });
});
