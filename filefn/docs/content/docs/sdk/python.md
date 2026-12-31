---
title: "filefn (Python)"
description: The Python kernel — create_file_fn, FileFnConfig, processors, providers.
---

# filefn (Python)

```bash
pip install filefn
```

PyPI has `filefn` 0.2.1 (Python 3.10+), which is behind the 0.3.1 source these pages describe. Until 0.3 is published, some APIs and limits on these pages may not match what `pip` installs. The package is alpha.

The Python `filefn` package is a one-to-one port of `@filefn/server`. Same routes, same envelopes, same error codes. The shape of the configuration is identical; the field names use `snake_case` to match Python conventions.

## `create_file_fn`

```python
from filefn.server import create_file_fn, FileFnConfig

filefn = create_file_fn(
    FileFnConfig(
        db=db_adapter,
        storage=storage_adapter,
        namespace="filefn",
        policies=[
            {
                "name": "public-image",
                "contentTypes": ["image/png", "image/jpeg"],
                "maxSizeBytes": 10 * 1024 * 1024,
                "visibility": "public",
            }
        ],
        signed_url_ttl_seconds=900,
        upload_session_ttl_seconds=86400,
    )
)
```

`filefn.router.handle(request)` is the same single-dispatcher contract.

## Configuration

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `db` | `Adapter` | required | `superfunctions.db.Adapter`. |
| `storage` | `StorageAdapter` | required | `superfunctions.storage.StorageAdapter`. |
| `policies` | `List[Policy]` | `[]` | Initial policies. |
| `auth` | `AuthConfig` | `{}` | `resolve_session`, `required`. |
| `quota` | `QuotaProvider` | None | Optional. |
| `namespace` | `str` | `"filefn"` | Table prefix. |
| `signed_url_ttl_seconds` | `int` | `900` | |
| `upload_session_ttl_seconds` | `int` | `86400` | |
| `processing` | `ProcessingConfig` | `{}` | `{enabled, processors, flow_fn, max_file_bytes, max_artifact_bytes}`. `max_file_bytes` (alias `maxFileBytes`) caps a processing source at 50 MiB by default; `max_artifact_bytes` (alias `maxArtifactBytes`) caps the artifact data one job holds at 200 MiB by default. |
| `dedup` | `Dict` | `{enabled: False}` | `{enabled}`. |

## `FileProvider` (programmatic API)

```python
session = await filefn.create_upload_session(
    {
        "fileName": "x.png",
        "mimeType": "image/png",
        "size": 100,
        "policy": "public-image",
        "ownerId": "user-123",
    },
    ctx={"principalId": "user-123", "tenantId": "default"},
)

await filefn.complete_upload_part(
    {"uploadSessionId": session["uploadSessionId"], "partNumber": 1, "etag": "abc", "size": 100},
    ctx,
)

result = await filefn.complete_upload_session(
    {"uploadSessionId": session["uploadSessionId"]},
    ctx,
)
# result["fileId"], result["versionId"]
```

## Bundled processors

```python
from filefn.processing.processors.thumbnail import (
    create_thumbnail_processor,
    ThumbnailConfig,
)

thumb = create_thumbnail_processor(
    ThumbnailConfig(
        sizes=[
            {"name": "thumb", "width": 256, "height": 256},
            {"name": "preview", "width": 1024, "height": 1024},
        ],
        format="jpeg",
        quality=80,
    )
)
```

The Python package ships the same processor catalog as `@filefn/processing`:

- `create_thumbnail_processor`
- `create_pdf_preview_processor`
- `create_compression_processor`
- `create_ocr_processor`
- `create_image_transform_processor`
- `create_video_processor` (provider-pluggable)
- `create_audio_processor` (provider-pluggable)

Processing input is bounded before it is decoded: sources over `max_file_bytes` (50 MiB by default) are refused while they are read, images over 100,000,000 pixels are refused from their header, and PDFs over `PdfPreviewConfig.maxPages` (100 by default), or whose page count needs more work than the bounded preflight allows, are refused before any page is rasterized. A PDF is rasterized only when a host-registered Pillow PDF opener reports its page count (`n_frames`) within the ceiling. An encrypted PDF reaches that opener only when FileFn has checked that it uses the `/Standard` security handler with supported crypt filters for both its streams and its strings and opens with an empty user password (revisions 2 to 5 with the standard library; revision 6, AES-256, only with the optional `filefn[pdf]` extra, which installs `cryptography` and also checks a revision 5 or 6 file's `/Perms`). Every other encrypted PDF gets a placeholder preview and is never opened. The opener's own work to count such a PDF's pages is bounded by the opener, not by FileFn; the source size cap, the page ceiling before any page loads and the pixel ceiling still apply. A job's artifacts are held in memory until every processor has run; together their data may hold at most `max_artifact_bytes` (alias `maxArtifactBytes`, 200 MiB by default), and a job over it is refused the same way. A refusal reports `FILEFN_PROCESSING_INPUT_TOO_LARGE`, stores no artifact from any processor of the job, and is terminal: `run_processing` returns it under `rejections` with `retryable` false and emits `processing.failed`, so a queue worker does not retry it. The Python package needs Python 3.11 or later and Pillow 13.0.0 or later. Artifact `metadata` a processor returns must be plain JSON (a `dict` with string keys, `list` or `tuple`, `str`, `int`, finite `float`, `bool` or `None`), nested at most 32 levels, with at most 10,000 values, 1,048,576 characters and `int`s of at most 4,300 digits. Other metadata, such as a `datetime`, `Decimal`, `set` or `bytes` value, fails that processor alone: it is listed under `errors` and none of its artifacts is stored. Like any other processor failure it leaves the job retryable only when nothing refused the input: a refusal by any processor or by the source read still makes the job terminal. Convert such values in the processor (for example a `datetime` to an ISO 8601 string).

## Events

The Python event emitter mirrors the TS one:

```python
@filefn.events.on("file:uploaded")
async def on_uploaded(event):
    print("uploaded", event["fileId"], event["versionId"])
```

## Errors

```python
from filefn.server.errors import FileFnError, ErrorCodes

try:
    await filefn.create_upload_session(...)
except FileFnError as error:
    if error.code == ErrorCodes.POLICY_NOT_FOUND:
        ...
```

## Mounting

See [Quickstart › FastAPI](https://filefn.com/docs/quickstart/fastapi) and [Quickstart › Flask](https://filefn.com/docs/quickstart/flask).

## When to pick Python over Node

The two kernels are interchangeable at the protocol layer. Pick Python when:

- the rest of your stack is Python (FastAPI / Django).
- you want to invoke processors directly from a Python data pipeline (e.g. Pillow + scikit-image).
- you're integrating with ML/CV tools that have first-class Python bindings.

Pick Node when:

- the rest of your stack is JavaScript / TypeScript.
- you want to share the kernel with a Bun / Workers edge deployment.

You can mix both — uploads go to Node, processing runs in Python — through the shared HTTP contract.
