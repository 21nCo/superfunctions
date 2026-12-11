---
title: "@mdfn/filefn"
description: "Upload, reference and render files in Markdown through FileFn or your own storage."
---

```sh
npm install @mdfn/filefn @filefn/client
```

Markdown stores a durable `mdfn-asset:<provider>/<id>?document=<id>` link, never a delivery URL. When the page renders, resolve the link through `createAssetGateway(provider).resolve(reference, context)`: the gateway checks that the reference belongs to `context.documentId` and runs your `authorize` callback before the provider returns a URL. Calling `provider.resolve()` directly skips both checks. The gateway accepts `http`, `https` and relative URLs, plus `blob:` for a `pending-local` preview, and throws `MDFN_ASSET_URL_FORBIDDEN` for anything else. `renderHtml` does not resolve assets: on its own it renders each asset as a placeholder `<span data-mdfn-asset>`. To show the file, resolve the asset through the gateway first, then return `resolvedAssetRenderNode(asset)` from an extension's `render` hook for that asset node (the hook is synchronous). An image, audio or video node's `src` must pass the renderer's [image policy](/docs/reference/render) (`images`), and a download link's `href` its link policy (`links`). Their defaults allow only `http`, `https` and relative URLs (links also `mailto`), and anything else makes rendering throw `MDFN_EXTENSION_RENDER_URL_FORBIDDEN`. To show `blob:` previews, add `"blob"` to `images.allowedSchemes`, and to `links.allowedSchemes` for files that render as download links. `resolvedAssetRenderNode` works only for URLs the browser can load without extra headers: it throws `MDFN_ASSET_EMBED_HEADERS_UNSUPPORTED` when the resolved asset carries request headers, and `MDFN_ASSET_DELIVERY_URL_MISSING` when a ready asset has no URL. Handle header-bearing assets before rendering, for example by fetching the file with its headers and rendering an object URL.

```ts
import { createFileFnClient } from "@filefn/client";
import { createFileFnAssetProvider, createAuthoringAssetHandler } from "@mdfn/filefn";

const provider = createFileFnAssetProvider({
  client: createFileFnClient({ baseUrl: "/api/files" /* plus the rest of your FileFn config */ }),
  uploadPolicy: "document-images",
  resolveDocumentId: (fileId) => lookUpDocumentForFile(fileId), // from your FileFn upload metadata
  authorize: async (operation, reference, context) => {
    if (!(await canEdit(context.userId, context.documentId))) throw new Error("forbidden");
  },
});

const onSelectFiles = createAuthoringAssetHandler({ provider, context: { documentId, userId } });
// <MdfnEditorShell controller={controller} onSelectFiles={onSelectFiles} />
```

## Functions

| Function | Notes |
| --- | --- |
| `createFileFnAssetProvider({ client, uploadPolicy, resolveDocumentId, select?, authorize? })` | Provider backed by a [FileFn](https://filefn.com) client. `resolveDocumentId` must read the document id from FileFn's stored upload metadata, so a caller can't claim a file belongs to a different document. |
| `createAssetGateway(provider)` | Wraps any provider so every `select`, `upload`, `resolve` and `delete` checks that the reference belongs to `context.documentId` and calls `authorize` first. |
| `createAuthoringAssetHandler({ provider, context, separator? })` | An `onSelectFiles` handler for the editor shells. It uploads the files and returns their Markdown. If inserting fails, it deletes the uploads; if that fails too, it throws `MdfnAssetRollbackError` listing what's left. In 0.1.1 file names containing `[` (such as `diagram[1].png`) insert as text and a link instead of an asset: rename them before uploading. |
| `assetReferenceMarkdown(reference, alt?)` | The `![alt](mdfn-asset:…)` Markdown for a reference. Has the same 0.1.1 limit: an `alt` containing `[` doesn't parse as an asset. |
| `resolvedAssetRenderNode(asset)` | A render node for a resolved asset: image, audio, video, download link or placeholder. |
| `createMemoryAssetProvider(options)` | In-memory provider for tests and examples. Not durable. |

To use other storage, implement `MdfnAssetProvider`: `resolve` is required; `select`, `upload`, `delete` and `authorize` are optional.
