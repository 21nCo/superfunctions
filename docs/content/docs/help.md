---
title: Help
description: Check stability and releases, find documentation, and get help.
---

## Status and stability

The function directory shows the status each function declares in the project README. Use that status to guide adoption. Stable functions are the best starting point for production evaluation. Evaluate beta functions against your requirements and use alpha functions for early testing. A package or integration can be at a different stage from its function. [Functions](/docs/functions)

The package map shows what npm or PyPI reported at build time. A prerelease uses its listed channel. On npm, a reserved name may still resolve to a `0.0.0` placeholder, so check the map and registry before installing. [Package map](/docs/packages)

## Releases and upgrades

Use the release links in the package map to check available versions. With `0.x` packages, a minor release can change the API. A patch release can also do so for a `0.0.x` package. Pin a version you have tested and check the function's release notes and migration instructions before upgrading. [Repository releases](https://github.com/21nCo/superfunctions/releases)

## Where to ask

- Ask usage and integration questions in [GitHub Discussions](https://github.com/21nCo/superfunctions/discussions).
- Report a reproducible bug in [GitHub Issues](https://github.com/21nCo/superfunctions/issues). Include the package and version, runtime, what you expected, and a small reproduction with test data.
- Send security reports privately to [hello@21n.co](mailto:hello@21n.co).
