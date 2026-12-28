import asyncio
import math
import re
import secrets
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, List, Optional, Protocol, Set, Tuple, cast

from pydantic import BaseModel, Field, ValidationError

from ...processing.limits import (
    DEFAULT_MAX_ARTIFACT_BYTES,
    DEFAULT_MAX_SOURCE_BYTES,
    INPUT_TOO_LARGE_ERROR,
    ProcessingLimitError,
    record_refusal,
    recording_refusals,
    refusals_isolated,
)
from .. import errors
from ..events import (
    FileFnEventEmitter,
    ProcessingCompletedEvent,
    ProcessingFailedEvent,
    ProcessingStartedEvent,
)
from ..models import FileProviderContext, FileRecord
from ..policies import resolve_artifact_storage_target, resolve_storage_target
from ..routed_storage import get_storage_capabilities
from ..upload_sessions.service import LEGACY_GENERATION_PREFIX


class ProcessorInput(BaseModel):
    fileId: str
    versionId: str
    storageKey: str
    mimeType: str
    size: int
    fileName: str
    tenantId: Optional[str] = None
    metadata: Optional[Dict[str, Any]] = None


class ProcessorOutputArtifact(BaseModel):
    kind: str
    data: bytes
    mimeType: str
    storageKey: str
    metadata: Optional[Dict[str, Any]] = None


class ProcessorResult(BaseModel):
    success: bool
    artifacts: List[ProcessorOutputArtifact]
    error: Optional[str] = None


class Processor(Protocol):
    name: str
    supportedMimeTypes: List[str]

    async def process(self, input: ProcessorInput, get_data: Callable[[], Any]) -> ProcessorResult: ...


class FlowFnQueue(Protocol):
    async def add(self, job: Any) -> Dict[str, Any]: ...


class FlowFnProvider(Protocol):
    def get_queue(self, name: str) -> Optional[FlowFnQueue]: ...


# Receives the parent file record that the artifact read will use, so the
# decision covers exactly the row whose artifacts are listed or signed.
ReadChecker = Callable[[FileRecord, FileProviderContext], Awaitable[bool]]


class ProcessingServiceConfig(BaseModel):
    db: Any
    storage: Any
    policies: Optional[Any] = None
    events: FileFnEventEmitter
    processors: List[Any] = []
    flow_fn: Optional[Any] = None
    namespace: str = "filefn"
    enabled: bool = True
    # Decides who may read a file, and so list and download its artifacts.
    # FileFn passes its file service's can_read_file, so the configured host
    # authorizer and read grants decide exactly as they do for the file. A
    # standalone service must pass one explicitly: without it every artifact
    # read is refused.
    can_read_file: Optional[ReadChecker] = None
    # The most bytes a processing source may have. Sources are read into
    # memory, so a larger one is refused while it is read, before any processor
    # decodes it, and the job is settled as a terminal rejection. A positive
    # integer; 50 MiB by default, as in the TypeScript service.
    max_file_bytes: int = Field(default=DEFAULT_MAX_SOURCE_BYTES, strict=True, ge=1)
    # The most bytes of artifact data one job may hold. Artifacts are held in
    # memory until every processor has run; a job whose processors return
    # more in total is refused as each artifact is held, publishes nothing and
    # is settled as a terminal rejection (the same input gives the same
    # output). A positive integer; 200 MiB by default.
    max_artifact_bytes: int = Field(default=DEFAULT_MAX_ARTIFACT_BYTES, strict=True, ge=1)

    class Config:
        arbitrary_types_allowed = True


class FileArtifactRecord(BaseModel):
    artifactId: str
    fileId: str
    versionId: str
    kind: str
    storageKey: str
    mimeType: str
    size: int
    metadata: Optional[Dict[str, Any]] = None
    createdAt: str


def _generate_id() -> str:
    return f"art_{secrets.token_urlsafe(12)}"


def _supports_processor(processor: Processor, mime_type: str) -> bool:
    if "*/*" in processor.supportedMimeTypes:
        return True
    return mime_type in processor.supportedMimeTypes


def _parse_timestamp(value: Any) -> Optional[datetime]:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _is_generation_version(version: Optional[Dict[str, Any]], file: FileRecord) -> bool:
    # A version belongs to the authorized generation of a file only if it is a
    # live version of that file id published into that exact files row. Upload
    # completion stamps each version with the generationId of the row it
    # created or conditionally updated, so a version keeps its generation when
    # it becomes historical, and one published late for a deleted row never
    # joins a row recreated under the same id, whatever its timestamp.
    if not version or version.get("fileId") != file.fileId:
        return False
    stamp = version.get("generationId")
    if stamp is not None:
        return bool(stamp == file.generationId)
    # An unstamped version (from before generation stamps, or a worker that does
    # not stamp yet) binds as the version the parent names as current. A parent
    # created with a stamp has no older unstamped versions of its own, so any
    # other is refused; a parent from before stamps keeps its history: versions
    # created no earlier than the parent.
    if version.get("versionId") == file.currentVersionId:
        return True
    if file.generationId is not None and not file.generationId.startswith(LEGACY_GENERATION_PREFIX):
        return False
    created = _parse_timestamp(version.get("createdAt"))
    parent_created = _parse_timestamp(file.createdAt)
    return created is not None and parent_created is not None and created >= parent_created


# Rows the TypeScript server keeps in fileArtifacts for its own bookkeeping: runs,
# and objects it is about to store, replaced or could not delete. They are
# never artifacts of a file.
_INTERNAL_KINDS = frozenset({"filefn.processing-run", "filefn.displaced-object", "filefn.upload-intent"})

# Every form of artifact id the TypeScript server has generated: 20 base32
# characters, or an 8-character time and up to 6 random characters. This
# server's ids (_generate_id) have 16 characters, so they never match.
_TYPESCRIPT_ARTIFACT_ID = re.compile(r"art_(?:[0-9a-hjkmnp-tv-z]{20}|[0-9a-z]{8}_[0-9a-z]{0,6})")


def _is_version_artifact(artifact: Dict[str, Any], version: Dict[str, Any]) -> bool:
    # Whether a row is an artifact of exactly this stored version. The
    # TypeScript server marks each artifact row with its version's mark. A row
    # left by a run for a deleted file keeps the old mark, or none when an
    # earlier release wrote it, even when the file was imported again under the
    # same ids; so a row that server wrote needs the version's own mark. This
    # server's writer sets no mark yet, so its rows bind by version id alone.
    if artifact.get("kind") in _INTERNAL_KINDS:
        return False
    stamp = artifact.get("generationId")
    if stamp == version.get("generationId"):
        return True
    return stamp is None and not _TYPESCRIPT_ARTIFACT_ID.fullmatch(str(artifact.get("artifactId")))


# How long a refused download may take to close. The refusal is raised once
# the close finishes or this deadline passes, whichever is first; a close still
# running then is cancelled and left to finish on its own.
_STREAM_CLOSE_TIMEOUT_SECONDS = 2.0

# Closes that outlived their deadline, referenced until they finish so they
# are not collected while running; their errors are consumed.
_pending_closes: Set["asyncio.Future[Any]"] = set()


def _settle_close(task: "asyncio.Future[Any]") -> None:
    _pending_closes.discard(task)
    if not task.cancelled():
        task.exception()


async def _close_stream(stream: Any) -> None:
    # Stops a refused download early where the adapter's stream can be closed.
    # The close is bounded: a storage stream that never finishes closing does
    # not hold the job. A cancellation of the caller still propagates.
    close = getattr(stream, "aclose", None)
    if close is None:
        return
    try:
        task = asyncio.ensure_future(close())
    except Exception:
        return
    _pending_closes.add(task)
    task.add_done_callback(_settle_close)
    try:
        await asyncio.wait({task}, timeout=_STREAM_CLOSE_TIMEOUT_SECONDS)
    finally:
        if not task.done():
            task.cancel()


# How far _independent_failures looks: exceptions along one cause/context
# chain, nested exception groups, and exceptions examined in all.
_FAILURE_CHAIN_DEPTH = 32
_FAILURE_GROUP_DEPTH = 8
_FAILURE_EXAMINED = 256


def _independent_failures(exc: BaseException) -> List[BaseException]:
    """The failures a refused processor raised beside its refusal, best effort.

    This only lists failures under `errors`; it never decides whether a job
    was refused (the refusal recorder does). A limit refusal, and an exception
    raised from or while handling one, is the processor's account of that
    refusal and is not listed; an exception group's members are examined one
    by one, as are the members of a group an exception was raised from. How
    far this looks is bounded.
    """
    found: List[BaseException] = []
    examined = 0

    def visit(error: BaseException, group_depth: int) -> None:
        nonlocal examined
        seen: Set[int] = set()
        current: Optional[BaseException] = error
        while current is not None and id(current) not in seen and len(seen) < _FAILURE_CHAIN_DEPTH:
            examined += 1
            if examined > _FAILURE_EXAMINED or isinstance(current, ProcessingLimitError):
                return
            if isinstance(current, BaseExceptionGroup):
                if group_depth < _FAILURE_GROUP_DEPTH:
                    for member in current.exceptions:
                        visit(member, group_depth + 1)
                return
            seen.add(id(current))
            current = current.__cause__ or current.__context__
        found.append(error)

    visit(exc, 0)
    return found


# The most characters of one failure's text a job lists.
_FAILURE_TEXT_CHARS = 1024


def _render_failure(exc: BaseException, fallback: Optional[str] = None) -> str:
    """An exception's text for a job's result, never raising.

    A processor's exception (or one it caused) may fail to render; then its
    type's name (or `fallback`) is listed instead, so a refusal is never lost
    to the text of a failure beside it. The text is cut to _FAILURE_TEXT_CHARS.
    """
    try:
        text = str.__str__(str(exc))
    except Exception:
        if fallback is not None:
            return fallback
        try:
            text = str.__str__(type.__getattribute__(type(exc), "__name__"))
        except Exception:
            text = "exception"
    if len(text) > _FAILURE_TEXT_CHARS:
        text = text[:_FAILURE_TEXT_CHARS] + "..."
    return text


def _failure_texts(exc: BaseException) -> List[str]:
    """The texts of the failures a refused processor raised beside its refusal."""
    try:
        failures = _independent_failures(exc)
    except Exception:
        failures = [exc]
    return [_render_failure(failure) for failure in failures]


_METADATA_DEPTH = 32
# The most values (containers, keys' values and scalars) one artifact's metadata
# may hold. Counted as visited, so a value shared by reference counts each time
# it appears, and a shared-reference structure cannot multiply the work. A
# container whose length exceeds what is left is refused before its entries
# are read.
_METADATA_NODES = 10_000
# The most characters one artifact's metadata may hold, across every string
# (keys and values) and the decimal digits of every int, counted as visited
# like values. With the value ceiling this bounds the copy's work and memory
# and the row's encoded size.
_METADATA_CHARS = 1_048_576
# The most decimal digits one metadata int may have: CPython's default
# conversion limit, fixed here so rendering stays cheap even on a host that
# raises or disables that limit.
_METADATA_INT_DIGITS = 4300
# An int of bit_length b has at least (b - 1) * log10(2) + 1 decimal digits, and
# at most one more, so the lower bound refuses a long int before it is rendered.
_LOG10_2 = math.log10(2)


class _MetadataBudget:
    __slots__ = ("values", "chars")

    def __init__(self) -> None:
        self.values = _METADATA_NODES
        self.chars = _METADATA_CHARS

    def fit_values(self, count: int) -> None:
        if count > self.values:
            raise ValueError(f"artifact metadata holds more than {_METADATA_NODES} values")

    def take_values(self, count: int) -> None:
        self.fit_values(count)
        self.values -= count

    def fit_chars(self, count: int) -> None:
        if count > self.chars:
            raise ValueError(f"artifact metadata holds more than {_METADATA_CHARS} characters")

    def take_chars(self, count: int) -> None:
        self.fit_chars(count)
        self.chars -= count


def _plain_metadata(value: Any) -> Any:
    """A detached copy of artifact metadata made only of exact JSON values: a
    dict with str keys, list, str, int, float (finite), bool and None.

    Publication stores this copy, so nothing a processor returned is serialized
    (or changed by a later processor) after the processor's refusal scope has
    closed. A value of any other type is a TypeError. Metadata nested deeper
    than _METADATA_DEPTH, holding more than _METADATA_NODES values or more than
    _METADATA_CHARS characters (strings and int digits), or holding an int of
    more than _METADATA_INT_DIGITS digits is a ValueError. Each limit is checked before the
    work it bounds: a container's length before its entries are read, a
    string's length before it is copied, an int's digit bound before it is
    rendered, so the copy never does more than the ceilings allow.
    """
    return _plain_metadata_value(value, 0, _MetadataBudget())


def _plain_str(value: str, budget: _MetadataBudget) -> str:
    budget.take_chars(str.__len__(value))
    return str.__str__(value)


def _plain_metadata_value(value: Any, depth: int, budget: _MetadataBudget) -> Any:
    budget.take_values(1)
    if value is None or type(value) is bool:
        return value
    if depth > _METADATA_DEPTH:
        raise ValueError(f"artifact metadata is nested deeper than {_METADATA_DEPTH} levels")
    if isinstance(value, str):
        return _plain_str(value, budget)
    if isinstance(value, int):
        number = int.__int__(value)
        # Its digits are bounded before it is rendered (within one of the
        # lower bound), then checked and counted as written.
        least = int(max(int.bit_length(number) - 1, 0) * _LOG10_2) + 1
        if least > _METADATA_INT_DIGITS:
            raise ValueError(f"artifact metadata holds an int longer than {_METADATA_INT_DIGITS} digits")
        budget.fit_chars(least)
        written = int.__repr__(number)
        if len(written) - (number < 0) > _METADATA_INT_DIGITS:
            raise ValueError(f"artifact metadata holds an int longer than {_METADATA_INT_DIGITS} digits")
        budget.take_chars(len(written))
        return number
    if isinstance(value, float):
        real = float.__float__(value)
        if not math.isfinite(real):
            raise ValueError(f"artifact metadata holds the non-finite number {real!r}")
        return real
    if isinstance(value, dict):
        # Each entry is at least one more value: refuse before reading them.
        budget.fit_values(dict.__len__(value))
        copied: Dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise TypeError(f"artifact metadata key of type {type(key).__name__} is not a string")
            plain_key = _plain_str(key, budget)
            if plain_key in copied:
                raise ValueError(f"artifact metadata repeats the key {plain_key!r}")
            copied[plain_key] = _plain_metadata_value(item, depth + 1, budget)
        return copied
    if isinstance(value, (list, tuple)):
        length = list.__len__(value) if isinstance(value, list) else tuple.__len__(value)
        budget.fit_values(length)
        return [_plain_metadata_value(item, depth + 1, budget) for item in value]
    raise TypeError(f"artifact metadata value of type {type(value).__name__} is not JSON")


def _validation_summary(exc: ValidationError) -> str:
    """The fields an artifact failed to validate on, without the input values:
    pydantic's own message renders each value in full before truncating it,
    which is unbounded work on whatever a processor returned."""
    problems = []
    for error in exc.errors(include_url=False, include_context=False, include_input=False)[:5]:
        location = ".".join(part[:64] if isinstance(part, str) else str(part) for part in error["loc"])
        problems.append(f"{location}: {error['msg']}")
    return f"artifact does not validate ({exc.error_count()} errors): " + "; ".join(problems)


def _data_size(data: Any, room: int) -> Optional[int]:
    # The bytes artifact data holds, read from its buffer before validation or
    # a copy allocates it; str data at its UTF-8 size, as validation encodes
    # it, measured a slice at a time and only until it is over `room`.
    if isinstance(data, str):
        size = 0
        for start in range(0, str.__len__(data), 65536):
            piece = str.__getitem__(data, slice(start, start + 65536))
            size += len(str.encode(piece, "utf-8", "surrogatepass"))
            if size > room:
                break
        return size
    try:
        return memoryview(data).nbytes
    except TypeError:
        return None  # validation refuses it


_UNCHECKED_TEXT = "artifact text past the refused job's validation budget was not checked"


def _unencodable_slice(data: str, budget: List[int]) -> Tuple[Any, bool]:
    # The first slice (of at most 64 Ki characters) of str artifact data that
    # strict UTF-8 (as validation encodes it) refuses, or b"" when none does;
    # nothing encoded is kept. Every character checked is taken from the
    # job's `budget`; the flag is False when data past it went unchecked.
    start, length = 0, str.__len__(data)
    while start < length:
        if budget[0] <= 0:
            return b"", False
        piece = str.__getitem__(data, slice(start, start + min(65536, budget[0])))
        start += len(piece)
        budget[0] -= len(piece)
        try:
            str.encode(piece, "utf-8")
        except UnicodeEncodeError:
            return piece, True
    return b"", True


def _detach(exc: BaseException) -> None:
    """Drops the tracebacks of an exception and of the exceptions it chains
    (and with them the frames, and any artifact data they hold), without
    calling any method its class may override."""
    pending: List[BaseException] = [exc]
    seen: Set[int] = set()
    while pending and len(seen) < 64:
        link = pending.pop()
        if id(link) in seen:
            continue
        seen.add(id(link))
        BaseException.with_traceback(link, None)
        for attribute in ("__cause__", "__context__"):
            chained = BaseException.__dict__[attribute].__get__(link)
            if chained is not None:
                pending.append(chained)


def _result_status(
    result: Any, held: int = 0, maximum: Optional[int] = None, keep: bool = True, budget: Optional[List[int]] = None
) -> Tuple[bool, Optional[str], List[Any]]:
    """Whether a processor's result succeeded, its error text if it failed, and
    the artifacts it holds to publish.

    Raises for a result that cannot be read as a ProcessorResult; the caller
    lists that as the processor's failure. Each artifact's fields are read
    here too, inside the processor's refusal scope, and validated there, so
    nothing a processor returned is evaluated for the first time (and no
    non-bytes data is handed to storage) while it is published. Its metadata
    is copied into plain JSON values within the metadata ceilings before it is
    validated, and a field that fails validation is reported without rendering
    its value. Validation keeps a bytes subclass, so its size is read and its
    data copied into exact bytes here. Publication (len, put_object, the
    artifact row) therefore runs no processor code and stores what the
    processor returned even if a later processor changes its own objects.
    With a `maximum`, each artifact's data is charged to the `held` bytes
    before it is validated or copied, and again at its exact size once
    copied; going over refuses the input (`ProcessingLimitError`). Without
    `keep` (the job is refused and publishes nothing) each artifact is still
    validated, so a malformed one is still reported, but its data is neither
    copied nor kept; its text is checked only within the job's `budget` of
    characters (one list item, shared across the job's results).
    """
    if result.success:
        snapshots: List[Any] = []
        unchecked = False
        for artifact in result.artifacts:
            fields = {field: getattr(artifact, field) for field in ProcessorOutputArtifact.model_fields}
            metadata = fields.get("metadata")
            if metadata is not None:
                if not isinstance(metadata, dict):
                    raise TypeError(f"artifact metadata of type {type(metadata).__name__} is not a dict")
                fields["metadata"] = _plain_metadata(metadata)
            data = fields.get("data")
            if not keep and isinstance(data, str):
                # Validated as it would be, without a copy: str data must encode
                # as UTF-8, checked a slice at a time, and only a slice that
                # does not is handed on, so validation reports it.
                fields["data"], checked = _unencodable_slice(data, budget if budget is not None else [0])
                unchecked = unchecked or not checked
            elif not keep and isinstance(data, (bytes, bytearray)):
                fields["data"] = b""
            # Measured after the last processor code that runs before validation
            # copies it (the metadata copy can call into the processor's objects).
            if maximum is not None:
                size = _data_size(fields.get("data"), maximum - held)
                if size is not None and held + size > maximum:
                    raise ProcessingLimitError("artifact bytes", maximum, held + size)
            try:
                snapshot = ProcessorOutputArtifact.model_validate(fields)
            except ValidationError as exc:
                summary = _validation_summary(exc)
                # Text left unchecked is reported beside the failure, never instead of it.
                raise ValueError(f"{summary}; {_UNCHECKED_TEXT}" if unchecked else summary) from None
            if not keep:
                continue
            if type(snapshot.data) is not bytes:
                size = len(snapshot.data)
                snapshot.data = memoryview(snapshot.data).tobytes()
                if len(snapshot.data) != size:
                    raise ValueError(f"artifact {snapshot.kind!r} reports {size} bytes of data but holds {len(snapshot.data)}")
            held += len(snapshot.data)
            if maximum is not None and held > maximum:
                raise ProcessingLimitError("artifact bytes", maximum, held)
            snapshots.append(snapshot)
        if unchecked:
            raise ValueError(_UNCHECKED_TEXT)
        return True, None, snapshots
    # The error text is made an exact, bounded str here, inside the refusal
    # scope: a str subclass (set after the result was built) survives str(),
    # and its comparison or formatting must not run once the job decides.
    error = result.error
    if not error:
        return False, None, []
    text = str.__str__(str(error))
    if len(text) > _FAILURE_TEXT_CHARS:
        text = text[:_FAILURE_TEXT_CHARS] + "..."
    return False, text, []


def _build_processing_idempotency_key(file_id: str, version_id: str, processors: List[Processor]) -> str:
    processor_key = ",".join(sorted(processor.name for processor in processors))
    return f"processing:{file_id}:{version_id}:{processor_key}"


class ProcessingService:
    def __init__(self, config: ProcessingServiceConfig):
        self.db = config.db
        self.storage = config.storage
        self.policies = config.policies
        self.events = config.events
        self.processors = config.processors
        self.flow_fn = config.flow_fn
        self.namespace = config.namespace
        self.enabled = config.enabled
        self.can_read_file = config.can_read_file
        self.max_file_bytes = config.max_file_bytes
        self.max_artifact_bytes = config.max_artifact_bytes
        self.queue_name = "filefn.processing"
        self._background_tasks: Set[asyncio.Task[Any]] = set()

    def _file_storage_target(self, policy_name: Optional[str]) -> str:
        policy = self.policies.get(policy_name) if (self.policies and policy_name) else None
        return resolve_storage_target(policy)

    def _artifact_storage_target(self, policy_name: Optional[str]) -> str:
        policy = self.policies.get(policy_name) if (self.policies and policy_name) else None
        return resolve_artifact_storage_target(policy)

    def is_enabled(self) -> bool:
        return self.enabled and len(self.processors) > 0

    async def trigger_processing(self, input: Dict[str, Any], ctx: FileProviderContext) -> Dict[str, Any]:
        if not self.enabled or not self.processors:
            return {"enqueued": False}

        self.events.emit(
            "processing.started",
            ProcessingStartedEvent(
                timestamp=datetime.now(timezone.utc).isoformat(),
                requestId=ctx.requestId,
                fileId=input["fileId"],
                versionId=input["versionId"],
            ),
        )

        if self.flow_fn:
            queue = self.flow_fn.get_queue(self.queue_name)
            if queue:
                try:
                    idempotency_key = _build_processing_idempotency_key(
                        input["fileId"],
                        input["versionId"],
                        self.processors,
                    )
                    result = await queue.add(
                        {
                            "fileId": input["fileId"],
                            "versionId": input["versionId"],
                            "storageKey": input["storageKey"],
                            "mimeType": input["mimeType"],
                            "size": input["size"],
                            "fileName": input["fileName"],
                            "tenantId": input.get("tenantId"),
                            "idempotencyKey": idempotency_key,
                        }
                    )
                    return {"enqueued": True, "jobId": result.get("jobId")}
                except Exception as exc:
                    raise errors.processing_enqueue_failed() from exc

        task = asyncio.create_task(self._safe_run_processing(ProcessorInput(**input), ctx))
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)
        return {"enqueued": False}

    async def _safe_run_processing(self, input: ProcessorInput, ctx: FileProviderContext) -> None:
        try:
            await self.run_processing(input, ctx)
        except Exception as exc:
            self.events.emit(
                "processing.failed",
                ProcessingFailedEvent(
                    timestamp=datetime.now(timezone.utc).isoformat(),
                    requestId=ctx.requestId,
                    fileId=input.fileId,
                    versionId=input.versionId,
                    error=str(exc),
                ),
            )

    async def run_processing(self, input: ProcessorInput, ctx: FileProviderContext) -> Dict[str, Any]:
        # The job's refusals are its own: a job started from inside another
        # job's processor neither records into nor reads that processor's recorder.
        with refusals_isolated():
            return await self._run_job(input, ctx)

    async def _run_job(self, input: ProcessorInput, ctx: FileProviderContext) -> Dict[str, Any]:
        applicable_processors = [p for p in self.processors if _supports_processor(p, input.mimeType)]
        if not applicable_processors:
            return {"artifactsCreated": 0, "errors": [], "rejections": [], "retryable": False}

        # The job's identity, read once: the source read, publication and the
        # job's events use these, never anything a processor can reach.
        file_id = input.fileId
        version_id = input.versionId
        storage_key = input.storageKey

        max_bytes = self.max_file_bytes
        if input.size > max_bytes:
            # A declared size over the limit refuses the job before any
            # database, policy or storage work and before any processor runs,
            # including one that never reads: the limit does not depend on the
            # file's record, so a failing lookup cannot turn this deterministic
            # refusal into a retryable error. The result is built before the
            # event, whose listeners run synchronously and could otherwise
            # change what the result reads.
            declared = ProcessingLimitError("bytes", max_bytes, input.size)
            refused_result: Dict[str, Any] = {
                "artifactsCreated": 0,
                "errors": [],
                "rejections": [f"{processor.name}: {declared}" for processor in applicable_processors],
                "retryable": False,
            }
            self._emit_refused(ctx, file_id, version_id)
            return refused_result

        file_data = await self.db.find_one(
            model="files",
            where=[{"field": "fileId", "operator": "eq", "value": file_id}],
            namespace=self.namespace,
        )
        policy_name = file_data.get("policy") if file_data else None
        file_storage_target = self._file_storage_target(policy_name)
        artifact_storage_target = self._artifact_storage_target(policy_name)

        data_cache: Optional[bytes] = None
        # A refused source stays refused for the rest of the job: no later
        # processor opens it again.
        source_rejection: Optional[ProcessingLimitError] = None

        # Source reads belong to the job. Every read a processor starts while
        # the processors run is counted until it settles (returns, is refused,
        # fails or is cancelled), and the job waits for all of them before it
        # decides what to publish, so a read a processor left running (for
        # example in a task it did not await) cannot find the source over the
        # limit after its artifacts were stored. Once the processors have
        # finished the read phase is closed: a reader kept past that point
        # raises without opening storage or returning the bytes read.
        reads_open = True
        reads_in_flight = 0
        # Set whenever a read settles or a refusal is recorded; the job waits
        # until no read is in flight or any refusal is known, whichever is
        # first (a refused job publishes nothing, whatever other reads do).
        reads_changed = asyncio.Event()
        job_loop = asyncio.get_running_loop()

        def refusal_recorded() -> None:
            # A recorder may record in a worker thread (asyncio.to_thread), or
            # after the job ended and its loop closed: never raise into it.
            try:
                job_loop.call_soon_threadsafe(reads_changed.set)
            except Exception:
                pass

        async def read_source() -> bytes:
            nonlocal reads_in_flight
            if not reads_open:
                raise RuntimeError("the processing job has ended; its source can no longer be read")
            reads_in_flight += 1
            try:
                return await read_source_once()
            finally:
                reads_in_flight -= 1
                reads_changed.set()

        async def read_source_once() -> bytes:
            nonlocal data_cache, source_rejection
            if source_rejection is not None:
                # Recorded for the processor reading it now, as when first found.
                record_refusal(source_rejection)
                raise source_rejection
            if data_cache is not None:
                return data_cache

            stream = await self.storage.open_download_stream(key=storage_key, target=file_storage_target)
            chunks: List[bytes] = []
            total = 0
            over_limit = False
            async for chunk in stream:
                total += len(chunk)
                if total > max_bytes:
                    over_limit = True
                    break
                chunks.append(chunk)
            if over_limit:
                chunks.clear()
                # Recorded (with the reading processor, and for the job) before
                # the stream is closed: an interrupted close (a cancellation or
                # timeout the processor recovers from) must not lose the refusal.
                rejection = source_rejection = ProcessingLimitError("bytes", max_bytes)
                reads_changed.set()
                await _close_stream(stream)
                raise rejection
            data_cache = b"".join(chunks)
            return data_cache

        processing_errors: List[str] = []
        rejections: List[str] = []
        artifacts_created = 0
        # Every processor runs before anything is published: once the job has
        # found its input over a limit, no processor's output is stored.
        outputs: List[Tuple[Processor, List[Any]]] = []
        held_bytes = 0
        # Characters of text checked after a refusal, bounded like held bytes.
        text_budget = [self.max_artifact_bytes]
        # Processors (by position) refused in their own call, and those whose
        # source read was refused, including a read that settled after the
        # processor returned.
        rejected_positions: Set[int] = set()
        refused_readers: List[int] = []
        # Each processor's recorder, kept: work a processor left running (a
        # task it did not await) may record a refusal after the call returned.
        recorders: List[Any] = []

        # A refusal is known: the source refused, a processor refused in its
        # call, or a refusal was recorded since.
        def refusal_known() -> bool:
            return (
                source_rejection is not None
                or bool(rejections)
                or any(recorder.refusal is not None for recorder in recorders)
            )

        def reader_for(position: int) -> Callable[[], Awaitable[bytes]]:
            async def get_data() -> bytes:
                try:
                    return await read_source()
                except BaseException:
                    # Including a refused read whose stream close was then
                    # interrupted: the refusal was recorded before the close.
                    if source_rejection is not None:
                        refused_readers.append(position)
                    raise

            return get_data

        try:
            for position, processor in enumerate(applicable_processors):
                if refusal_known():
                    # Including one recorded after its processor returned: a
                    # refused job publishes nothing, so nothing stays held.
                    outputs.clear()
                result: Optional[ProcessorResult] = None
                failure: Optional[Exception] = None
                # Every limit check records its refusal with the processor running
                # where it is detected, so a refusal counts however the processor
                # then wraps, groups, replaces or swallows it, or raises while its
                # result is read.
                status: Optional[Tuple[bool, Optional[str], List[Any]]] = None
                malformed: Optional[Exception] = None
                # Nothing from an earlier processor's result stays reachable
                # while this one runs, other than what is held to publish.
                artifacts: List[Any] = []
                problem: Optional[Exception] = None
                with recording_refusals(refusal_recorded) as recorder:
                    recorders.append(recorder)
                    try:
                        # Each processor gets its own shallow copy of the input (and
                        # of its metadata dict), so one processor's changes to the
                        # copy reach neither the job nor a later processor. Opaque
                        # metadata values are shared, never deep-copied.
                        processor_input = input.model_copy(
                            update={"metadata": dict(input.metadata) if input.metadata is not None else None}
                        )
                        result = await processor.process(processor_input, reader_for(position))
                    except Exception as exc:
                        failure = exc
                        if isinstance(exc, ProcessingLimitError):
                            # Raised as is, even if created where no recorder was.
                            record_refusal(exc)
                    if failure is None:
                        try:
                            # Artifacts are charged to the job's ceiling only while
                            # it may still publish them.
                            keep = not refusal_known()
                            maximum = self.max_artifact_bytes if keep else None
                            status = _result_status(result, held_bytes, maximum, keep, text_budget)
                        except Exception as exc:
                            # A malformed result fails this processor alone, unless a
                            # refusal was recorded, which decides whatever was returned.
                            # Its tracebacks would keep the frames reading the result,
                            # and the artifact data in them, alive for the whole job.
                            malformed = exc
                            _detach(exc)
                            if isinstance(exc, ProcessingLimitError):
                                record_refusal(exc)
                reported_too_large = status is not None and status[1] == INPUT_TOO_LARGE_ERROR
                if recorder.refusal is not None or reported_too_large:
                    # A refused job publishes nothing: what it held is released.
                    outputs.clear()
                    rejected_positions.add(position)
                    refusal_text = INPUT_TOO_LARGE_ERROR
                    if not reported_too_large and recorder.refusal is not None:
                        refusal_text = _render_failure(recorder.refusal, INPUT_TOO_LARGE_ERROR)
                    rejections.append(f"{processor.name}: {refusal_text}")
                    for problem in (failure, malformed):
                        if problem is not None:
                            processing_errors.extend(f"{processor.name}: {text}" for text in _failure_texts(problem))
                    continue
                if status is None:
                    problem = failure if failure is not None else malformed
                    processing_errors.append(f"{processor.name}: {_render_failure(cast(Exception, problem))}")
                    continue
                succeeded, error, artifacts = status
                if error:
                    processing_errors.append(f"{processor.name}: {error}")
                if refusal_known():
                    # A refused job publishes nothing, so no artifact is held.
                    outputs.clear()
                elif succeeded:
                    held_bytes += sum(len(artifact.data) for artifact in artifacts)
                    outputs.append((processor, artifacts))
        finally:
            reads_open = False
        # Every read the processors started settles before anything is decided,
        # unless a refusal is known first (the source refused, a processor
        # refused in its call, or a refusal recorded since): a refused job
        # publishes nothing whatever a read still running does. Reads are not
        # cancelled: each one stays capped at the byte limit.
        while reads_in_flight and not refusal_known():
            reads_changed.clear()
            await reads_changed.wait()
        data_cache = None
        # A refusal recorded after a processor returned (by work it left
        # running), or found by a read that settled after it returned, refuses
        # that processor too.
        late_refusals: Dict[int, ProcessingLimitError] = {}
        for position, recorder in enumerate(recorders):
            if recorder.refusal is not None:
                late_refusals[position] = recorder.refusal
        for position in refused_readers:
            if source_rejection is not None:
                late_refusals.setdefault(position, source_rejection)
        for position in sorted(late_refusals):
            if position not in rejected_positions:
                rejected_positions.add(position)
                text = _render_failure(late_refusals[position], INPUT_TOO_LARGE_ERROR)
                rejections.append(f"{applicable_processors[position].name}: {text}")

        # A refused source is refused for every processor, including one that
        # never read it.
        refused = bool(rejections) or source_rejection is not None
        if not refused:
            for processor, artifacts in outputs:
                try:
                    for artifact in artifacts:
                        await self._publish_artifact(file_id, version_id, artifact, artifact_storage_target)
                        artifacts_created += 1
                except Exception as exc:
                    processing_errors.append(f"{processor.name}: {_render_failure(exc)}")
        outputs.clear()

        if refused:
            # The input is over a limit, and the same input is refused the same
            # way again: nothing is published, and the job is settled as failed,
            # not completed and not to be retried. Other failures stay listed.
            self._emit_refused(ctx, file_id, version_id)
        else:
            self.events.emit(
                "processing.completed",
                ProcessingCompletedEvent(
                    timestamp=datetime.now(timezone.utc).isoformat(),
                    requestId=ctx.requestId,
                    fileId=file_id,
                    versionId=version_id,
                    artifactsCreated=artifacts_created,
                ),
            )

        # `errors` lists failures that may pass on another attempt (storage
        # reads and writes, processor failures); `rejections` lists processors
        # that refused the input over a limit, which no retry changes. A queue
        # worker retries a job only when `retryable` is true, which a refused
        # input never is.
        return {
            "artifactsCreated": artifacts_created,
            "errors": processing_errors,
            "rejections": rejections,
            "retryable": bool(processing_errors) and not refused,
        }

    def _emit_refused(self, ctx: FileProviderContext, file_id: str, version_id: str) -> None:
        self.events.emit(
            "processing.failed",
            ProcessingFailedEvent(
                timestamp=datetime.now(timezone.utc).isoformat(),
                requestId=ctx.requestId,
                fileId=file_id,
                versionId=version_id,
                error=INPUT_TOO_LARGE_ERROR,
            ),
        )

    async def _publish_artifact(
        self,
        file_id: str,
        version_id: str,
        artifact: ProcessorOutputArtifact,
        artifact_storage_target: str,
    ) -> None:
        await self.storage.put_object(
            key=artifact.storageKey,
            data=artifact.data,
            metadata={"contentType": artifact.mimeType},
            target=artifact_storage_target,
        )

        existing_artifact_data = await self.db.find_one(
            model="fileArtifacts",
            where=[
                {"field": "fileId", "operator": "eq", "value": file_id},
                {"field": "versionId", "operator": "eq", "value": version_id},
                {"field": "kind", "operator": "eq", "value": artifact.kind},
            ],
            namespace=self.namespace,
        )

        if existing_artifact_data:
            await self.db.update(
                model="fileArtifacts",
                where=[
                    {
                        "field": "artifactId",
                        "operator": "eq",
                        "value": existing_artifact_data["artifactId"],
                    }
                ],
                data={
                    "storageKey": artifact.storageKey,
                    "mimeType": artifact.mimeType,
                    "size": len(artifact.data),
                    "metadata": artifact.metadata or {},
                },
                namespace=self.namespace,
            )
        else:
            await self.db.create(
                model="fileArtifacts",
                data={
                    "artifactId": _generate_id(),
                    "fileId": file_id,
                    "versionId": version_id,
                    "kind": artifact.kind,
                    "storageKey": artifact.storageKey,
                    "mimeType": artifact.mimeType,
                    "size": len(artifact.data),
                    "metadata": artifact.metadata or {},
                    "createdAt": datetime.now(timezone.utc).isoformat(),
                },
                namespace=self.namespace,
            )

    async def _get_readable_file(self, file_id: str, ctx: FileProviderContext) -> FileRecord:
        file_data = await self.db.find_one(
            model="files",
            where=[{"field": "fileId", "operator": "eq", "value": file_id}],
            namespace=self.namespace,
        )
        if not file_data:
            raise errors.not_found("File")

        file = FileRecord(**file_data)

        # Artifacts (previews, OCR text, transcodes) carry the file's content,
        # so only the host's read decision may open them. Without a read check
        # nothing is readable, and a check that fails or does not answer
        # exactly True denies.
        if self.can_read_file is None:
            raise errors.forbidden()
        try:
            # The check gets its own copy, so nothing it changes on the record can
            # redirect the storage target used for signing.
            allowed = await self.can_read_file(file.model_copy(deep=True), ctx)
        except errors.FileFnError:
            raise
        except Exception as exc:
            raise errors.forbidden() from exc
        if allowed is not True:
            raise errors.forbidden()
        return file

    async def _ensure_parent_unchanged(self, file: FileRecord) -> None:
        # Artifact rows are keyed by file id alone and the read decision covered
        # one snapshot of the parent. Release artifact data only while that exact
        # snapshot is still the file under its id: a parent deleted, recreated or
        # changed meanwhile (owner, visibility, version, metadata) is refused.
        current = await self.db.find_one(
            model="files",
            where=[{"field": "fileId", "operator": "eq", "value": file.fileId}],
            namespace=self.namespace,
        )
        if not current:
            raise errors.not_found("File")
        if FileRecord(**current) != file:
            raise errors.forbidden()

    async def _generation_artifact(self, artifact_id: str, file: FileRecord) -> FileArtifactRecord:
        # Reads the artifact only after its parent was authorized, and only if
        # it belongs to that parent's generation; otherwise it does not exist
        # for this caller.
        artifact_data = await self.db.find_one(
            model="fileArtifacts",
            where=[{"field": "artifactId", "operator": "eq", "value": artifact_id}],
            namespace=self.namespace,
        )
        if not artifact_data:
            raise errors.not_found("Artifact")
        artifact = FileArtifactRecord(**artifact_data)
        if artifact.fileId != file.fileId:
            raise errors.not_found("Artifact")
        version = await self.db.find_one(
            model="fileVersions",
            where=[{"field": "versionId", "operator": "eq", "value": artifact.versionId}],
            namespace=self.namespace,
        )
        if not version or not _is_generation_version(version, file) or not _is_version_artifact(artifact_data, version):
            raise errors.not_found("Artifact")
        return artifact

    async def list_artifacts(self, file_id: str, ctx: FileProviderContext) -> List[Dict[str, Any]]:
        file = await self._get_readable_file(file_id, ctx)
        artifacts = await self.db.find_many(
            model="fileArtifacts",
            where=[{"field": "fileId", "operator": "eq", "value": file.fileId}],
            order_by=[{"field": "createdAt", "direction": "desc"}],
            namespace=self.namespace,
        )
        versions = await self.db.find_many(
            model="fileVersions",
            where=[{"field": "fileId", "operator": "eq", "value": file.fileId}],
            namespace=self.namespace,
        )
        generation = {version.get("versionId"): version for version in versions if _is_generation_version(version, file)}
        await self._ensure_parent_unchanged(file)
        # The mark is internal and is not part of a returned artifact.
        return [
            {field: value for field, value in artifact.items() if field != "generationId"}
            for artifact in cast(List[Dict[str, Any]], artifacts)
            if artifact.get("fileId") == file.fileId
            and artifact.get("versionId") in generation
            and _is_version_artifact(artifact, generation[artifact.get("versionId")])
        ]

    async def get_artifact_download_url(
        self,
        artifact_id: str,
        ctx: FileProviderContext,
        file_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        parent_id = file_id
        if not parent_id:
            # This row only names the parent to authorize. The artifact that is
            # signed is read again once that parent is authorized.
            located = await self.db.find_one(
                model="fileArtifacts",
                where=[{"field": "artifactId", "operator": "eq", "value": artifact_id}],
                namespace=self.namespace,
            )
            parent_id = located.get("fileId") if located else None
            if not isinstance(parent_id, str) or not parent_id:
                raise errors.not_found("Artifact")

        file = await self._get_readable_file(parent_id, ctx)
        artifact = await self._generation_artifact(artifact_id, file)
        await self._ensure_parent_unchanged(file)
        artifact_storage_target = self._artifact_storage_target(file.policy)

        descriptor: Optional[Dict[str, Any]] = None
        if hasattr(self.storage, "sign_download_url") and get_storage_capabilities(self.storage, artifact_storage_target).get("signedDownloadUrls"):
            try:
                result = await self.storage.sign_download_url(
                    key=artifact.storageKey,
                    expires_in_seconds=900,
                    target=artifact_storage_target,
                )
                descriptor = {"url": result["url"], "headers": result.get("headers")}
            except Exception:
                descriptor = None

        # Signing awaited the storage provider. Release the URL only while the
        # signed artifact and its authorized parent are still exactly the rows
        # that were authorized; these errors are never replaced by the proxy
        # fallback.
        if await self._generation_artifact(artifact_id, file) != artifact:
            raise errors.forbidden()
        await self._ensure_parent_unchanged(file)

        if descriptor is None:
            descriptor = {"url": f"/proxy/files/{artifact.fileId}/artifacts/{artifact.artifactId}/download"}
        return descriptor


def create_processing_service(config: ProcessingServiceConfig) -> ProcessingService:
    return ProcessingService(config)
