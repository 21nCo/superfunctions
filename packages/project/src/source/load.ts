/** The parser and its helpers. They are synchronous, so they exist only once `typescript` is loaded. */
export type SourceModule = typeof import('./init-calls.js') & typeof import('./ts.js');

export interface TypescriptUnavailable {
  status: 'typescript-unavailable';
  cause: unknown;
}

export type LoadedSource = { status: 'loaded'; source: SourceModule } | TypescriptUnavailable;

/** Load the synchronous parser and helpers, or say that the optional `typescript` peer is missing. */
export async function loadSource(): Promise<LoadedSource> {
  try {
    await import('typescript');
  } catch (cause) {
    return { status: 'typescript-unavailable', cause };
  }
  const [initCalls, helpers] = await Promise.all([import('./init-calls.js'), import('./ts.js')]);
  return { status: 'loaded', source: { ...initCalls, ...helpers } };
}
