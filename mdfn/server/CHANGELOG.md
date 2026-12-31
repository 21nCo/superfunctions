# Changelog

## Unreleased

- Confirm guarded saves by affected row count on MySQL and other batch adapters
  without `RETURNING`. Verify the exact document generation, preserve identity
  and ownership, and return HTTP 409 when a concurrent save wins.
- Use `@superfunctions/db` 0.6.2 for the MySQL affected row count fixes.
- A custom adapter without exact string equality and without transactions is refused at start with MDFN_EXACT_GENERATION_REQUIRED.
