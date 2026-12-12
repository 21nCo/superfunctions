---
title: Integrations
description: "Optional bridges for assets, search, CMS content and AI edits."
---

The editor doesn't depend on any of these. Install a bridge only when you need it, and keep storage and access control in the service it connects to.

| Package | Use it to |
| --- | --- |
| [`@mdfn/filefn`](/docs/reference/filefn) | Store images and files with [FileFn](https://filefn.com) and reference them from Markdown with durable `mdfn-asset:` links. |
| [`@mdfn/searchfn`](/docs/reference/searchfn) | Turn documents into search records, for example for [SearchFn](https://searchfn.com). |
| [`@mdfn/contentfn`](/docs/reference/contentfn) | Store Markdown in a CMS field or JSON column with its parsing profile, and migrate older rich-text content. |
| [`@mdfn/ai`](/docs/reference/ai) | Check an edit proposed by a model and apply it as a normal undoable change or a review suggestion. |

They work on the same Markdown the editor holds. `@mdfn/ai` applies its changes through the controller, so they go through undo history and the review sidecar like any other edit. `@mdfn/filefn` returns Markdown for your editor to insert, `@mdfn/searchfn` only reads the document, and `@mdfn/contentfn` packs it for storage.
