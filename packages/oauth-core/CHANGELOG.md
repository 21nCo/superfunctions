# Changelog

## Unreleased

- Use the full free-text scan to hide recognized credential values that cross
  the `maxStringLength` cut before returning the shortened text, keeping the
  ellipsis when an option value reaches the cut.
- Mask recognized command-line option values after escaped line breaks or
  tabs.
- Give bare credential names and quoted names containing spaces separate
  bracket scan budgets. Mask whole multiline arrays and objects when the
  opening bracket reaches the free-text scan, as in `api.key=` and
  `"api key":`, including single-quoted elements on new lines and adjacent
  `+` concatenation.
- Return only the redaction marker, clipped to the length limit, when a
  free-text scan runs out of stack on a word of several million characters.
  An empty marker gives `[REDACTED]`.

Multiline values under `password`, `api_key`, `client_secret`, `auth_code`,
or `authorization` can stay partly visible, and quoted option values that
start with a blank or punctuation after an escaped separator can stay visible.

## 0.2.3

Redaction masks more; nothing 0.2.2 masked becomes visible. The README
section "Browser-safe redaction" gives an overview.

- More credential key names: `oauthCode`/`oauth_code`, `oAuthCode`,
  `authCode`/`auth_code` and `oAuthState` wherever keys are checked, and
  `code` now also as an object field or Map key (it was already masked in URL
  query parameters and `key=value` text). Look-alike names such as
  `statusCode` are not treated as credential keys (#823).
- Percent-escaped spellings of the `Authorization` and `Proxy-Authorization`
  keys in text, such as `%61uthorization` (#823).
- A final pass over strings that masks credential spans in free text, such as
  values of dotted or escaped credential names, credential command-line
  options, URL userinfo, `Bearer` and `Basic` credentials, PEM private keys,
  well-known token formats and JWTs (#830).

## 0.2.2

- Browser-safe `@superfunctions/oauth-core/redaction` subpath (#543).
- Depends on `@superfunctions/oauth-storage` 0.1.2, whose AES-GCM token cipher
  requires a full 16-byte tag (#456).
