import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * AuthFn and the delivery package are ESM only. A CommonJS declaration may only
 * import their types with an explicit resolution mode, which the declaration
 * bundler drops from the source, so add it to the bundled file.
 */
export function importAsEsm(declaration) {
  for (const name of ['authfn', '@superfunctions/delivery']) {
    const statement = new RegExp(`^import (?:type )?(\\{[^}]*\\}) from '${name}';$`, 'm');
    if (!statement.test(declaration)) throw new Error(`No type import from ${name} in the AuthFn declaration`);
    declaration = declaration.replace(
      statement,
      (_, names) => `import type ${names} from '${name}' with { 'resolution-mode': 'import' };`,
    );
  }
  return declaration;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = fileURLToPath(new URL('../dist/authfn.d.ts', import.meta.url));
  writeFileSync(file, importAsEsm(readFileSync(file, 'utf8')));
}
