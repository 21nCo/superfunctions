const AUTHFN_V4_SCHEMA_VERSION = 4;

function isMySqlMissingTableError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (
    ('code' in error && error.code === 'ER_NO_SUCH_TABLE') ||
    ('errno' in error && error.errno === 1146)
  );
}

/** Returns the namespace version when this preflight reads it, for reuse by the planner. */
export async function preflightAuthFnV4MySqlUpgrade(
  dialect: string,
  library: { libraryName?: string; namespace: string; version: number },
  getSchemaVersion: (namespace: string) => Promise<number>,
): Promise<number | undefined> {
  if (dialect === 'mysql' && library.libraryName === 'authfn' && library.version >= AUTHFN_V4_SCHEMA_VERSION) {
    let currentVersion = 0;
    try {
      currentVersion = await getSchemaVersion(library.namespace);
    } catch (error) {
      // Drizzle can wrap the driver error in a query error.
      const cause = error instanceof Error ? error.cause : undefined;
      if (!isMySqlMissingTableError(error) && !isMySqlMissingTableError(cause)) throw error;
    }
    if (currentVersion >= AUTHFN_V4_SCHEMA_VERSION) return currentVersion;

    throw new Error(
      `The AuthFn v4 token-table upgrade is unsupported on MySQL (namespace "${library.namespace}"). ` +
      'See https://linear.app/21n/issue/AUTH-67.',
    );
  }
  return undefined;
}
