# Changelog

## 0.0.6

- The `@superfunctions/db` peer also accepts `^0.5.0` and `^0.6.0`. `^0.3.0` and `^0.4.0` work as before.
- Directory scans include dotfiles. The defaults skip nested `.next` directories,
  and scans always skip `.git` directories. Finding context is redacted.
- The `@secfn/core/redaction` entry point exposes redaction helpers. The root
  package also exports client-address, IP address and key permission helpers.
