import type { Catalog, Example } from '../catalog';
import type { ClassToken } from '../tokenize';

export interface Problem {
  message: string;
  example?: Example;
  /** Present only when the same declarations can be emitted for this utility. */
  replacement?: string;
}

export type ClassRule = (token: ClassToken, catalog: Catalog) => Problem | undefined;
