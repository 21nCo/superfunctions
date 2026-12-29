# Changelog

## Unreleased

A binding miss or a confirmed S3 `NoSuchKey` adds `Key` to `statObject` errors, while a 2xx or 416 from the ranged GET triggers another HEAD for metadata.
