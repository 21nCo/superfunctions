// Kysely's PostgreSQL driver expects node-postgres result metadata. PGlite
// provides affectedRows and rows, and the SQL statement supplies the command.
export function pgliteAsPool(pg) {
  let checkedOut = false;
  const client = {
    async query(sql, parameters) {
      const result = await pg.query(sql, [...parameters]);
      return {
        command: /^\s*(\w+)/.exec(sql)?.[1].toUpperCase() ?? '',
        rowCount: result.affectedRows ?? result.rows.length,
        rows: result.rows,
      };
    },
    release() { checkedOut = false; },
  };
  return {
    async connect() {
      // A root query must never borrow the in-use transaction connection.
      if (checkedOut) throw new Error('PGlite test connection is checked out');
      checkedOut = true;
      return client;
    },
    end: () => pg.close(),
  };
}
