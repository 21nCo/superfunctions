/** Ordinary ASCII identifiers fit PostgreSQL's standard 63-byte identifier limit. */
export function isOrdinaryPostgresIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z_][A-Za-z_0-9]{0,62}$/.test(value);
}

// PostgreSQL resolves these names to system columns, which cannot isolate rows within a table.
const systemColumns = new Set(['tableoid', 'xmin', 'cmin', 'xmax', 'cmax', 'ctid', 'oid']);

export function isPostgresSystemColumn(value: string): boolean {
  return systemColumns.has(value);
}
