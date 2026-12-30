import { loadSource, type SourceModule } from '@superfunctions/project/source';

export type { ParsedLibraryInit } from '@superfunctions/project/source';

const loaded = await loadSource();
// The CLI's commands parse synchronously, so importing this module fails without typescript.
if (loaded.status !== 'loaded') throw loaded.cause;
export const parseLibraryInitializations: SourceModule['parseLibraryInitializations'] =
  loaded.source.parseLibraryInitializations;
