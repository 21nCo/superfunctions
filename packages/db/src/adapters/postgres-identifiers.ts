/** Ordinary ASCII identifiers fit PostgreSQL's standard 63-byte identifier limit. */
export function isOrdinaryPostgresIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z_][A-Za-z_0-9]{0,62}$/.test(value);
}
