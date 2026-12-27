/** The error and what caused it, outermost first. Stops when `cause` leads back to an error already seen. */
function errorChain(error: unknown): Array<{ code: string; message: string }> {
  const chain: Array<{ code: string; message: string }> = [];
  const seen = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const { code, message, cause } = current as { code?: unknown; message?: unknown; cause?: unknown };
    chain.push({ code: String(code || ""), message: String(message || "").toLowerCase() });
    current = cause;
  }
  return chain;
}

const DUPLICATE_CODES = new Set(["23505", "UNIQUE_VIOLATION", "ER_DUP_ENTRY", "SQLITE_CONSTRAINT_UNIQUE"]);
const DUPLICATE_WORDS = ["unique", "duplicate", "already exists", "conflict"];
/** The database refused a value (SQLSTATE class 22 on PostgreSQL). Its message quotes that value. */
const INVALID_VALUE_CODE = /^(?:22[0-9A-Z]{3}|ER_TRUNCATED_WRONG_VALUE\w*)$/;

/**
 * Whether a write failed because the record already exists. A duplicate code
 * counts at any level. Words count only on the innermost error: a wrapper's
 * message (Drizzle's `Failed query: ...`) holds the SQL and the record's own
 * values, so a word there says nothing about the failure.
 */
export function isConflictError(error: unknown): boolean {
  const chain = errorChain(error);
  if (chain.some(({ code }) => DUPLICATE_CODES.has(code))) return true;
  const innermost = chain[chain.length - 1];
  if (!innermost || INVALID_VALUE_CODE.test(innermost.code)) return false;
  return DUPLICATE_WORDS.some((word) => innermost.message.includes(word));
}

/** PostgreSQL refuses every statement after a failed one until the transaction rolls back. */
export function isAbortedTransactionError(error: unknown): boolean {
  return errorChain(error).some(({ code }) => code === "25P02");
}
