/**
 * The optional `typescript` peer is not installed, or is a version without the compiler API; `cause` says which.
 * Kept apart from `load.ts`, whose types need `typescript`, so the root entry's declarations resolve without it.
 */
export interface TypescriptUnavailable {
  status: 'typescript-unavailable';
  cause: unknown;
}
