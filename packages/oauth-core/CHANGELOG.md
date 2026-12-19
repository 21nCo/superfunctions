# Changelog

## 0.2.3

Redaction only masks more than 0.2.2; nothing it masked before becomes visible.

- `code`, `oauthCode`/`oauth_code`, `oAuthCode`, `authCode`/`auth_code` and
  `oAuthState` are masked as object fields, Map keys, URL query parameters and
  `key=value` text. Look-alikes such as `statusCode`, `errorCode`, `postcode`
  and `encode` stay visible (#823).
- `Authorization` and `Proxy-Authorization` payloads are masked to the end of
  the line under percent-escaped key spellings such as `%61uthorization` (#823).
- A last pass masks credential spans in free text: credential names written
  with `.`, `-` or spaces or around percent escapes, values inside escaped
  JSON, credential command-line options with a separate value, URL userinfo
  the URL parser does not reach, `Bearer` and `Basic` credentials, PEM private
  key bodies, common provider token prefixes, AWS access key ids and JWTs
  (#830).

## 0.2.2

- Browser-safe `@superfunctions/oauth-core/redaction` subpath (#543).
