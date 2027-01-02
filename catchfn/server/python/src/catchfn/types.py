from enum import Enum
from typing import Annotated, Any

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    ValidationInfo,
    field_validator,
)

# The validation context for rows read from the table, which may predate today's rules.
STORED = {"stored": True}
# What `trim()` removes in JavaScript: both servers must store the same title.
JS_SPACE = "\t\n\v\f\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff" + "".join(
    chr(code) for code in range(0x2000, 0x200B)
)


def _is_stored(info: ValidationInfo) -> bool:
    return info.context is STORED


def _number(value: Any, info: ValidationInfo) -> Any:
    # As in TypeScript: text and booleans are no numbers.
    if not _is_stored(info) and (
        isinstance(value, bool) or not isinstance(value, (int, float))
    ):
        raise ValueError("must be a number")
    return value


_Int = Annotated[int, BeforeValidator(_number)]
_Float = Annotated[float, BeforeValidator(_number)]


class BugSeverity(str, Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"


class BreadcrumbType(str, Enum):
    NAVIGATION = "navigation"
    CONSOLE = "console"
    NETWORK = "network"
    USER = "user"
    CUSTOM = "custom"


class Breadcrumb(BaseModel):
    # Keep extension fields, as the TypeScript server does.
    model_config = ConfigDict(extra="allow")

    type: BreadcrumbType
    timestamp: _Float
    message: str | None = None
    data: dict[str, Any] | None = None
    category: str | None = None
    level: str | None = None


class ConsoleLogEntry(BaseModel):
    # Keep extension fields, as the TypeScript server does.
    model_config = ConfigDict(extra="allow")

    level: str
    args: list[Any]
    timestamp: _Float


class NetworkRequest(BaseModel):
    # Keep extension fields, as the TypeScript server does.
    model_config = ConfigDict(extra="allow")

    url: str
    method: str
    status: _Int | None = None
    statusText: str | None = None
    duration: _Float | None = None
    timestamp: _Float
    requestHeaders: dict[str, str] | None = None
    responseHeaders: dict[str, str] | None = None


class DeviceInfo(BaseModel):
    # Keep extension fields, as the TypeScript server does.
    model_config = ConfigDict(extra="allow")

    userAgent: str | None = None
    platform: str | None = None
    language: str | None = None
    screenResolution: str | None = None
    viewportSize: str | None = None
    timezone: str | None = None
    nodeVersion: str | None = None
    memoryUsage: dict[str, _Float] | None = None


class AttachmentReference(BaseModel):
    # Keep extension fields, as the TypeScript server does.
    model_config = ConfigDict(extra="allow")

    id: str
    name: str
    type: str
    # In bytes. A reporter can leave it out for privacy.
    size: _Int | None = None
    kind: str | None = None
    mimeType: str | None = None
    annotationScene: dict[str, Any] | None = None
    url: str | None = None
    dataUrl: str | None = None

    @field_validator("size")
    @classmethod
    def size_is_not_negative(cls, value: int | None, info: ValidationInfo) -> Any:
        if value is not None and value < 0 and not _is_stored(info):
            raise ValueError("must not be negative")
        return value


class UserContext(BaseModel):
    id: str | None = None
    email: str | None = None
    username: str | None = None

    model_config = ConfigDict(extra="allow")


class AppContext(BaseModel):
    # Keep extension fields, as the TypeScript server does.
    model_config = ConfigDict(extra="allow")

    name: str = Field(min_length=1, max_length=200)
    version: str | None = None


class BugReportEvent(BaseModel):
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    id: str = Field(min_length=1, max_length=200)
    timestamp: float = Field(ge=0, strict=True)
    title: str = Field(min_length=1, max_length=2000)

    @field_validator("title", mode="before")
    @classmethod
    def title_is_trimmed(cls, value: Any, info: ValidationInfo) -> Any:
        if isinstance(value, str) and not _is_stored(info):
            return value.strip(JS_SPACE)
        return value

    @field_validator("app", "sessionId", "replayId", mode="before")
    @classmethod
    def present_or_absent(cls, value: Any, info: ValidationInfo) -> Any:
        # As in TypeScript: these may be omitted but not sent as null.
        if value is None and not _is_stored(info):
            raise ValueError("must be omitted rather than null")
        return value

    description: str | None = Field(default=None, max_length=100000)
    steps: list[str] | None = None
    app: AppContext | None = None
    sessionId: str | None = None
    replayId: str | None = None
    severity: BugSeverity
    tags: list[Annotated[str, Field(min_length=1, max_length=200)]] | None = Field(
        default=None, max_length=100
    )

    # Context
    breadcrumbs: list[Breadcrumb] | None = None
    consoleLogs: list[ConsoleLogEntry] | None = None
    networkRequests: list[NetworkRequest] | None = None
    deviceInfo: DeviceInfo | None = None

    # User context
    user: UserContext | None = None

    # Environment
    environment: str | None = None
    release: str | None = None

    # Attachments
    attachments: list[AttachmentReference] | None = None

    # Integration
    integration: dict[str, str] | None = None

    # Custom metadata
    metadata: dict[str, Any] | None = None

    # Internal
    receivedAt: float | None = None
