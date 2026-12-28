# FileFn Python SDK

The **FileFn Python SDK** is a powerful library for implementing robust file management capabilities in your Python applications. It provides a complete "backend-in-a-box" for handling file uploads, storage abstraction, metadata management, processing pipelines (like image thumbnails), and secure sharing.

Designed to integrate seamlessly with the [Superfunctions](https://github.com/21nCo/superfunctions) ecosystem, it delegates persistence and storage to pluggable adapters.

## Features

- **Chunked & Resumable Uploads:** Built-in support for creating upload sessions, handling multi-part uploads, and verifying completion.
- **Storage Abstraction:** Works with any `StorageAdapter` (S3, GCS, Azure, Local, etc.) provided by Superfunctions.
- **File Processing:** Extensible processing pipeline. Includes a built-in **Thumbnail Processor** for on-the-fly image resizing.
- **Deduplication:** Optional content-addressable storage logic to avoid storing duplicate files.
- **Security & Permissions:**
  - **Signed URLs:** Secure upload and download links.
  - **Grants System:** Fine-grained permissions (read/write/delete/share) for users/tenants.
  - **Policies:** Define storage and access policies.
- **Sharing:** Generate secure, expiring share links for public or restricted access.
- **Observability:** Built-in event emitter for tracking file operations.

## Installation

```bash
pip install filefn
```

FileFn needs Python 3.11 or later and Pillow 13.0.0 or later (the first Pillow release without known image decoder advisories).

## Quick Start

The core of the library is the `FileFn` class, initialized via `create_file_fn`. You need to provide database and storage adapters.

### 1. Setup & Initialization

```python
import asyncio
from filefn.server import create_file_fn, FileFnConfig
from filefn.processing.processors.thumbnail import create_thumbnail_processor, ThumbnailConfig

# Import adapters from your specific implementation or mocks
# from superfunctions.db.memory import MemoryAdapter
# from superfunctions.storage.local import LocalStorageAdapter

async def main():
    # 1. Initialize Adapters (replace these placeholders with real implementations)
    db_adapter = ...
    storage_adapter = ...

    # 2. Configure FileFn
    config = FileFnConfig(
        db=db_adapter,
        storage=storage_adapter,
        namespace="my-app-files",
        
        # Optional: Enable image thumbnail generation
        processing={
            "enabled": True,
            "processors": [
                create_thumbnail_processor(ThumbnailConfig(
                    format="jpeg",
                    quality=80,
                    sizes=[
                        {"name": "thumb", "width": 150, "height": 150},
                        {"name": "preview", "width": 800, "height": 600}
                    ]
                ))
            ]
        },
        
        # Security settings
        signed_url_ttl_seconds=3600, # 1 hour
    )

    # 3. Create the Service
    filefn = create_file_fn(config)

    # Now you can use filefn to manage files
    print("FileFn Service initialized!")

if __name__ == "__main__":
    asyncio.run(main())
```

### 2. Handling Uploads

FileFn uses a session-based approach for uploads (similar to S3 Multipart Uploads) to handle large files reliably.

```python
# 1. Create an Upload Session
session_input = {
    "fileName": "vacation_photo.jpg",
    "mimeType": "image/jpeg",
    "size": 1024 * 1024 * 5, # 5MB
    "ownerId": "user_123",
    "policy": "default"
}
# ctx is a context object, usually containing request/auth info
ctx = {} 
session = await filefn.create_upload_session(session_input, ctx)
print(f"Session created: {session['uploadSessionId']}")

# 2. Client uploads parts using signed URLs provided in the session...
# (The client would PUT data to session['parts'][0]['url'], etc.)

# 3. Complete the Session (after client finishes uploading)
await filefn.complete_upload_session({
    "uploadSessionId": session['uploadSessionId']
}, ctx)

print("Upload complete & file created!")
```

### 3. Listing & Downloading

```python
# List files for a specific owner
files = await filefn.list_files({
    "limit": 20
}, ctx)

for f in files["files"]:
    print(f"File: {f['name']} ({f['size']} bytes)")

# Get a download URL (Signed URL)
file_data = await filefn.get_file({"fileId": files["files"][0]["fileId"]}, ctx)
print(f"Download URL: {file_data['downloadUrl']}")
```

### 4. Serving proxy downloads

When storage cannot sign download URLs, `file_service.get_download_url` and
`download_via_share_link` return a proxy URL on your own origin
(`/proxy/files/{fileId}/download`, `/proxy/files/{fileId}/versions/{versionId}/download`
and `/proxy/share-links/{token}/download`). Your app serves those routes. The stored
content type is whatever the uploader declared, so serve them through the opt-in
response helpers rather than the raw streams:

```python
from fastapi import Request
from fastapi.responses import StreamingResponse
from filefn.server import is_anonymous_principal

@app.get("/proxy/files/{file_id}/download")
async def proxy_file(file_id: str, request: Request):
    ctx = await authenticate(request)  # your auth; this route requires a signed-in user
    download = await filefn.get_file_download_response({"fileId": file_id}, ctx)
    return StreamingResponse(download.stream, status_code=download.status, headers=download.headers)

@app.get("/proxy/files/{file_id}/versions/{version_id}/download")
async def proxy_file_version(file_id: str, version_id: str, request: Request):
    ctx = await authenticate(request)
    download = await filefn.get_file_download_response({"fileId": file_id, "versionId": version_id}, ctx)
    return StreamingResponse(download.stream, status_code=download.status, headers=download.headers)

@app.get("/proxy/share-links/{token}/download")
async def proxy_share(token: str, request: Request):
    ctx = await optional_auth(request)  # principalId is None for a signed-out caller
    download = await filefn.get_share_link_download_response(
        {"token": token, "isAuthenticated": not is_anonymous_principal(ctx.principalId)}, ctx
    )
    return StreamingResponse(download.stream, status_code=download.status, headers=download.headers)
```

Derive `isAuthenticated` with `is_anonymous_principal`, never by comparing
`principalId` with one value: a missing (`None`), empty or `"anonymous"` principal is
unauthenticated, and a link created with `requiresAuth` must then answer 401. Leaving
`isAuthenticated` out treats the caller as unauthenticated.

Map a `FileFnError` to its `status` as you do for other FileFn calls. Each helper
returns a `ProxyDownloadResponse` (`status`, `headers`, `stream`); send its headers
unchanged and do not add your own `Content-Type` or `Content-Disposition`:

- Only `INLINE_SAFE_CONTENT_TYPES` (raster images, PDF, plain text, common audio and
  video) are served inline, labelled with their normalised type. HTML, SVG, XML,
  script, any unknown or malformed type, and a list of types are served as an
  `attachment` labelled `application/octet-stream`.
- Every response has `X-Content-Type-Options: nosniff` and a sandboxing
  `Content-Security-Policy` (PDF gets the same policy without `sandbox`, which the
  browsers' PDF viewers refuse).
- Every `ProxyDownloadResponse` has `Cache-Control: private, no-store`
  (`PROXY_DOWNLOAD_CACHE_CONTROL`), so no shared cache stores an authorized download and
  no cache replays a share download after the link is revoked, expires or reaches its
  download limit. `build_download_headers` alone does not add it.
- `Content-Disposition` carries an ASCII `filename` and an RFC 5987 `filename*`,
  capped at `MAX_CONTENT_DISPOSITION_LENGTH` (512) characters with the extension kept.
- The file route reads under the same rules as `get_file` (authorizer and read
  grants) and labels a version by its own stored type. The share route applies the
  link's revocation, expiry, download limit and `requiresAuth` checks and counts one
  download. Headers are built before storage is opened or the download is counted.

These rules match the TypeScript server's proxy routes (`buildDownloadHeaders`).
`build_download_headers`, `build_proxy_download_response`, `content_disposition` and
`is_inline_safe_content_type` are exported from `filefn.server` for hosts with their
own routes. The existing descriptors and `get_download_stream` results keep their
shape and still carry the stored type; do not serve those raw.

## Configuration Options

The `FileFnConfig` model accepts the following parameters:

| Parameter | Type | Description |
|-----------|------|-------------|
| `db` | `Adapter` | **Required.** Database adapter instance. |
| `storage` | `StorageAdapter` | **Required.** Storage adapter instance. |
| `namespace` | `str` | Table prefix for database (default: `'filefn'`). |
| `policies` | `List[Policy]` | Custom storage/access policies. |
| `processing` | `ProcessingConfig` | `enabled`, `processors`, `flow_fn`, `max_file_bytes` (alias `maxFileBytes`) and `max_artifact_bytes` (alias `maxArtifactBytes`); see [Processing limits](#processing-limits). |
| `authorizer` | `Authorizer` | Optional custom authorization logic. Its read decision (with read grants) also decides who may list and download a file's artifacts. Only a literal `True` from `can_read` allows; the defaults apply only when it is `None`. |
| `quota` | `QuotaProvider` | Optional quota management provider. |
| `signed_url_ttl_seconds` | `int` | TTL for generated signed URLs (default: `900`). |
| `upload_session_ttl_seconds` | `int` | TTL for pending upload sessions (default: `86400`). |

## Schema upgrades

`get_schema()` reports the table layout FileFn expects; its `version` rises whenever that layout changes. Apply each upgrade to the database before any upgraded worker accepts uploads.

- **Version 2** adds a nullable string column `generationId` to both `files` and `fileVersions` (named with your `namespace` prefix). Add both columns before deploying: upload completion writes the field to both tables, and an adapter whose table lacks the column fails the insert. Stop every pre-upgrade worker before upgraded workers accept uploads. Rows written earlier keep a null `generationId` and stay readable; the next upload into an unstamped `files` row assigns it a `gen_legacy_` stamp. See the artifact rules under ProcessingService below.

## Processors

### Thumbnail Processor

Automatically generates image thumbnails upon upload completion.

```python
from filefn.processing.processors.thumbnail import create_thumbnail_processor, ThumbnailConfig

processor = create_thumbnail_processor(ThumbnailConfig(
    sizes=[
        {"name": "small", "width": 100, "height": 100},
        {"name": "large", "width": 1024, "height": 1024}
    ],
    format="webp", # 'jpeg', 'png', 'webp'
    quality=90
))
```

### Processing limits

Processors read untrusted uploads, so their input is bounded before anything is decoded:

| Limit | Default | Where it is set | Checked |
|-------|---------|-----------------|---------|
| Source bytes | 50 MiB (`DEFAULT_MAX_SOURCE_BYTES`) | `ProcessingConfig.max_file_bytes` / `ProcessingServiceConfig.max_file_bytes` | Against the declared size before the file record or its policy is looked up, storage is opened or any processor runs (a failing lookup cannot make this refusal retryable), then while the source is read; the read stops at the first chunk past the limit. |
| Artifact bytes | 200 MiB (`DEFAULT_MAX_ARTIFACT_BYTES`) | `ProcessingConfig.max_artifact_bytes` (alias `maxArtifactBytes`) / `ProcessingServiceConfig.max_artifact_bytes` | As each artifact is read from its processor's result: its data's size (text at its UTF-8 size) is charged before it is validated or copied, and again at its exact size once copied. A job holds its processors' artifacts in memory until every processor has run, and their data may total at most this many bytes. A job over it releases what it held, publishes nothing and is refused like any other input over a limit (the same input gives the same output). Once a refusal is known (including one that work a processor left running records), what the job held is released and no further artifact is held. |
| Image pixels | 100,000,000 (`MAX_INPUT_PIXELS`, the same ceiling as `@filefn/processing`) | Fixed | From the image header, before the thumbnail and image transform processors decode it. Only the PNG, JPEG, WebP, GIF and TIFF loaders are used, whatever the bytes claim to be. Loaders that size a canvas while opening are checked first: a WebP canvas from its header, and a GIF's logical screen from its header and its first-frame canvas from a dry run of Pillow's own GIF parser that reads the same blocks `Image.open` will read but sizes and fills nothing. Each is checked as soon as its dimensions are read (a frame's extent from the first 8 bytes of its descriptor, as Pillow sizes it), so a GIF cut short after them is still refused by them. Pillow's process-wide settings (`Image.MAX_IMAGE_PIXELS` and the warning filters) are read, never changed, so other threads always see the host's own policy. Where the host's stricter policy refuses an image (a lower threshold, or bomb warnings made errors), that is reported as the same pixel refusal, never as a decoder failure. |
| PDF pages | 100 (`DEFAULT_MAX_PDF_PAGES`) | `PdfPreviewConfig.maxPages` | Twice before any page is rasterized. First a structural preflight reads the document as a PDF reader does: its cross-reference sections from the last `startxref`, newest first along `/Prev` (classic tables, cross-reference streams with the PNG None and Up predictors, and hybrid files), the catalog the newest trailer names, and each page-tree object at the offset its newest entry gives or at the index that entry gives inside the stored or Flate object stream it names, with `/Kids` held in array objects followed. Stream bodies, superseded revisions and objects no entry points to are never read as objects, and a stream's indirect `/Length` is resolved through its entry. Integers may be written with a sign (ISO 32000-1 7.3.3), so `+3 0 R` and `/Length +120` read as their unsigned forms. The count is the larger of the tree's leaves and its `/Count`. Only the objects the page tree needs are read, each object (and each indirect integer such as a shared `/Length`) once, and counting stops as soon as the page count is known to exceed the ceiling. The work is bounded and linear in the source: a PDF that needs more than its budgets allow (16 MiB of decoded object-stream and cross-reference-stream bytes, 4,000,000 syntax tokens, examining more than twice the source's bytes plus 32 MiB (twice the source and the decoded-stream budget), as objects that overlap make it do, 131,072 non-empty cross-reference subsections, or 1,024 chained cross-reference sections) is refused as over a limit. A PDF whose structure cannot be resolved (no usable cross-reference data or catalog, a free or missing object, overlapping subsections or `/Index` ranges in one section, a table entry in use that its hybrid `/XRefStm` stream locates differently, a cycle, containers nested over 64 deep, an unsupported filter or predictor, or a negative integer where a count, length, offset or object number belongs) gets a placeholder preview and is never rasterized, with one exception: a permission-protected PDF whose page tree is encrypted is left to the opener when FileFn has checked, within the same budgets, that the newest trailer's `/Encrypt` is a dictionary object for the `/Standard` security handler with supported, consistent crypt filters for its streams and its strings (`/StmF` and `/StrF`, each absent or `/Identity`, or a `/CF` entry whose method is RC4 or AES-128 under revisions 2 to 4 and AES-256 under revisions 5 and 6; never an undefined or unknown crypt filter, or a `/CF` entry named `/Identity`; a filter's `/AuthEvent` is ignored, as ISO 32000-1 Table 25 says, and an indirect `/Length` is not followed), that `/P` is a signed 32-bit integer, that the trailer has an `/ID` (revisions 2 to 4), that the empty user password opens it (checked against `/U`: MD5 and RC4 for revisions 2 to 4 and SHA-256 for revision 5 with the standard library; revision 6 only when the optional `filefn[pdf]` extra installs `cryptography`; under revisions 5 and 6, with the extra, the file key `/UE` gives must also decrypt `/Perms` to its `/P` and `/EncryptMetadata`, and without it revision 5 rests on `/U` alone), and that an object stream the page tree needs holds its stream cipher's ciphertext (so streams are not `/Identity`; Flate data zlib rejects, or a stored header with a byte no header contains, with no or supported decode parameters, and for AES a 16-byte IV and whole blocks). Every other encrypted PDF, including one with a real user password, a forged or non-`/Standard` `/Encrypt`, or revision 6 without the extra, gets a placeholder and is never opened. An encrypted PDF whose page tree is readable is counted, and is then held to the same handler check (a document that encrypts only its strings passes it): one that fails it gets a placeholder, unless its count is over the ceiling, which is refused. The preflight's budgets bound FileFn's own work, not the opener's: the work an opener does to find such a document's `n_frames` (decrypting and inflating the object streams that hold its page tree) is held only by the opener's own resource limits, which are part of the decoder deployment policy below. The preflight is not authoritative on its own: a counted PDF, or an encrypted one left to the opener, is then opened only by a PDF opener the host registered with Pillow under the format ID `PDF` (never by an image loader), and the page count the opener reports decides. More pages (`n_frames`) than the ceiling is refused before any page loads, and an opener that reports no integer page count gives a placeholder, never a rasterized page. Its result is held to the pixel ceiling. Without a registered opener, the preview is a placeholder. |

Each of these settings (`max_file_bytes`, `max_artifact_bytes` and `maxPages`) must be a positive integer; anything else (zero, negative, `bool`, a string or a float) fails validation. An input over a limit is refused with `FILEFN_PROCESSING_INPUT_TOO_LARGE` (`INPUT_TOO_LARGE_ERROR`). Every processor runs before any artifact is stored, and once any processor refused the input (or its source read was refused) no processor's artifacts are stored, including those of a processor that never read the source. Every processor that reads the source sees the same refusal without storage being opened again. When a source turns out to be over the byte limit while it is read, its download stream is closed with a 2-second deadline; a close still running then is cancelled and the refusal is raised, so a stream that never finishes closing does not hold the job. Source reads belong to the job: the job waits for every read a processor started (including one in a task it did not await) to finish, or for any refusal to be known (the source refused, a processor refused in its call, or a refusal recorded since), whichever is first, before it decides what to publish, without cancelling any read (each one stays capped at the byte limit). A read that finds the source over the limit after its processor returned still refuses the job and that processor, and a refusal that work a processor left running records after the processor returned (such as a pixel check after a detached read) refuses that processor too, as long as it is recorded before the job decides; nothing is published. Once the processors have finished, the reader each one was given stops working: calling it afterwards raises a plain `RuntimeError` (not a refusal) without opening storage or returning bytes already read.

The refusal is terminal: the same input is refused again on every attempt. `ProcessingService.run_processing` returns `errors` (failures that may pass on another attempt, such as a storage read or write that failed), `rejections` (processors that refused the input over a limit) and `retryable`, which is true only when `errors` is not empty and nothing was refused. A queue worker should retry a job only when `retryable` is true. A job with any rejection emits `processing.failed` with `error` set to `FILEFN_PROCESSING_INPUT_TOO_LARGE` instead of `processing.completed`; other failures of that job are still listed under `errors`. A failure is listed by its text, cut to 1,024 characters, or by its exception type's name when its text cannot be rendered, so a failure that cannot be rendered never stops a refused job from settling. An error a processor returns in its result is copied as plain text, cut the same way, while the processor's result is read; a result whose error cannot be read that way fails that processor alone.

A refusal is recorded where it is detected, not inferred from what a processor raises. The service installs a fresh refusal recorder (a `contextvars.ContextVar`) around each processor call, and every limit check, including the source read, records its `ProcessingLimitError` there as it is created. A processor that met a refusal is refused whatever it then does: wrap it, raise it inside an exception group, replace it with another error, or catch it and return a result. Failures it raised beside the refusal (such as the other members of an `asyncio.TaskGroup` failure) are still listed under `errors`. A custom processor refuses an input the same way by raising `ProcessingLimitError` or by returning `ProcessorResult(success=False, artifacts=[], error=INPUT_TOO_LARGE_ERROR)`; both are exported from `filefn.processing`. The recorder follows the processor's context: asyncio tasks (including `asyncio.TaskGroup` children) and `asyncio.to_thread` share it, but `loop.run_in_executor` does not copy the context. The built-in processors do not use executors; a custom processor that runs limit checks in one must start them with `contextvars.copy_context().run` (or use `asyncio.to_thread`). Each job's refusals are its own: a processor that runs another job through `run_processing` is not refused by that job's refusal, and a processor's recorded refusal decides its outcome whatever it returns (the result, including its `success`, `error` and each artifact's fields and `data`, is read in the same recorder scope before anything is published, so a refusal raised while it is read counts too, and failures raised beside it stay listed), while a result that is not a readable `ProcessorResult` (including an artifact whose fields do not validate, such as `data` that is not bytes, or a `bytes` subclass whose reported size differs from its data; such data is copied into plain `bytes` in that scope, so publishing it runs no processor code; and artifact `metadata` that is not plain JSON: a `dict` with string keys, `list` or `tuple`, `str`, `int`, finite `float`, `bool` or `None`, nested at most 32 levels and holding at most 10,000 values and at most 1,048,576 characters across its strings (keys and values) and the digits of its `int`s, both counted as visited (a value shared by reference counts each time it appears), which is copied there into exact values of those types before the artifact is validated; each ceiling is checked before the work it bounds, so a container longer than the values left is refused before its entries are read, and an `int` of more than 4,300 digits fails before it is rendered; a later processor cannot change what is stored and the artifact row never fails after its object is put; a field that fails validation is reported by name without rendering its value) is listed under `errors` for that processor alone. Each processor receives its own shallow copy of the job's `ProcessorInput` (with its own copy of the `metadata` dict; the values in it, which may be any objects, are shared and never deep-copied), and the source read, artifact rows and `processing.completed`/`processing.failed` events use the job's own `fileId`, `versionId` and `storageKey` whatever a processor changes on its copy.

A PDF opener a host registers must follow Pillow's plugin contract: its `_open` reads the document's structure only, sets `n_frames` to the document's page count, and leaves rasterization to `load()`. FileFn reads `n_frames` before it loads any page. Which PDF decoder a deployment registers is decoder deployment policy, outside this package.

## Architecture

FileFn is built on a modular architecture:

- **Core Service (`FileFn`):** Orchestrates all operations.
- **UploadSessionService:** Manages the lifecycle of multipart uploads.
- **FileService:** Handles file metadata (indexing, searching) and deletion.
- **ProcessingService:** Runs background jobs (processors) on new files and serves their artifacts. Artifact reads need a read check: `create_file_fn` passes the file service's `can_read_file`; a standalone `ProcessingServiceConfig` must set `can_read_file` (an async `(file, ctx) -> bool` that decides on the parent `FileRecord` whose artifacts are read), or every artifact read is refused. The parent is authorized before its artifact is read, and only artifacts of that parent's generation are listed or signed. Each files row gets a `generationId` when it is created, and upload completion stamps that id on the version it publishes; an artifact whose `versionId` is not a live version of the same file carrying the parent's `generationId` is treated as not found, even after newer uploads make that version historical. A version without a stamp (written before schema version 2) is accepted as the version the parent names as current; other unstamped versions are accepted only under a parent from before schema version 2 (no stamp, or a `gen_legacy_` one) and only when created no earlier than that parent. In a database shared with `@filefn/server`, that server's artifact rows carry their version's `generationId`, and one whose mark is missing or differs from its version's is treated as not found; artifacts this package writes have no mark and are accepted here, but `@filefn/server` does not return them for a file that has a mark, also after this package processes the file again. That server's internal rows (runs and object records) are never listed or signed. An adapter for such a shared database must return the `generationId` column of `fileArtifacts`, which `get_schema()` does not declare because this package never writes it. A download is checked again after signing, and a parent or artifact that changed meanwhile fails the request instead of returning a URL. A signed artifact URL stays valid for 900 seconds; access revoked after it is issued does not shorten that.
- **Adapters:** Decouples the logic from specific infrastructure (DB/Storage).

This design allows FileFn to run on your local machine, in a serverless function, or a dedicated container with equal ease.
