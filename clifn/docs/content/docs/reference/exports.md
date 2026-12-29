---
title: Public exports
description: Map CliFn subpaths to their public functions, types, and errors.
---

`@clifn/core` provides these public subpaths. Import from a subpath or the documented package root, never from `dist/*`.

| Subpath | Main exports | Detail |
| --- | --- | --- |
| `.` | Documented root exports | Convenience entry point for the shared APIs. The OpenAPI generator is available from `/openapi` and the MCP tool generator from `/mcp`. |
| `/runner` | `runAction`, `RunnerOptions`, `RunnerJsonStyle`, `RunnerContext`, `RunnerActionResult` | Normalized action execution and exit code; one redacted JSON result document with `jsonStyle: 'document'` |
| `/output` | `createOutput`, `OutputOptions`, `OutputService`, `OutputTable`, `Spinner` | Text and JSON output, tables, spinners |
| `/diagnostics` | `createDiagnostic`, `sortDiagnostics`, `redactDiagnostics`, `formatDiagnosticsText`, `formatDiagnosticsJson`, `Diagnostic` | Stable report formatting and redaction |
| `/config-loader` | `defineConfig`, `loadConfig`, `ConfigLoaderOptions`, `ConfigLoaderPolicy`, `LoadedConfig`, `ConfigLoaderError` | Discover and load TS/JS/MJS/CJS/JSON config, or JSON only with `policy: "data-only"` |
| `/env` | `readRequiredStringEnv`, `readStringEnv`, `readIntEnv`, `readBooleanEnv`, `EnvError`, option types | Typed environment values |
| `/exec` | `createExec`, `ExecOptions`, `ExecResult`, `ExecTimeoutError` | Subprocesses, capture, streams, timeout |
| `/scaffold` | `createScaffold`, `ScaffoldOperation`, `ScaffoldResult`, `ScaffoldError` | Bounded directory and file writes |
| `/credentials` | `createCredentialStore`, `CredentialStore`, `CredentialStoreOptions`, `CredentialProfile`, `MissingProfileError`, `InvalidStoreOptionsError`, `CredentialErrorCode` | Named INI credential profiles, by path or app name |
| `/auth` | `createCliAuth`, `CliAuth`, `CliAuthOptions`, `CliLoginOptions`, `CliLoginResult`, `CliAuthError`, `loopbackPath` | Device-code and loopback OAuth login, token refresh and revocation |
| `/config` | `createProjectConfig`, `ProjectConfigStore`, `ProjectConfigOptions`, `InvalidConfigError`, `InvalidStoreOptionsError` | JSON project settings, by path, app name or project-local file |
| `/paths` | `resolveAppPaths`, `ensureAppDir`, `AppPaths`, `AppPathsOptions`, `InvalidAppNameError`, `InvalidHomeDirectoryError` | Per-app config, state and cache directories |
| `/terminal` | `resolveTerminal`, `resolveRunnerOptions`, `TerminalState`, `RunnerFlags`, `ResolvedRunnerOptions` | Colour, interactivity and CI rules; global flags to runner options |
| `/update-check` | `startUpdateCheck`, `UpdateCheck`, `UpdateCheckOptions`, `UpdateCheckFetch`, `updateCheckOptOutVariable` | Cached, non-blocking npm `latest` check with a stderr notice |
| `/completion` | `renderCompletion`, `fromCommander`, `fromCac`, `completionInstructions`, `CompletionSpec`, `CompletionResult`, `CompletionShell`, `CompletionError` | bash, zsh and fish completion scripts from a commander or cac program or a hand-written spec |
| `/openapi` | `commandsFromOpenApi`, `CommandsFromOpenApiOptions`, `OpenApiCall`, `OpenApiCallInput`, `OpenApiCallResponse`, `OpenApiProgram`, `OpenApiGenerationError`, `OpenApiCommandError`, `OpenApiErrorCode` | [Generate Commander commands from an OpenAPI 3.1 contract](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/openapi.md) and call them through your API client |
| `/mcp` | `commandsFromMcpRegistry`, `CommandsFromMcpRegistryOptions`, `McpToolLike`, `McpRegistryLike`, `McpCallResultLike`, `McpProgram`, `McpGenerationError`, `McpCommandError` | [Generate Commander commands from an MCP tool registry](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/mcp.md) and run them through your own tool call |
| `/client` | `createApiClient`, `ApiClient`, `ApiClientConfig`, `ApiRequestOptions`, `ApiResponse`, HTTP errors | Authenticated HTTP requests |
| `/ui` | `ui`, `Spinner` | Compatibility terminal helpers |
| `/stdio` | `readJsonStdin`, `writeJsonStdout`, `InvalidJsonStdinError`, `DEFAULT_MAX_STDIN_JSON_BYTES`, `ReadJsonStdinOptions` | One-document JSON pipes |
| `/prompt` | `prompt`, `createPrompt`, `PromptApi`, `PromptOptions`, `PromptInputError` | Interactive input; non-interactive prompts throw `CLIFN_PROMPT_NON_INTERACTIVE` |

`/openapi` also exports `OpenApiBodyInput`, `OpenApiQueryValue`, `OpenApiCommanderOption`, `OpenApiProgramAncestor`, and `MAX_PROBLEM_DETAIL_LENGTH`.

`/mcp` also exports `McpImage`, `McpInput`, `McpCommandErrorCode`, and `McpGenerationErrorCode`.

## CLI OAuth

```ts
import { createCliAuth } from "@clifn/core/auth";

const auth = createCliAuth({ appName: "my-app" });
const result = await auth.login({
  issuer: "https://auth.example.com",
  clientId: "my-app-cli",
  resource: "https://api.example.com",
  scopes: ["notes:read"],
  flow: "device",
});
```

Emit `result` from your JSON login command. It contains `account` and `scopes`. Supply `resolveAccount` to look up the account with your API. The account is `null` without a resolver. Device instructions and the browser sign-in URL go to stderr. Open that URL manually if the browser fails to launch. For browser login, use `flow: "browser"` and register `http://127.0.0.1/oauth/callback` for your public client. The CLI selects the port. Use the API's resource identifier for AuthFn providers. The token response must include `expires_in` as a positive integer number of seconds. Login saves recognizable credentials from an invalid response for revocation before reporting `invalid_response`. Cancellation before the replacement commits leaves the previous session unchanged. A cancelled exchange does not revoke credentials shared with the installed session. If revocation is incomplete, the client reports a warning alongside the original error and keeps any saved credentials for retry.

Call `auth.getAccessToken()` before an authenticated request so it can refresh near expiry. After a 401, pass `{ rejectedToken: token }` to `getAccessToken()` before retrying once. The retry accepts the current token or the token from the latest rotation of that session. If it throws `session_changed`, stop the retry because the saved token no longer matches. A recognized OAuth 4xx refusal other than `invalid_grant`, or an explicit `temporarily_unavailable` response, allows a later refresh. A lost response or other server failure requires a new login and keeps the saved credentials available for revocation. If a rotation returns an invalid token response or fails to save, the client attempts to revoke recognizable credentials from the response and retains any saved credentials it could not revoke for cleanup. After a failed login or refresh exchange, the client uses credentials already in memory for revocation before reading or updating the cleanup journal. This also covers a failed journal write when the client can identify credentials the saved session does not share. If the issuer rejects the grant with `invalid_grant` or an access-only session needs renewal, the client attempts to revoke the access token and throws `login_required`. If revocation remains retryable, the saved bearer can only be used for revocation through logout or re-login. Keep tokens private.

The app stores one OAuth session under `clifn:<appName>` in the OS keychain. If the client cannot read the keychain before creating an entry, it saves the session to the app's private `credentials` file without attempting a native write or recording a new key for cleanup. The client also uses the private file if a keychain write fails. The credential profile name `clifn-oauth` is reserved. If a legacy profile uses that name, move it to another name before signing in.

Re-login atomically installs the replacement and records the superseded grant for revocation before contacting the issuer. If the issuer returns the same refresh token, the old bearer is kept for logout only; it cannot be used for requests or to trigger a refresh. A failed or interrupted login or refresh can leave a grant recorded for cleanup without making it usable. If a native write is interrupted, the next re-login or logout checks the candidate for credentials. If the keychain confirms the entry is missing and there is no copy in memory, the client clears the pointer and reports `revocation_unavailable`. If the previous keychain entry cannot be read, re-login keeps it for revocation only; a later re-login or logout retries once access returns. When the entry disappears after a successful read, re-login can revoke the grant from that read. If the previously installed entry is confirmed missing and no copy was read, re-login clears its pointer and reports `revocation_unavailable`. If revocation is unsupported, re-login reports `revocation_unsupported`; on a retryable failure, it reports `revocation_unavailable` and keeps outstanding credentials for another attempt. The credential file retains retired native key identifiers until deletion succeeds or the keychain confirms an entry is absent. Login and token retrieval retry those deletes under the session lock and report `keychain_cleanup_incomplete` while entries remain. Each distinct warning is reported at most once per login, even when a device flow polls repeatedly. Warnings go to stderr by default. Supply `onRevocationWarning` to receive each as a `CliAuthError`.

`auth.logout()` makes the active session unusable and attempts revocation for each saved refresh token and bearer, including grants recorded for cleanup. Retryable failures throw `revocation_unavailable` and retain the outstanding credentials for another attempt. This includes unreadable keychain entries, which you can unlock before retrying. Logout revokes any copy it already read. It clears a confirmed missing entry and reports `revocation_unavailable` when there is no such copy. If revocation succeeds but the journal update fails, logout reports `credential_store_error` and can retry local cleanup on a later call. Logout drops credentials whose revocation is unsupported and reports `revocation_unsupported` if no retryable failure remains. An unrevoked bearer may stay valid until it expires. Call `auth.logout({ revoke: false })` to clear local credentials without contacting the issuer. Both modes retry outstanding native deletes and retain key identifiers if deletion cannot be confirmed. Logout then throws `keychain_cleanup_incomplete`, or keeps the revocation error code and includes both messages.

See the [package export map](https://github.com/21nCo/superfunctions/blob/dev/clifn/core/package.json), [source files](https://github.com/21nCo/superfunctions/tree/dev/clifn/core/src), and the task-oriented guides for behavior, defaults, and failure modes.
