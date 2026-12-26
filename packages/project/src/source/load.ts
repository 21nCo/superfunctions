import type { TypescriptUnavailable } from './unavailable.js';

/** The parser and its helpers. They are synchronous, so they exist only once `typescript` is loaded. */
export type SourceModule = typeof import('./init-calls.js') & typeof import('./ts.js');

export type LoadedSource = { status: 'loaded'; source: SourceModule } | TypescriptUnavailable;

/** Load the synchronous parser and helpers, or say that the optional `typescript` peer is missing or unusable. */
export async function loadSource(): Promise<LoadedSource> {
  try {
    // TypeScript 7 has no compiler API in its main entry, and before 5.5 Node cannot import it by name.
    const { createSourceFile, sys, version } = await import('typescript');
    if (!createSourceFile || !sys) {
      throw new Error(`typescript ${version ?? '(unknown version)'} has no compiler API to import; use 5.5 or later, below 7`);
    }
  } catch (cause) {
    return { status: 'typescript-unavailable', cause };
  }
  const [initCalls, helpers] = await Promise.all([import('./init-calls.js'), import('./ts.js')]);
  return { status: 'loaded', source: { ...initCalls, ...helpers } };
}
