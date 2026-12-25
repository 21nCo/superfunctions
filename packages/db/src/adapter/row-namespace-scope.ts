/**
 * Lets the row-level namespace wrapper tell a storage adapter which column
 * scopes the rows it writes. The key is a symbol so that it survives the copies
 * other wrappers make of the parameters without adding a public parameter.
 */
const rowNamespaceColumn = Symbol.for('@superfunctions/db/row-namespace-column');

type ScopedParams = { [rowNamespaceColumn]?: string };

/** Mark create or upsert parameters whose rows carry their namespace in `column`. */
export function withRowNamespaceColumn<T extends object>(params: T, column: string): T {
  return { ...params, [rowNamespaceColumn]: column };
}

/** The namespace column set by the innermost wrapper, or undefined for an unscoped write. */
export function getRowNamespaceColumn(params: object): string | undefined {
  return (params as ScopedParams)[rowNamespaceColumn];
}
