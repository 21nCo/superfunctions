/** `@superfunctions/project/source`: source parsing. It loads without the optional `typescript` peer. */
export { loadSource, type LoadedSource, type SourceModule } from './load.js';
export type { ParsedLibraryInit, PlacementIndexId } from './init-calls.js';
export { parseInitCalls, type InitCallsResult } from './parse-init-calls.js';
export type { FoundImport, ResolveInitializer } from './ts.js';
