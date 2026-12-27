/**
 * The error and what caused it, outermost first. `innermost` is missing when
 * `cause` leads back to an error already seen: every error is a wrapper then.
 */
function readErrorChain(error: unknown): { codes: string[]; innermost?: { message: string } } {
  const codes: string[] = [];
  const seen = new Set<object>();
  let innermost: { message: string } | undefined;
  let current = error;
  while (typeof current === "object" && current !== null) {
    if (seen.has(current)) return { codes };
    seen.add(current);
    const { code, message, cause } = current as { code?: unknown; message?: unknown; cause?: unknown };
    codes.push(String(code || ""));
    innermost = { message: String(message || "").toLowerCase() };
    current = cause;
  }
  return { codes, innermost };
}

const DUPLICATE_CODES = new Set(["23505", "UNIQUE_VIOLATION", "ER_DUP_ENTRY", "SQLITE_CONSTRAINT_UNIQUE"]);
const DUPLICATE_WORDS = ["unique", "duplicate", "already exists", "conflict"];

/**
 * Codes that may stand for a duplicate, so the message decides: the general
 * SQLSTATE for a broken constraint, Prisma's P2002, and MySQL's ER_DUP_* codes.
 */
const UNDECIDED_CODE = /^(?:23000|P2002|ER_DUP_\w+)$/;
/** SQLSTATE and Prisma codes (five characters with a digit), MySQL codes, and SQLite's other constraints. */
const DATABASE_CODE =
  /^(?:(?=\D*\d)[0-9A-Z]{5}|ER_\w+|SQLITE_CONSTRAINT_(?:CHECK|COMMITHOOK|DATATYPE|FOREIGNKEY|FUNCTION|NOTNULL|TRIGGER|VTAB))$/;
/**
 * SQLite's message names the constraint that failed; D1 and libSQL give no code
 * that tells them apart. Only the first one named before any quote counts: what
 * follows can be the caller's id, as in `UNIQUE constraint failed: record with id "..."`.
 */
const FAILED_CONSTRAINT = /^[^"'`]*?\b(unique|not null|foreign key|check) constraint failed\b/;

/**
 * Whether a write failed because the record already exists. A duplicate code
 * counts at any level, and a database code for another failure rules it out.
 * Without either, words count, on the innermost error only: a wrapper's message
 * (Drizzle's `Failed query: ...`) holds the SQL and the record's own values, so
 * a word there says nothing about the failure.
 */
export function isConflictError(error: unknown): boolean {
  const { codes, innermost } = readErrorChain(error);
  if (codes.some((code) => DUPLICATE_CODES.has(code))) return true;
  if (codes.some((code) => DATABASE_CODE.test(code) && !UNDECIDED_CODE.test(code))) return false;
  if (!innermost) return false;
  const failed = FAILED_CONSTRAINT.exec(innermost.message)?.[1];
  if (failed) return failed === "unique";
  return DUPLICATE_WORDS.some((word) => innermost.message.includes(word));
}

/**
 * Whether the error itself names the duplicate, not only something it wraps.
 * With a `cause` it is a wrapper, and only its own code counts: its message can
 * hold the SQL and the record's own values, so a word there says nothing.
 */
export function namesDuplicateItself(error: unknown): boolean {
  const { code, message, cause } = (error ?? {}) as { code?: unknown; message?: unknown; cause?: unknown };
  if (DUPLICATE_CODES.has(String(code || ""))) return true;
  if (cause !== undefined && cause !== null) return false;
  const text = String(message || "").toLowerCase();
  return DUPLICATE_WORDS.some((word) => text.includes(word));
}

/** PostgreSQL refuses every statement after a failed one until the transaction rolls back. */
export function isAbortedTransactionError(error: unknown): boolean {
  return readErrorChain(error).codes.includes("25P02");
}
