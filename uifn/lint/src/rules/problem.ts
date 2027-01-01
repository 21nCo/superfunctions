import type { Catalog, Example } from '../catalog';
import type { ClassToken } from '../tokenize';

export interface Problem {
  message: string;
  example?: Example;
  /**
   * Sets the same CSS property to the same value in the manifest's theme.
   * exact compares the value of this class alone. Another class beside it can still win, so look at the whole list before you change it.
   */
  replacement?: string;
}

export type ClassRule = (token: ClassToken, catalog: Catalog) => Problem | undefined;
