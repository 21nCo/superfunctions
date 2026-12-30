# Changelog

## 0.0.9

- A `cookies` call that a pre-request script makes after it has finished, for example from a timer, now fails straight away with `The script has already finished`. The cookie jar is not changed, and the script's result still applies.
- Request fields and cookie arguments that a pre-request script sets take text, numbers, `true`, `false`, `null`, dates and flat lists of these, and an address can also be a `URL` object. Other values, such as an object as a body, header or cookie value, now fail with an error that names the field, so turn an object into text first, for example with `JSON.stringify`.
