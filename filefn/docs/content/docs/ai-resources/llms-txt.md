---
title: llms.txt
description: The two FileFn documentation context files for coding assistants.
---

# llms.txt

[`llms.txt`](https://llmstxt.org/) is a convention for LLM-friendly project context. These docs publish two files:

| URL | Content |
| --- | --- |
| `https://filefn.com/docs/llms.txt` | A short index of every documentation page, with links. |
| `https://filefn.com/docs/llms-full.txt` | The full documentation text. |

## Use as context

Give the full-context URL to an assistant that can fetch URLs. If it can't, download the file and attach it. If the full file is too large for your context budget, start from `llms.txt` and fetch the pages it links. Blog posts are not included.

These files don't give an assistant access to your FileFn server or create [MCP tools](https://filefn.com/docs/ai-resources/mcp).
