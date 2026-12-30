# Changelog

## Unreleased

- Mask complete multiline credential arrays with single-quoted elements, give
  bare and quoted credential names independent bracket scan budgets, and mask
  command-line credentials after escaped line breaks without shortening masks.
- Hide credentials before a long text is shortened to `maxStringLength`.
- Return only the redaction marker for a text with a word of several million
  characters that the patterns cannot scan. An empty marker gives `[REDACTED]`.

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
