# Changelog

## 0.0.9

- A `cookies` call that a pre-request script makes after it has finished, for example from a timer, now fails straight away with `The script has already finished`. The cookie jar is not changed, and the script's result still applies.
