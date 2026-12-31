import type { Catalog, Suggestion } from '../catalog';
import type { ClassToken } from '../tokenize';

export interface Problem {
  message: string;
  /** Missing only where the manifest has no token for the utility. */
  suggestion?: Suggestion;
}

export type ClassRule = (token: ClassToken, catalog: Catalog) => Problem | undefined;
