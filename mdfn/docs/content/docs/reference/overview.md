---
title: Overview
description: "What MdFn guarantees about your Markdown, and how the packages fit together."
---

MdFn edits Markdown and keeps the Markdown as the thing you store. The parsed document is derived from it and can be rebuilt at any time. Comments, suggestions and review state live in a sidecar that you store alongside it; saving only the Markdown loses them (see [Saving](/docs/review-and-sidecar#saving)).

The packages come in layers. Parsing, transactions, rendering and extensions run anywhere. Browser editing, framework bindings and the styled UIFn controls sit on top. Persistence, collaboration and the search, asset and content bridges are separate packages you add when you need them.

## Guarantees

- No-edit import/export is byte-identical.
- Supported syntax has a semantic round trip.
- Visual edits normalize only the touched top-level source regions whenever
  their source spans remain mappable.
- Unsupported and disabled constructs survive as opaque nodes with
  diagnostics.
- Raw HTML is disabled by default.
- React, Svelte, Solid, and vanilla DOM share the same semantic controller.
- Comments, suggestions, review transitions, history references, and audit data live in a
  validated sidecar bound to the canonical source.
- The host authenticates the actor on its transport. It authorizes updates through
  its transport policy or an `authorizeUpdate` callback; accepted updates must match
  the document, schema, profile, protocol, and extension contract.
- Durable server operation is transactional; the explicit ephemeral mode is
  reserved for memory-backed tests and examples.

## Authoring surfaces

`@mdfn/components` exposes the framework-neutral toolbar, slash-command,
outline, diagnostics, asset, and editorial models. The React, Svelte, and Solid
component packages render the same model with UIFn. The vanilla DOM adapter and
all framework adapters share command, selection, undo/redo, file-drop, paste,
and source-fallback semantics.

The Svelte and Solid packages publish separate browser and server entry points; the React package ships one root entry that is safe to import during SSR.

## How it's tested

The test suite covers the official CommonMark examples, a seeded fuzz corpus, large documents and server-side rendering, and installs the packed packages into fresh React, Svelte and Solid apps that run in Chromium, Firefox, WebKit and a mobile viewport. The fixtures and checks for your own documents are in [`@mdfn/testing`](/docs/reference/testing).

See [source preservation](/docs/source-preservation), [extensions](/docs/extensions), [collaboration](/docs/collaboration) and [server and storage](/docs/server-and-storage) for the details of each guarantee.
