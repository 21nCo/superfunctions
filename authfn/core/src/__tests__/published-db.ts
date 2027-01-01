import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const requireFromCore = createRequire(import.meta.url);
const name = '@superfunctions/db';
const version = '0.4.4';

export const dbVariants = [
  { source: 'workspace', published: false },
  { source: `npm ${version}`, published: true }
] as const;

// Resolve from authfn itself. The password workspace has no direct db dependency,
// and resolving from the shared SQL harness would load the workspace copy.
export function publishedDbEntry(entry: 'adapters' | 'adapters/drizzle' | 'adapters/sql-kv'): string {
  const root = dirname(dirname(realpathSync(requireFromCore.resolve(name))));
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (!root.split(sep).includes('node_modules') || manifest.name !== name || manifest.version !== version) {
    throw new Error(`Expected installed ${name}@${version}, found ${manifest.name}@${manifest.version} in ${root}`);
  }
  const file = realpathSync(requireFromCore.resolve(`${name}/${entry}`));
  if (relative(root, file).startsWith('..')) throw new Error(`Expected ${entry} from ${root}, found ${file}`);
  return pathToFileURL(file).href;
}
