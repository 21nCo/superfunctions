# filefn

FileFn is a self-hosted file kernel you mount on the stack you already have: configure storage and a database
adapter, mount the router on your HTTP framework, and call it from typed clients on web, mobile and Python backends.
Uploads, versions, storage policies, share links and grants are built in; processing, deduplication, quotas and rate
limits are switched on in configuration. There is no vendor SDK, no per-GB egress markup and no lock-in.

## Install

<!-- include ../server/README.md#install -->

`import ... from "filefn"` gives the server kernel, `@filefn/server`, at the same version. FileFn has no command-line
tool, so this package has no command. For the browser, add `@filefn/client`.

## Quick start

<!-- include ../server/README.md#usage -->

## Schema generation

The Superfunctions CLI's schema discovery reads `@filefn/server`'s metadata, so a project that runs
`superfunctions generate-schema` depends on `@filefn/server` directly, at the same version as `filefn`.
Point the CLI's `libraries` config at a file that exports the `filefn()` declaration. Use that same
declaration to get the adapter schema and start the server.

## Documentation

- [Overview](../docs/content/docs/index.md) and [getting started](../docs/content/docs/getting-started.md)
- [Quickstarts](../docs/content/docs/quickstart/index.md) for Hono, Express, Bun, SvelteKit, Next.js, FastAPI, Flask
  and Swift
- [Features](../docs/content/docs/features/index.md): uploads, downloads, versions, policies, share links, grants,
  quotas, rate limiting, deduplication, processing and offline uploads
- [Adapters](../docs/content/docs/adapters/index.md) for storage, databases and processors
- [SDKs](../docs/content/docs/sdk/index.md)

## Packages

`filefn` is the front door; the scoped packages remain for installing one part.

| Package | What it is |
| --- | --- |
| `filefn` | The server kernel as `import "filefn"` |
| `@filefn/server` | The server kernel that `filefn` re-exports, at the same version |
| `@filefn/client` | Browser client: resumable and offline uploads, HEIC transcoding |
| `@filefn/processing` | Processing pipelines: thumbnails, PDF previews, OCR, image transforms, audio waveforms, video posters |
| `@filefn/viewer` | Framework-agnostic viewer resolution helpers |
| `@filefn/swift-bridge` | WKWebView bridge primitives for native-backed clients |
| `@filefn/admin` | Super Console administration capability for FileFn |

The Python kernel (`filefn` on PyPI) and the Swift client live in [filefn/python](../python) and
[filefn/swift](../swift).
