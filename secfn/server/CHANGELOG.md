# Changelog

## 0.0.5

- The `@superfunctions/db` peer also accepts `^0.5.0` and `^0.6.0`. `^0.3.4` and `^0.4.0` work as before.
- It depends on `@secfn/core` 0.0.6 and `@superfunctions/middleware` 0.4.1, which accept the same versions. With middleware 0.4.1, a rate limit store that gives an answer of the wrong type makes the check fail instead of allowing the request.
