import path from 'node:path';
import { glob } from 'glob';

/** The order in which one directory's config files are tried. */
const EXTENSIONS = ['ts', 'mts', 'mjs', 'js', 'cjs', 'json'];

export interface FoundConfigs {
  /** The config in `cwd` itself. */
  configPath: string | null;
  /** One config for each directory below `cwd` that has one, sorted by path. */
  nested: string[];
}

/** Find `superfunctions.config.*` in a project and in the packages nested in it. Paths are absolute. */
export async function findConfig(cwd: string = process.cwd()): Promise<FoundConfigs> {
  const root = path.resolve(cwd);
  const files = await glob(`**/superfunctions.config.{${EXTENSIONS.join(',')}}`, {
    cwd: root,
    ignore: ['**/node_modules/**', '**/dist/**', '**/build/**'],
    absolute: true,
    nodir: true,
  });

  const rank = (file: string) => EXTENSIONS.indexOf(path.extname(file).slice(1));
  const byDirectory = new Map<string, string>();
  for (const file of files) {
    const current = byDirectory.get(path.dirname(file));
    if (!current || rank(file) < rank(current)) byDirectory.set(path.dirname(file), file);
  }

  const configPath = byDirectory.get(root) ?? null;
  byDirectory.delete(root);
  return { configPath, nested: [...byDirectory.values()].sort() };
}
