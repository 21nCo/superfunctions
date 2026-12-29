---
title: Tooling
description: Choose tools for schemas, administration, documentation, verification, and project inspection.
---

These packages support a Superfunctions project from the terminal, the operator console, the docs site, or a verification job.

| Package | Use it to |
| --- | --- |
| [CLI](/docs/packages/tooling/cli) | Initialize project configuration, validate it, and generate schemas or migrations. |
| [Admin](/docs/packages/tooling/admin) | Describe operator capabilities and expose enabled operations through policy-aware dispatch. |
| [Docs Theme](/docs/packages/tooling/docs-theme) | Maintain a React and Fumadocs site built with the older documentation system. |
| [Evidence](/docs/packages/tooling/evidence) | Check that a verification result applies to a particular commit and is still current. |
| [Feature Map](/docs/packages/tooling/feature-map) | Describe what to verify for a feature and identify features affected by changed paths. |
| [Project](/docs/packages/tooling/project) | Read a project's configuration, installed libraries, and initialization calls from your own tooling. |

Feature Map describes the checks a feature needs. Evidence records the result of a run. Project reads the Superfunctions setup, while the CLI provides commands for operating that setup.

The [package directory](/docs/packages) shows release status. [The common pattern](/docs/common-pattern) shows how an app declares and starts a function.
