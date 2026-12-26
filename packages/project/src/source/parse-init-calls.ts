import type { PackageRegistry } from '../packages/discover.js';
import type { ParsedLibraryInit } from './init-calls.js';
import { loadSource } from './load.js';
import type { TypescriptUnavailable } from './unavailable.js';

export type InitCallsResult = { status: 'parsed'; inits: ParsedLibraryInit[] } | TypescriptUnavailable;

/**
 * Parse a file's library initialization calls, loading the optional `typescript` peer on first use.
 * Without it the result says so. A file that cannot be read still throws.
 */
export async function parseInitCalls(
  filePath: string,
  registry: PackageRegistry,
  includeUnresolvedAuthFn = false,
): Promise<InitCallsResult> {
  const loaded = await loadSource();
  if (loaded.status !== 'loaded') return loaded;
  const { parseLibraryInitializations } = loaded.source;
  return { status: 'parsed', inits: parseLibraryInitializations(filePath, registry, includeUnresolvedAuthFn) };
}
