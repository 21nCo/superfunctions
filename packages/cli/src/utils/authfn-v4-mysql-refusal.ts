const AUTHFN_V4_SCHEMA_VERSION = 4;

/** Returns the namespace version when this preflight reads it, for reuse by the planner. */
export async function preflightAuthFnV4MySqlUpgrade(
  dialect: string,
  library: { libraryName?: string; namespace: string; version: number },
  getSchemaVersion: (namespace: string) => Promise<number>,
): Promise<number | undefined> {
  if (dialect === 'mysql' && library.libraryName === 'authfn' && library.version >= AUTHFN_V4_SCHEMA_VERSION) {
    const currentVersion = await getSchemaVersion(library.namespace);
    if (currentVersion >= AUTHFN_V4_SCHEMA_VERSION) return currentVersion;

    throw new Error(
      `The AuthFn v4 token-table upgrade is unsupported on MySQL (namespace "${library.namespace}"). ` +
      'See https://linear.app/21n/issue/AUTH-67.',
    );
  }
  return undefined;
}
