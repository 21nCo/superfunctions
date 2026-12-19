# Changelog

## 0.2.3

Redaction only masks more than 0.2.2; nothing it masked before becomes visible.

- `code`, `oauthCode`/`oauth_code`, `oAuthCode`, `authCode`/`auth_code` and
  `oAuthState` are masked as object fields, Map keys, URL query parameters and
  `key=value` text. Look-alikes such as `statusCode`, `errorCode`, `postcode`
  and `encode` stay visible (#823).
- `Authorization` and `Proxy-Authorization` payloads are masked to the end of
  the line under percent-escaped key spellings such as `%61uthorization` (#823).
- A last pass masks credential spans in free text (#830):
  - values of credential names written with `.`, `-` or `_` (`api.key=…`),
    with spaces inside a quoted name (`"api  key": "…"`), after a percent or
    JSON escape (`%20apiKey = …`, `code%3D…`), and inside JSON escaped up to
    four quoting levels;
  - credential command-line options with a separate value (`--token …`,
    `-password "…"`, JSON argv);
  - URL userinfo the URL parser does not reach, including userinfo cut off at
    the end of the text;
  - `Bearer` credentials of eight or more characters with a digit, `+`, `=`,
    `~` or two inner capitals, and `Basic` credentials that decode to a
    `user:password` pair (prose such as "Basic authentication" stays);
  - PEM private key bodies, GitHub (`ghp_` and the other `gh?_` forms,
    `github_pat_`), `glpat-`, `xox?-`, `sk-` and `spk_` tokens, AWS access
    key ids and JWTs, including one cut off by truncation.

## 0.2.2

- Browser-safe `@superfunctions/oauth-core/redaction` subpath (#543).
- Depends on `@superfunctions/oauth-storage` 0.1.2, whose AES-GCM token cipher
  requires a full 16-byte tag (#456).
