import { migrateToVersion } from './migrations';
import type { DesignCatalog, DesignResult, DesignV1 } from './types';
import { validateDesign } from './validate';

export { compileReact } from './compile/react';
export { compileSvelte } from './compile/svelte';
export type { CompileResult, DesignCompilerCatalog, DesignCompilerPrimitive, DesignCompilerProp, DesignCompilerSlot } from './compile/types';
export type {
  DesignAlternative,
  DesignAlternativeGroup,
  DesignCatalog,
  DesignComponent,
  DesignDiagnostic,
  DesignFailure,
  DesignNode,
  DesignProp,
  DesignResult,
  DesignText,
  DesignV1,
  JsonValue,
  ThemeTokenReference,
} from './types';
export { validateDesign };

/** Migrate to the current format, or return the original object when it is already valid. */
export function migrateDesign(input: unknown, catalog: DesignCatalog): DesignResult<DesignV1> {
  return migrateToVersion(input, 1, new Map([[1, {
    validate: (document) => validateDesign(document, catalog),
  }]])) as DesignResult<DesignV1>;
}
