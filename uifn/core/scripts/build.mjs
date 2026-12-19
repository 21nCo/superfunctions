#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputRoot = path.join(packageRoot, 'dist');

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

/** Helpers a primitive's own entry exports beside its runtime, for adapters that import only that entry. */
const PRIMITIVE_ENTRY_EXTRAS = Object.freeze({
  field: { runtime: ['getFieldControlBinding', 'resolveFieldControlInputs'], types: ['FieldControlBinding', 'FieldControlInputs', 'ResolvedFieldControlInputs'] },
});

function primitiveRuntimeExports() {
  const barrel = path.join(packageRoot, 'src/primitives/index.ts');
  const program = ts.createProgram([barrel], { noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const origin = (symbol) => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const runtimeExports = new Map();
  for (const symbol of checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(barrel)))) {
    const target = origin(symbol);
    if (!target.valueDeclaration) continue;
    const source = target.valueDeclaration.getSourceFile();
    const binding = checker.getExportsOfModule(checker.getSymbolAtLocation(source))
      .find((candidate) => origin(candidate) === target);
    if (!binding) continue;
    const specifier = JSON.stringify('./' + path.relative(packageRoot, source.fileName).split(path.sep).join('/'));
    const name = binding.name === symbol.name ? symbol.name : `${binding.name} as ${symbol.name}`;
    runtimeExports.set(symbol.name, `export { ${name} } from ${specifier};`);
  }
  return runtimeExports;
}

export async function writePrimitiveEntries(destination = outputRoot) {
  const primitives = primitiveMetadata();
  // Give each entry its own dependency graph so splitting does not group the whole barrel into one chunk.
  const runtimeExports = primitiveRuntimeExports();
  const entrySources = new Map();
  const entryDirectory = path.join(destination, 'primitive-entries');
  mkdirSync(entryDirectory, { recursive: true });
  for (const { id, input, runtime, secondaryType } of primitives) {
    const extras = PRIMITIVE_ENTRY_EXTRAS[id] ?? { runtime: [], types: [] };
    const runtimeNames = [runtime, ...extras.runtime];
    const typeNames = [input, secondaryType, ...extras.types].map((name) => `type ${name}`);
    entrySources.set(id, runtimeNames.map((name) => {
      const statement = runtimeExports.get(name);
      if (!statement) throw new Error(`Primitive ${id} has no runtime export named ${name}`);
      return statement;
    }).join('\n'));
    writeFileSync(
      path.join(entryDirectory, `${id}.d.ts`),
      `export { ${[...runtimeNames, ...typeNames].join(', ')} } from '../primitives/index';\n`,
    );
  }
  for (const format of ['esm', 'cjs']) {
    const { outputFiles } = await build({
      absWorkingDir: packageRoot,
      entryPoints: primitives.map(({ id }) => ({ in: `primitive:${id}`, out: `primitive-entries/${id}` })),
      // Keep virtual entry names and logical output paths fixed so source maps
      // and content hashes do not depend on the destination directory.
      outdir: outputRoot,
      write: false,
      format,
      outExtension: { '.js': format === 'esm' ? '.mjs' : '.js' },
      chunkNames: 'primitive-runtime/[name]-[hash]',
      splitting: format === 'esm', // esbuild supports splitting only for ESM.
      sourcemap: true,
      bundle: true,
      treeShaking: true,
      packages: 'external',
      platform: 'neutral',
      target: 'es2020',
      define: { __UIFN_DEV_TRACE__: 'false' },
      plugins: [{
        name: 'primitive-entries',
        setup(builder) {
          builder.onResolve({ filter: /^primitive:/ }, ({ path }) => ({
            path: path.slice('primitive:'.length),
            namespace: 'primitive',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'primitive' }, ({ path }) => ({
            contents: entrySources.get(path),
            resolveDir: packageRoot,
          }));
        },
      }],
    });
    for (const file of outputFiles) {
      const target = path.join(destination, path.relative(outputRoot, file.path));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.contents);
    }
  }
  return primitives.length;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const localTsup = path.join(packageRoot, 'node_modules', '.bin', 'tsup');
  const command = existsSync(localTsup) && statSync(localTsup).isFile() ? localTsup : 'tsup';
  const bundled = spawnSync(command, ['--config', path.join(packageRoot, 'tsup.config.ts')], {
    cwd: packageRoot,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (bundled.status !== 0) process.exit(bundled.status ?? 1);
  const primitiveCount = await writePrimitiveEntries();
  console.log(`Built ${primitiveCount} public primitive entrypoints.`);
}
