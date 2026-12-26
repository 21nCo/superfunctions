/** Kept apart from `load.ts`, whose types need `typescript`, so the root entry's declarations resolve without it. */
export interface TypescriptUnavailable {
  status: 'typescript-unavailable';
  cause: unknown;
}
