---
title: Public exports
description: Map CliFn subpaths to their public functions, types, and errors.
---

`@clifn/core` provides these public subpaths. Import from a subpath or the documented package root, never from `dist/*`.

| Subpath | Main exports | Detail |
| --- | --- | --- |
| `.` | Documented root exports | Convenience entry point for the shared APIs. The OpenAPI generator is available from `/openapi`. |
| `/runner` | `runAction`, `RunnerOptions`, `RunnerJsonStyle`, `RunnerContext`, `RunnerActionResult` | Normalized action execution and exit code; one redacted JSON result document with `jsonStyle: 'document'` |
| `/output` | `createOutput`, `OutputOptions`, `OutputService`, `OutputTable`, `Spinner` | Text and JSON output, tables, spinners |
| `/diagnostics` | `createDiagnostic`, `sortDiagnostics`, `redactDiagnostics`, `formatDiagnosticsText`, `formatDiagnosticsJson`, `Diagnostic` | Stable report formatting and redaction |
| `/config-loader` | `defineConfig`, `loadConfig`, `ConfigLoaderOptions`, `ConfigLoaderPolicy`, `LoadedConfig`, `ConfigLoaderError` | Discover and load TS/JS/MJS/CJS/JSON config, or JSON only with `policy: "data-only"` |
| `/env` | `readRequiredStringEnv`, `readStringEnv`, `readIntEnv`, `readBooleanEnv`, option types | Typed environment values |
| `/exec` | `createExec`, `ExecOptions`, `ExecResult`, `ExecTimeoutError` | Subprocesses, capture, streams, timeout |
| `/scaffold` | `createScaffold`, `ScaffoldOperation`, `ScaffoldResult`, `ScaffoldError` | Bounded directory and file writes |
| `/credentials` | `createCredentialStore`, `CredentialStore`, `CredentialStoreOptions`, `CredentialProfile`, `MissingProfileError`, `InvalidStoreOptionsError` | Named INI credential profiles, by path or app name |
| `/auth` | `createCliAuth`, `CliAuth`, `CliAuthOptions`, `CliLoginOptions`, `CliLoginResult`, `CliAuthError`, `loopbackPath` | Device-code and loopback OAuth login, token refresh and revocation |
| `/config` | `createProjectConfig`, `ProjectConfigStore`, `ProjectConfigOptions`, `InvalidConfigError`, `InvalidStoreOptionsError` | JSON project settings, by path, app name or project-local file |
| `/paths` | `resolveAppPaths`, `ensureAppDir`, `AppPaths`, `AppPathsOptions`, `InvalidAppNameError`, `InvalidHomeDirectoryError` | Per-app config, state and cache directories |
| `/terminal` | `resolveTerminal`, `resolveRunnerOptions`, `TerminalState`, `RunnerFlags`, `ResolvedRunnerOptions` | Colour, interactivity and CI rules; global flags to runner options |
| `/update-check` | `startUpdateCheck`, `UpdateCheck`, `UpdateCheckOptions`, `UpdateCheckFetch`, `updateCheckOptOutVariable` | Cached, non-blocking npm `latest` check with a stderr notice |
| `/completion` | `renderCompletion`, `fromCommander`, `fromCac`, `completionInstructions`, `CompletionSpec`, `CompletionResult`, `CompletionShell`, `CompletionError` | bash, zsh and fish completion scripts from a commander or cac program or a hand-written spec |
| `/openapi` | `commandsFromOpenApi`, `CommandsFromOpenApiOptions`, `OpenApiCall`, `OpenApiCallInput`, `OpenApiCallResponse`, `OpenApiProgram`, `OpenApiGenerationError`, `OpenApiCommandError`, `OpenApiErrorCode` | [Generate Commander commands from an OpenAPI 3.1 contract](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/openapi.md) and call them through your API client |
| `/client` | `createApiClient`, `ApiClient`, `ApiClientConfig`, `ApiRequestOptions`, `ApiResponse`, HTTP errors | Authenticated HTTP requests |
| `/ui` | `ui`, `Spinner` | Compatibility terminal helpers |
| `/stdio` | `readJsonStdin`, `writeJsonStdout`, `InvalidJsonStdinError` | One-document JSON pipes |
| `/prompt` | `prompt`, `createPrompt`, `PromptApi`, `PromptOptions`, `PromptInputError` | Interactive input; non-interactive prompts throw `CLIFN_PROMPT_NON_INTERACTIVE` |

`/openapi` also exports `OpenApiBodyInput`, `OpenApiQueryValue`, `OpenApiCommanderOption`, `OpenApiProgramAncestor`, and `MAX_PROBLEM_DETAIL_LENGTH`.

## CLI OAuth

```ts
import { createCliAuth } from "@clifn/core/auth";

const auth = createCliAuth({ appName: "my-app" });
const result = await auth.login({
  issuer: "https://auth.example.com",
  clientId: "my-app-cli",
  resource: "https://api.example.com",
  scopes: ["memotron:read"],
  flow: "device",
});
```

Emit `result` from your JSON login command. It contains `account` and `scopes`. Supply `resolveAccount` to look up the account with your API. The account is `null` without a resolver. Device instructions and the browser sign-in URL go to stderr. Open that URL manually if the browser fails to launch. For browser login, use `flow: "browser"` and register `http://127.0.0.1/oauth/callback` for your public client. The CLI selects the port. Use the API's resource identifier for AuthFn providers. The token response must include `expires_in` as a positive integer number of seconds. Login attempts to revoke recognizable credentials in an invalid token response before reporting `invalid_response`. If credentials from an unsuccessful login could not be revoked, the client reports `revocation_unavailable` alongside the original error.

Call `auth.getAccessToken()` before an authenticated request so it can refresh near expiry. After a 401, pass `{ rejectedToken: token }` to `getAccessToken()` before retrying once. The retry accepts the current token or the token from the latest rotation of that session. If it throws `session_changed`, stop the retry because the saved token no longer matches. A recognized OAuth 4xx refusal other than `invalid_grant`, or an explicit `temporarily_unavailable` response, allows a later refresh. A lost response or other server failure requires a new login and keeps the saved credentials available for revocation. If a rotation returns an invalid token response or fails to save, the client attempts to revoke recognizable credentials from the response and retains any it could not revoke for cleanup. If the issuer rejects the grant with `invalid_grant` or an access-only session needs renewal, the client attempts to revoke the access token and throws `login_required`. If revocation remains retryable, the saved bearer can only be used for revocation through logout or re-login. Keep tokens private.

The app stores one OAuth session under `clifn:<appName>` in the OS keychain. If the client cannot read the keychain before creating an entry, it saves the session to the app's private `credentials` file without attempting a native write or recording a new key for cleanup. The client also uses the private file if a keychain write fails. The credential profile name `clifn-oauth` is reserved. If a legacy profile uses that name, move it to another name before signing in.

Re-login revokes the superseded grant before installing the new session. If the previous keychain entry is missing or unreadable, re-login reports `revocation_unavailable`. A missing entry allows the client to save the replacement in the keychain if the write succeeds. An unreadable keychain or a failed write sends the replacement to the private credentials file. If the issuer rejects bearer revocation with `unsupported_token_type`, re-login installs the replacement and reports `revocation_unsupported`. If refresh-token revocation succeeds but the bearer revocation fails with a retryable error, re-login installs the replacement and reports `revocation_unavailable`. The previous bearer may remain valid until expiry. The client keeps it through refresh rotations solely for revocation on the next logout or re-login. The credential file retains retired native key identifiers until deletion succeeds or the keychain confirms an entry is absent. This includes attempted writes whose outcome could not be confirmed. Login and token retrieval retry cleanup under the session lock and report `keychain_cleanup_incomplete` while entries remain. Warnings go to stderr by default. Supply `onRevocationWarning` to receive each as a `CliAuthError`. The login result contains only `account` and `scopes`.

`auth.logout()` revokes the saved grant and clears the session. Before starting revocation, logout and re-login mark the session as requiring sign-in so an interruption cannot leave a revoked token available for API calls. If the keychain cannot be read, logout throws `revocation_unavailable` and keeps the profile. Restore access to the keychain and retry logout. If the entry is missing, logout clears the session and throws `revocation_unavailable`. If the issuer does not support bearer revocation, logout clears the session and throws `revocation_unsupported`. A retryable bearer revocation failure after successful refresh-token revocation throws `revocation_unavailable` and keeps the bearer for another logout attempt. The bearer may still be valid until expiry. Call `auth.logout({ revoke: false })` to clear local credentials without contacting the issuer. Both logout modes retry outstanding native deletes. After clearing the active session, logout retains only the affected native key identifiers if deletion could not be confirmed. It throws `keychain_cleanup_incomplete` so you can restore keychain access and retry. If logout also reports a revocation warning, it uses the revocation code and includes both messages.

See the [package export map](https://github.com/21nCo/superfunctions/blob/dev/clifn/core/package.json), [source files](https://github.com/21nCo/superfunctions/tree/dev/clifn/core/src), and the task-oriented guides for behavior, defaults, and failure modes.
