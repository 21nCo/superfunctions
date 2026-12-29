/**
 * Auto-discover library initialization files in codebase
 *
 * Scans the codebase using glob patterns to find files containing
 * library initialization calls, without requiring explicit file paths.
 */

import { DEFAULT_EXCLUDE, DEFAULT_PATTERNS, walkFiles } from '@superfunctions/project/files';
import path from 'node:path';
import { parseLibraryInitializations } from './parse-library-init.js';
import type { PackageRegistry } from './discover-packages.js';

export interface AutoDiscoverOptions {
  patterns?: string[];
  exclude?: string[];
}

export { DEFAULT_EXCLUDE, DEFAULT_PATTERNS };

/**
 * Auto-discover files containing library initializations
 */
export async function autoDiscoverLibraryFiles(
  cwd: string,
  registry: PackageRegistry,
  options?: AutoDiscoverOptions | boolean,
  includeUnresolvedAuthFn = false,
): Promise<string[]> {
  // Determine patterns and exclusions
  const patterns = typeof options === 'object' && options.patterns
    ? options.patterns
    : DEFAULT_PATTERNS;
    
  const exclude = typeof options === 'object' && options.exclude
    ? options.exclude
    : DEFAULT_EXCLUDE;

  // Find all matching files
  const files = await walkFiles(cwd, { patterns, exclude });

  // Parse each file and keep only those with library initializations
  const filesWithInits: string[] = [];
  
  for (const file of files) {
    try {
      const inits = parseLibraryInitializations(file, registry, includeUnresolvedAuthFn);
      if (inits.length > 0) {
        filesWithInits.push(file);
      }
    } catch (e) {
      // Skip files that can't be parsed (syntax errors, etc.)
      continue;
    }
  }

  return filesWithInits;
}

/**
 * Get relative paths for display
 */
export function toRelativePaths(files: string[], cwd: string): string[] {
  return files.map(file => {
    const rel = path.relative(cwd, file);
    return rel.startsWith('.') ? rel : `./${rel}`;
  });
}
