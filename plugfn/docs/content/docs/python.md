---
title: Python runtime
description: Assess the experimental Python surface per provider.
---

The Python `plugfn` package is an experimental baseline. The 0.0.1 release on PyPI ships GitHub and Slack providers; Linear, ClickUp and Gmail are in the repository source but not released yet. It does not match the full TypeScript provider surface.

```sh
pip install plugfn
```

The [Python source guide](https://github.com/21nCo/superfunctions/blob/dev/plugfn/python/README.md) shows its setup shape. Check the [Python section of Provider status](/docs/provider-readiness#python) for the providers it has, and don't assume parity with TypeScript.
