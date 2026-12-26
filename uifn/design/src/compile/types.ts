import type { DesignCatalog, DesignFailure } from '../types';

export interface DesignCompilerProp {
  name: string;
  /** Public TypeScript type, as the catalog metadata prints it. */
  type: string;
  required: boolean;
}

export interface DesignCompilerSlot {
  name: string;
  exportName: string;
  element: string;
  props: readonly DesignCompilerProp[];
  allowedChildren: readonly string[];
}

export interface DesignCompilerPrimitive {
  id: string;
  props: readonly DesignCompilerProp[];
  /** The root slot comes first. */
  slots: readonly DesignCompilerSlot[];
  variants: readonly string[];
}

/** The subset of the UIfn canvas metadata that the compilers use. Verify its signature before passing it. */
export interface DesignCompilerCatalog extends DesignCatalog {
  primitives: readonly DesignCompilerPrimitive[];
}

export type CompileResult = { ok: true; code: string } | DesignFailure;
