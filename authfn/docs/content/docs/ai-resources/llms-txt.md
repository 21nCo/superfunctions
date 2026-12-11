---
title: llms.txt
description: Static context files generated from the docs — drop into your assistant for one-shot RAG.
---

# llms.txt

[`llms.txt`](https://llmstxt.org/) is a convention for LLM-friendly project context. These docs publish two files:

- `https://authfn.com/docs/llms.txt` — a short index of every page.
- `https://authfn.com/docs/llms-full.txt` — the full documentation, including the API reference.

## Use it

Give the full-context URL to an assistant that accepts URLs:

```text
https://authfn.com/docs/llms-full.txt
```

If the full file is too large for your context budget, start from `llms.txt` and fetch the pages it links. Blog posts are not included.

These are static files. They don't give an assistant access to your own AuthFn deployment.
