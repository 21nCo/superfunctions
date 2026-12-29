# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- A key that the TypeScript kernel disabled (a false `enabled` value in `api_keys`) no longer authenticates or gets a placement context in Python. The check needs the database adapter to return the `enabled` column: the Python schema does not declare it yet, so an adapter that returns only declared fields must be told to include it, and a process that read the table's columns before the column was added must be restarted. Without the column a disabled key still authenticates; revoke it instead. Python has no route that updates, disables or enables a key ([AUTH-153](https://linear.app/21n/issue/AUTH-153)).
- A key that is disabled or revoked while a request is being authenticated with it is refused for that request too, when the change is stored before the key's second read: `ApiKeyService.authenticate` reads the key again after it records the use, and the placement-context issuer after the owner lookup. A change stored later counts from the next request. Before, the key was read only once ([AUTH-153](https://linear.app/21n/issue/AUTH-153)).
- The canonical gateway removes every `x-authfn-caller-*` header a client sends, as the TypeScript gateway does, so a backend never receives a caller identity, key ID or scopes the client wrote. Underscored spellings of these and of the `x-authfn-routing-*` headers (`x_authfn_caller_key_id`) are removed too. The prefix is reserved and the removal cannot be turned off: rename any header of your own that uses it. The Python gateway does not set these headers itself ([AUTH-211](https://linear.app/21n/issue/AUTH-211)).
- A cell keeps a used routing assertion's nonce claimed until one second after the last second it accepts the assertion (`expiresAt` plus the clock skew plus 1), as the TypeScript cell does, and refuses an assertion whose window closed while the replay store answered. Before, a store that drops a claim exactly at its deadline, or a slow one, could let an assertion be accepted a second time at the end of its window ([AUTH-171](https://linear.app/21n/issue/AUTH-171)).
- The canonical gateway binds a forwarded request's path, query, and body to its routing assertion with a keyed MAC (`request_binding="keyed"`, the default), so the assertion no longer carries the path, query string, or an unkeyed digest of a password-bearing body. Cells accept both bindings while `accept_legacy_request_binding` is true (the default). Upgrade every cell before sending the keyed binding: a cell from an earlier release refuses it before execution. Set `accept_legacy_request_binding=False` once every gateway sends the keyed binding. The binding matches the TypeScript package, so gateways and cells of either language interoperate: the keyed binding covers the path and query in the form a WHATWG URL parser serializes. A gateway sending the keyed binding converts the request target to that form before classifying, binding and forwarding the request, and a cell refuses a keyed request whose received target denotes different characters from it ([AUTH-109](https://linear.app/21n/issue/AUTH-109)).
- A Python cell verifies a global-route request that carries a routing assertion, as the TypeScript cell does, instead of passing it to the global handler unchecked. Unsigned global requests are unchanged.
- Password sign-in (`/sign-in/password`) refuses a user whose `metadata.disabled` is true with `AUTHFN_SESSION_REVOKED` (401, "User is disabled"), the refusal TypeScript email-code sign-in gives a disabled user, before a session or two-factor challenge is created. The refusal is the same whether or not the password is right. A `profile` sent to `/sign-up/password` can no longer set `disabled`, as in TypeScript; a `before_user_create` hook still can ([AUTH-84](https://linear.app/21n/issue/AUTH-84)).
- Email-code sign-in, email verification, password reset for unverified accounts and two-factor completion refuse disabled users with `AUTHFN_SESSION_REVOKED` (401, "User is disabled") after the code matches. The refusal leaves the challenge and any recovery code unused. Disabled users with a verified email can still reset their password ([AUTH-123](https://linear.app/21n/issue/AUTH-123)).
- Open cookie sessions for a user whose `metadata.disabled` is true are refused on the next request. Session-required routes return `AUTHFN_SESSION_REVOKED` (401), and `GET /session` returns no session and clears the cookies. Clearing the flag restores any still-valid session if the browser still has its cookies. A disabled user can permanently revoke their current session or all of their sessions by signing out with a valid CSRF token. Social OAuth callbacks also return `AUTHFN_SESSION_REVOKED` (401, "User is disabled") before creating a session or two-factor challenge ([AUTH-199](https://linear.app/21n/issue/AUTH-199)).

### Changed
- Gateway route classification and the `request.path` passed to Python gateway callbacks now keep `;` parameters in both binding modes, as TypeScript does. Keyed cell handlers receive the full path too. Legacy assertions keep their existing path serialization. A Python cell refuses a legacy assertion before running a handler if that serialization omits part of the received path, including a bare trailing `;`. A Python cell now also accepts a matching keyed assertion when the relative request URL contains `://` in the query ([AUTH-119](https://linear.app/21n/issue/AUTH-119)).
- If you use the password, email OTP, or two-factor plugin with a custom database adapter, add `transaction()` with rollback on error and `update_many` for conditional writes to the adapter (checked at startup), and add `update_many` for conditional writes to its transaction adapter (checked on first use). Both versions of `update_many` must return the number of rows that matched the condition, regardless of whether their values changed. Successful completion now updates the user's `updatedAt`.

### Fixed
- When a two-factor sign-in challenge has expired or was already used, `POST /auth/2fa/challenge` names it in the error's details (`challengeId`), as the TypeScript server does. A client can then tell it from a wrong code, which has the same error code (`AUTHFN_2FA_INVALID_CODE`) and names no challenge ([AUTH-180](https://linear.app/21n/issue/AUTH-180)).

## [0.3.1]

### Security
- The placement-context issuer rejects cookie and bearer sessions for disabled users with `AUTHFN_SESSION_REVOKED`. Python sign-in still accepts disabled users ([AUTH-84](https://linear.app/21n/issue/AUTH-84)).

## [0.3.0]

### Security
- Social OAuth provider tokens are encrypted with a secret key from the new `encryption_key_resolver` (at least 32 bytes). Earlier releases derived the key from the namespace and key reference alone, so anyone who could read the `oauth_tokens` table could decrypt the tokens. Storing a token without a configured key now fails with `AUTHFN_CONFIG_INVALID`. Sign-in checks the key before redirecting to the provider, so a missing key fails before anything is written. Existing rows written with the old derived key are re-encrypted with the configured key by running `token_vault.migrate_legacy_tokens()` once after upgrading (it needs an adapter with `update_many`); nothing else reads the old key (AUTH-32 AF-14).
- Two-factor recovery codes are claimed and spent with conditional writes. Python also accepts recovery codes hashed by the TypeScript kernel with the enrollment ID (AUTH-32 AF-07).
- OTP verification skips challenges that were never admitted and picks the latest challenge by creation time and ID (AUTH-32 AF-02).

### Changed
- Apply schema version 3 before deploying. Add nullable `failed_attempt_count` and `locked_until` columns to `two_factor_enrollments` and the `idx_authfn_otp_challenges_email_created_at` index to `otp_challenges`.
- The two-factor plugin requires a database adapter with `update_many` that supports conditional writes and reports the number of affected rows. AuthFn checks for this method at initialization.
- Put HTTP rate limiting in front of the Python OTP and two-factor routes. The TypeScript cross-challenge OTP budget and TOTP failed-attempt limit are still pending in Python. If the kernels share a database, serve two-factor routes for TypeScript-created enrollments from TypeScript when relying on its enrollment lockout. The default enrollment secret formats differ. Plan a migration or re-enrollment before moving users enrolled in Python to TypeScript.

## [0.2.0] - 2026-11-18

### Added
- Placement-bound auth context issuer (`create_placement_context_issuer`) for trusted in-process and private-service consumers.

### Changed
- API-key sessions match the TypeScript `authfn` package (0.5.0 and later): a user-owned key authenticates as its owner (`actor_type='user'`, `actor_id` and `subject` = the owner's user ID), and an unowned service key keeps `actor_type='api-key'` with the key ID.
- `AuthFnSession` has a `credential` field (`AuthFnApiKeyCredential`, `{type: 'api-key', id}`), set for every API-key session.
- A key whose owner was deleted or is disabled (`metadata["disabled"] is True` on the user record) fails authentication: `ApiKeyService.authenticate` returns `None` without updating `lastUsedAt`, and the placement-context issuer raises `UnauthorizedError`. Both paths share `find_active_api_key_owner`.
- In an API-key session's `metadata`, `ownerUserId` and `scopes` are written after the key's stored metadata, so stored metadata can no longer override them.
- Package description now describes the Python kernel rather than an API-key-only library.

### Removed
- Standalone-SDK wrapper debris: `setup.py`, interactive `publish.sh` / `Makefile`, unused `black` extra, dead `authfn/adapter.py`, and bootstrap docs (`IMPLEMENTATION_SUMMARY.md`, `PACKAGE_INFO.md`, `COMPARISON.md`, `INSTALLATION.md`, `QUICKSTART.md`, `PUBLISHING.md`).
- Dead `__getattr__` lazy-import for `SocialOAuth*` names that were already exported at module load.

## [0.1.0] - 2026-01-12

### Added
- Initial release of authfn Python SDK
- API key generation with cryptographically secure random generation
- Authentication via Bearer token
- Authorization for resource-based access control
- Key revocation support
- Key expiration with automatic checking
- Metadata support for custom key metadata
- Scopes support for optional scope-based permissions
- Database abstraction using Protocol-based adapter pattern
- Schema definition for declarative database table generation
- Type safety with Pydantic models and runtime validation
- Full async/await support throughout
- Custom exception classes for error handling
- Comprehensive test suite with 11 test cases
- Mock database adapter for testing
- Complete documentation:
  - README.md with usage examples
  - INSTALLATION.md with setup instructions
  - COMPARISON.md comparing TypeScript and Python implementations
  - IMPLEMENTATION_SUMMARY.md with implementation details
  - PUBLISHING.md with publishing guide
  - QUICKSTART.md for quick reference
- Example code in `examples/basic_usage.py`
- Development tools:
  - pytest configuration
  - mypy type checking
  - ruff linting
  - black formatting
  - Makefile for common tasks
  - Publishing script

### Core Features
- `AuthFn` class for main functionality
- `AuthFnProvider` class for authentication and authorization
- `create_authfn()` factory function
- `generate_api_key()` for secure key generation
- `generate_id()` for unique ID generation

### Type Definitions
- `ApiKeySession` - Session data after authentication
- `ApiKey` - Complete API key data
- `ApiKeyCreate` - Input data for creating keys
- `ApiKeyResponse` - Response with ID and secret key
- `ApiKeySanitized` - API key without secret
- `AuthFnConfig` - Configuration model
- `WhereClause` - Database query clause
- `OrderByClause` - Database ordering clause

### Protocols
- `DatabaseAdapter` - Protocol for database implementations
- `Request` - Protocol for HTTP request objects
- `AuthProvider` - Protocol for auth providers

### Dependencies
- pydantic>=2.5.0 - Data validation and type safety
- cryptography>=41.0.0 - Cryptographic operations

### Python Support
- Python 3.10+
- Python 3.11
- Python 3.12

[Unreleased]: https://github.com/21nCo/superfunctions/compare/python-authfn-v0.3.1...HEAD
[0.3.1]: https://github.com/21nCo/superfunctions/compare/python-authfn-v0.3.0...python-authfn-v0.3.1
[0.3.0]: https://github.com/21nCo/superfunctions/releases/tag/python-authfn-v0.3.0
[0.2.0]: https://github.com/21nCo/superfunctions/releases/tag/python-authfn-v0.2.0
[0.1.0]: https://github.com/21nCo/superfunctions/releases/tag/v0.1.0
