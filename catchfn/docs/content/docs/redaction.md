---
title: "Redaction"
description: "The helpers that redact URLs, headers, objects and strings before evidence leaves the page."
---

- `redactUrl(url, sensitiveParams?)` removes authority credentials, replaces sensitive query
  values (`token`, `key`, `secret`, `password`, `api_key`, `access_token`,
  `auth`, case-insensitive, plus any names in `sensitiveParams`) with `[REDACTED]`, redacts a fragment that names a
  token, secret, password or API key, keeps relative URLs relative and returns
  `[REDACTED_URL]` for a URL it cannot parse.
- `redactHeaders(headers)` redacts `authorization`, `cookie`, `set-cookie`,
  `x-api-key`, `x-auth-token` and `x-access-token`, case-insensitive.
- `redactObject(value, customPatterns?)` snapshots a value and redacts the values of keys
  that match a secret pattern (`password`, `passwd`, `pwd`, `secret`, `token`,
  `api_key`, `access_key`, `auth`, `credit_card`, `card_number`, `cvv`, `ssn`,
  `social_security`, case-insensitive, plus any `customPatterns` regular
  expressions), plus URLs under `url`/`href` keys; the redacted result keeps the 10 KB bound.
- `redactString(text)` masks card numbers.
