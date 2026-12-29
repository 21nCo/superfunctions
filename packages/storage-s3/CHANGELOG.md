# Changelog

## Unreleased

After a `statObject` 404, one ranged GET can confirm a matching `NoSuchKey`, while a 2xx or 416 triggers another HEAD for metadata.
