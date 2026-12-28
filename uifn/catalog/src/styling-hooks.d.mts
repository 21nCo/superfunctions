export interface StylingHookAttribute { readonly name: string; readonly kind: 'flag' | 'value'; readonly source: 'core' | 'dom' }
export interface StylingHookPart { readonly id: string; readonly scope: string; readonly part: string; readonly attributes: readonly StylingHookAttribute[] }
export interface StylingHookPrimitive { readonly id: string; readonly name: string; readonly parts: readonly StylingHookPart[] }
interface Catalog { readonly primitives: ReadonlyArray<{ readonly id: string; readonly name: string; readonly anatomy: ReadonlyArray<{ readonly id: string }> }> }
export const STYLING_HOOKS_SOURCE: Readonly<Record<string, ReadonlyArray<readonly string[]>>>;
export function toStylingName(id: string): string;
export function createStylingHooks(catalog: Catalog, source?: typeof STYLING_HOOKS_SOURCE): readonly StylingHookPrimitive[];
export function stylingHooksMarkdown(catalog: Catalog): string;
