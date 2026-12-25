import type { PackageRegistry } from '../packages/discover.js';
import type { ParsedLibraryInit } from './init-calls.js';

export type InitCallsResult =
  | { status: 'parsed'; inits: ParsedLibraryInit[] }
  | { status: 'typescript-unavailable'; cause: unknown };

/**
 * Parse a file's library initialization calls, loading the optional `typescript` peer on first use.
 * Without it the result says so. A file that cannot be read still throws.
 */
export async function parseInitCalls(
  filePath: string,
  registry: PackageRegistry,
  includeUnresolvedAuthFn = false,
): Promise<InitCallsResult> {
  try {
    await import('typescript');
  } catch (cause) {
    return { status: 'typescript-unavailable', cause };
  }
  const { parseLibraryInitializations } = await import('./init-calls.js');
  return { status: 'parsed', inits: parseLibraryInitializations(filePath, registry, includeUnresolvedAuthFn) };
}
