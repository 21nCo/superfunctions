#!/usr/bin/env node

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';
import { build as buildWithTsup } from 'tsup';
import ts from 'typescript';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputRoot = path.join(packageRoot, 'dist');
const primitiveBarrel = './src/primitives/index.ts';

function primitiveMetadata() {
  const catalogPath = path.resolve(packageRoot, '..', 'catalog', 'generated', 'catalog.json');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  return catalog.primitives.map((primitive) => {
    const interactive = primitive.implementationKind === 'interactive-controller';
    return {
      id: primitive.id,
      input: primitive.name === 'HoverCard'
        ? 'CreateHoverCardProps'
        : `${primitive.name}Props`,
      runtime: interactive
        ? `create${primitive.name}Controller`
        : `${primitive.name}Contract`,
      secondaryType: interactive
        ? `${primitive.name}Controller`
        : `${primitive.name}ContractParts`,
    };
  });
}

const MENU_ITEM_SELECT = { runtime: ['createMenuItemSelectHandlers'], types: ['MenuItemSelectEvent', 'MenuItemSelectHandlers'] };

/** Helpers a primitive's own entry exports beside its runtime, for adapters that import only that entry. */
const PRIMITIVE_ENTRY_EXTRAS = Object.freeze({
  button: { runtime: [], types: ['ButtonLinkProps'] },
  'context-menu': MENU_ITEM_SELECT,
  field: { runtime: ['getFieldControlBinding', 'resolveFieldControlInputs'], types: ['FieldControlBinding', 'FieldControlInputs', 'ResolvedFieldControlInputs'] },
  menu: MENU_ITEM_SELECT,
  menubar: MENU_ITEM_SELECT,
});

// The runtime contains common helpers, overlay policy and the selection controller, separate from primitive implementations.
// Leave star-exported algorithms in the bundle so esbuild can resolve and prune the algorithms barrel.
const sharedRuntime = {
  errors: 'src/errors.ts',
  controller: 'src/controller.ts',
  environment: 'src/environment.ts',
  parts: 'src/parts.ts',
  immutable: 'src/internal/runtime/immutable.ts',
  controlled: 'src/internal/runtime/controlled.ts',
  focus: 'src/internal/runtime/focus.ts',
  scope: 'src/internal/runtime/scope.ts',
  service: 'src/internal/runtime/service.ts',
  'state-channel': 'src/internal/runtime/state-channel.ts',
  overlay: 'src/primitives/overlay.ts',
  'static-contract': 'src/primitives/static-contract.ts',
  'selection-control': 'src/primitives/selection-control.ts',
};

const sharedPublicEntries = {
  errors: './primitive-runtime/errors.mjs',
  controller: './primitive-runtime/controller.mjs',
  environment: './primitive-runtime/environment.mjs',
  parts: './primitive-runtime/parts.mjs',
  'primitives/overlay': '../primitive-runtime/overlay.mjs',
};

function entrySource(names, specifier) {
  return `export { ${names.join(', ')} } from ${JSON.stringify(specifier)};\n`;
}

function primitiveRuntimeExports() {
  const barrel = path.join(packageRoot, primitiveBarrel);
  const program = ts.createProgram([barrel], { noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const origin = (symbol) => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const entries = new Map();
  for (const symbol of checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(barrel)))) {
    const target = origin(symbol);
    if (!target.valueDeclaration) continue;
    const source = target.valueDeclaration.getSourceFile();
    const binding = checker.getExportsOfModule(checker.getSymbolAtLocation(source))
      .find((candidate) => origin(candidate) === target);
    if (!binding) continue;
    const specifier = path.relative(packageRoot, source.fileName).split(path.sep).join('/');
    const name = binding.name === symbol.name ? symbol.name : `${binding.name} as ${symbol.name}`;
    entries.set(symbol.name, entrySource([name], specifier));
  }
  return entries;
}

export async function writePrimitiveEntries(destination = outputRoot) {
  const primitives = primitiveMetadata();
  // Resolve each ESM binding directly so the barrel cannot pull in unrelated primitive initializers.
  const esmExports = primitiveRuntimeExports();
  const entryExports = new Map();
  const entryDirectory = path.join(destination, 'primitive-entries');
  mkdirSync(entryDirectory, { recursive: true });
  for (const { id, input, runtime, secondaryType } of primitives) {
    const extras = PRIMITIVE_ENTRY_EXTRAS[id] ?? { runtime: [], types: [] };
    const runtimeNames = [runtime, ...extras.runtime];
    const typeNames = [input, secondaryType, ...extras.types].map((name) => `type ${name}`);
    entryExports.set(id, runtimeNames);
    writeFileSync(
      path.join(entryDirectory, `${id}.d.ts`),
      `export { ${[...runtimeNames, ...typeNames].join(', ')} } from '../primitives/index';\n`,
    );
  }

  const esmRuntimeEntries = Object.entries(sharedRuntime).map(([name, source]) => ({
    in: source,
    out: `primitive-runtime/${name}`,
  }));
  const sharedImports = new Map(esmRuntimeEntries.map(({ in: source, out }) => [
    path.resolve(packageRoot, source).replace(/\.ts$/, ''),
    `../${out}.mjs`,
  ]));
  const { outputFiles } = await build({
    absWorkingDir: packageRoot,
    entryPoints: [
      ...esmRuntimeEntries,
      ...primitives.map(({ id }) => ({ in: `primitive:${id}`, out: `primitive-entries/${id}` })),
    ],
    // Hold virtual paths and the logical output folder fixed for source maps.
    outdir: outputRoot,
    write: false,
    format: 'esm',
    outExtension: { '.js': '.mjs' },
    sourcemap: 'inline',
    bundle: true,
    treeShaking: true,
    minifySyntax: true,
    packages: 'external',
    platform: 'neutral',
    target: 'es2020',
    define: { __UIFN_DEV_TRACE__: 'false' },
    plugins: [{
      name: 'primitive-entries',
      setup(builder) {
        builder.onResolve({ filter: /^primitive:/ }, ({ path: id }) => ({
          path: id.slice('primitive:'.length),
          namespace: 'primitive',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'primitive' }, ({ path: id }) => {
          const contents = entryExports.get(id).map((name) => {
            const statement = esmExports.get(name);
            if (!statement) throw new Error(`Primitive ${id} has no runtime export named ${name}`);
            return statement;
          }).join('');
          return { contents };
        });
        builder.onResolve({ filter: /^src\//, namespace: 'primitive' }, ({ path: source }) => ({
          path: path.join(packageRoot, source),
        }));
        builder.onResolve({ filter: /^\./ }, ({ path: specifier, resolveDir, kind }) => {
          if (kind === 'entry-point') return;
          const target = sharedImports.get(path.resolve(resolveDir, specifier).replace(/\.ts$/, ''));
          // Both output directories are one level below dist. Core declares these modules side-effect-free.
          if (target) return { path: target, external: true, sideEffects: false };
        });
      },
    }],
  });
  for (const file of outputFiles) {
    const target = path.join(destination, path.relative(outputRoot, file.path));
    const filename = path.basename(target);
    // Shake again after the production trace branches have been folded.
    const { code, map } = await transform(file.text, {
      sourcefile: filename,
      format: 'esm',
      treeShaking: true,
      sourcemap: 'external',
    });
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${code}//# sourceMappingURL=${filename}.map\n`);
    writeFileSync(`${target}.map`, map);
  }

  // The public entries of these modules re-export them, so an app that uses both does not bundle them twice.
  for (const [entry, specifier] of Object.entries(sharedPublicEntries)) {
    const target = path.join(destination, `${entry}.mjs`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `export * from ${JSON.stringify(specifier)};\n`);
    rmSync(`${target}.map`, { force: true });
  }

  // The independent CJS bundles retain tsup's original CommonJS export descriptors.
  const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'uifn-core-primitive-entries-'));
  try {
    const entry = {};
    for (const [id, names] of entryExports) {
      const temporaryEntry = path.join(temporaryRoot, `${id}.ts`);
      writeFileSync(temporaryEntry, entrySource(names, path.join(packageRoot, primitiveBarrel)));
      entry[`primitive-entries/${id}`] = temporaryEntry;
    }
    await buildWithTsup({
      entry,
      config: false,
      tsconfig: path.join(packageRoot, 'tsconfig.json'),
      esbuildOptions(options) { options.absWorkingDir = packageRoot; },
      outDir: destination,
      format: ['cjs'],
      outExtension: () => ({ js: '.js' }),
      dts: false,
      clean: false,
      splitting: false,
      sourcemap: true,
      bundle: true,
      treeshake: true,
      minify: false,
      platform: 'neutral',
      target: 'es2020',
      define: { __UIFN_DEV_TRACE__: 'false' },
      silent: true,
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
  return primitives.length;
}

const invokedPath = process.argv[1];
if (invokedPath && existsSync(invokedPath) && realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url))) {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('tsup/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  const cli = path.join(path.dirname(manifest), bin.tsup);
  const bundled = spawnSync(process.execPath, [cli, '--config', path.join(packageRoot, 'tsup.config.ts')], {
    cwd: packageRoot,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (bundled.error) throw bundled.error;
  if (bundled.status !== 0) process.exit(bundled.status ?? 1);
  process.chdir(packageRoot);
  const primitiveCount = await writePrimitiveEntries();
  console.log(`Built ${primitiveCount} public primitive entrypoints.`);
}
