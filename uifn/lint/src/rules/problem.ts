import type { Catalog, Suggestion } from '../catalog';
import type { ClassToken } from '../tokenize';

export interface Problem {
  message: string;
  /** Present when the replacement can take the place of the match. */
  suggestion?: Suggestion;
}

export type ClassRule = (token: ClassToken, catalog: Catalog) => Problem | undefined;
