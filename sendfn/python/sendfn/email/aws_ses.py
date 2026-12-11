"""AWS SES email provider implementation."""

import asyncio
import concurrent.futures
import ipaddress
import re
import threading
from types import SimpleNamespace
from datetime import datetime
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

from ..errors import EmailProviderError
from ..models import AwsSesConfig
from .provider import (
    EmailProviderCapabilities,
    SendEmailRequest,
    SendEmailResponse,
    decode_attachment_content,
)


_HOST_LABEL = re.compile(r"(?!-)[A-Za-z0-9-]{1,63}(?<!-)")


def _valid_endpoint_url(value: Optional[str]) -> bool:
    """An HTTP(S) URL with a host botocore accepts, no credentials, query or fragment."""
    if value is None:
        return True
    if not isinstance(value, str) or len(value) > 4096:
        return False
    try:
        parsed = urlsplit(value)
        _ = parsed.port
    except ValueError:
        return False
    host = parsed.hostname
    if (
        parsed.scheme not in {"http", "https"}
        or not host
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or re.search(r"[\s\x00-\x1f\x7f]", value)
    ):
        return False
    if "[" in parsed.netloc or ":" in host:  # A bracketed literal must be an IPv6 address.
        if "%" in host:  # Scoped literals (zone IDs) are refused: botocore rejects them.
            return False
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return False
        return True
    if len(host) > 255:  # Measured before a trailing dot is dropped, as botocore does.
        return False
    host = host[:-1] if host.endswith(".") else host
    return 0 < len(host) and all(_HOST_LABEL.fullmatch(label) for label in host.split("."))


def _is_transport_error(error: Exception) -> bool:
    try:
        from botocore.exceptions import ConnectionError as BotocoreConnectionError
        from botocore.exceptions import HTTPClientError
    except ImportError:
        return False
    return isinstance(error, (HTTPClientError, BotocoreConnectionError))


def _snapshot(request: SendEmailRequest) -> SendEmailRequest:
    """Copy exactly the fields the SDK request is built from.

    Later changes by the caller cannot alter a send already admitted, and
    fields SES never reads (metadata, extra attachment state) are not copied,
    so uncopyable objects there cannot fail the send.
    """
    attachments = None
    if request.attachments:
        attachments = [
            SimpleNamespace(
                filename=attachment.filename,
                content=bytes(attachment.content)
                if isinstance(attachment.content, (bytes, bytearray, memoryview))
                else attachment.content,
                content_type=getattr(attachment, "content_type", None),
                encoding=getattr(attachment, "encoding", None),
            )
            for attachment in request.attachments
        ]
    return SendEmailRequest(
        from_email=request.from_email,
        to=list(request.to),
        subject=request.subject,
        html=request.html,
        cc=list(request.cc) if request.cc is not None else None,
        bcc=list(request.bcc) if request.bcc is not None else None,
        text=request.text,
        attachments=attachments,
        reply_to=request.reply_to,
        tags=dict(request.tags) if request.tags else None,
    )


def _consume(future: "asyncio.Future[Any]") -> None:
    if not future.cancelled():
        future.exception()


class AwsSesProvider:
    """AWS SES email provider implementation."""

    def __init__(self, config: AwsSesConfig) -> None:
        """Initialize AWS SES provider.

        Args:
            config: AWS SES configuration
        """
        if not _valid_endpoint_url(getattr(config, "endpoint_url", None)):
            # The value is never echoed: it may embed credentials.
            raise EmailProviderError("Invalid SES endpoint URL", retryable=False)
        self.config = AwsSesConfig.model_validate(config.model_dump()).model_copy(deep=True)
        self._client: Optional[Any] = None
        # SDK work runs on a provider-owned pool and is tracked as thread-safe
        # futures, so callers on any event loop or thread (one asyncio.run per
        # request, threaded servers) share one client, and close() drains it all.
        # The lock makes admission, registration and the move to closing atomic.
        self._lock = threading.RLock()
        self._executor: Optional[concurrent.futures.ThreadPoolExecutor] = None
        self._pending: set[concurrent.futures.Future[Any]] = set()
        self._initializing: Optional[concurrent.futures.Future[Any]] = None
        self._closing = False
        self._close_future: Optional[concurrent.futures.Future[None]] = None
        self._capabilities = EmailProviderCapabilities(
            supports_templates=False,
            supports_attachments=True,
            supports_bulk_send=True,
            supports_scheduling=False,
            max_recipients_per_email=50,
            max_attachment_size=10 * 1024 * 1024,
        )

    @property
    def name(self) -> str:
        """Provider name."""
        return "aws-ses"

    @property
    def capabilities(self) -> EmailProviderCapabilities:
        """Provider capabilities."""
        return self._capabilities

    @property
    def pending_operations(self) -> int:
        """SDK operations still owned, including those whose callers cancelled."""
        with self._lock:
            return len(self._pending)

    def _start_work(
        self, operation: Callable[..., Any], **kwargs: Any
    ) -> concurrent.futures.Future[Any]:
        admitted = False

        def run() -> Any:
            # Runs only once registered: a job left queued by a submit() that
            # raised never reaches SES. Registration holds the lock, so this
            # check waits for it.
            with self._lock:
                if not admitted:
                    raise EmailProviderError("AWS SES operation was not admitted", retryable=False)
            return operation(**kwargs)

        with self._lock:
            if self._closing:
                raise EmailProviderError("AWS SES provider is closing", retryable=False)
            if self._executor is None:
                self._executor = concurrent.futures.ThreadPoolExecutor(
                    thread_name_prefix="sendfn-ses"
                )
            future = self._executor.submit(run)
            admitted = True
            self._pending.add(future)
        future.add_done_callback(self._finished)
        return future

    def _finished(self, future: concurrent.futures.Future[Any]) -> None:
        with self._lock:
            self._pending.discard(future)

    @staticmethod
    async def _owned(future: "concurrent.futures.Future[Any]") -> Any:
        """Await owned work from any loop; cancelling the await leaves the work owned.

        A failure nobody awaits any more is consumed, so asyncio never logs the
        raw SDK error (whose text can name the endpoint).
        """
        wrapped = asyncio.wrap_future(future)
        wrapped.add_done_callback(_consume)
        return await asyncio.shield(wrapped)

    def _create_client(self) -> Any:
        try:
            import boto3
            from botocore.config import Config
        except ImportError as error:
            raise EmailProviderError(
                "boto3 is required for AWS SES. Install with: pip install boto3"
            ) from error
        # A private session per client: the shared default session is not safe
        # to build clients from concurrently in several threads.
        return boto3.session.Session().client(
            "ses",
            aws_access_key_id=self.config.access_key_id,
            aws_secret_access_key=self.config.secret_access_key,
            region_name=self.config.region,
            endpoint_url=self.config.endpoint_url,
            config=Config(
                connect_timeout=self.config.connect_timeout,
                read_timeout=self.config.read_timeout,
                retries={"total_max_attempts": 1, "mode": "standard"},
            ),
        )

    async def initialize(self) -> None:
        """Create one shared client; cancellation does not abandon construction."""
        with self._lock:
            if self._closing:
                raise EmailProviderError("AWS SES provider is closing", retryable=False)
            if self._client is not None:
                return
            pending = self._initializing
            if pending is not None and pending.done():
                if pending.cancelled() or pending.exception() is not None:
                    # Only a fully settled construction failure can be retried.
                    pending = self._initializing = None
                else:
                    # A construction whose awaiting caller cancelled.
                    self._client = pending.result()
                    return
            if pending is None:
                pending = self._initializing = self._start_work(self._create_client)
        client = await self._owned(pending)
        with self._lock:
            if self._closing:
                raise EmailProviderError("AWS SES provider is closing", retryable=False)
            if self._client is None:
                self._client = client

    async def _invoke(self, operation: str, **kwargs: Any) -> Any:
        with self._lock:
            client = self._require_client()
            future = self._start_work(getattr(client, operation), **kwargs)
        return await self._owned(future)

    async def send_email(self, request: SendEmailRequest) -> SendEmailResponse:
        """Send a single email via AWS SES.

        Args:
            request: Email send request

        Returns:
            Email send response
        """
        try:
            # Taken before the first await, so later changes by the caller cannot alter it.
            request = _snapshot(request)
        except Exception as e:  # A malformed request fails this send only.
            return self._failure(e)
        await self.initialize()

        try:
            # If there are attachments, use raw email
            if request.attachments:
                return await self._send_raw_email(request)
            else:
                return await self._send_simple_email(request)
        except Exception as e:
            return self._failure(e)

    def _failure(self, error: Exception) -> SendEmailResponse:
        return SendEmailResponse(
            success=False,
            timestamp=datetime.utcnow(),
            error={
                "code": self._error_code(error),
                "message": self._error_message(error),
                "retryable": self._is_retryable_error(error),
            },
        )

    async def send_bulk_email(self, requests: list[SendEmailRequest]) -> list[SendEmailResponse]:
        """Send multiple emails via AWS SES.

        Args:
            requests: List of email send requests

        Returns:
            List of email send responses
        """
        # AWS SES doesn't have a true bulk send API for different content
        # Send concurrently with a limit
        semaphore = asyncio.Semaphore(10)  # Max 10 concurrent sends

        async def send_with_semaphore(req: SendEmailRequest) -> SendEmailResponse:
            async with semaphore:
                return await self.send_email(req)

        responses = await asyncio.gather(
            *[send_with_semaphore(req) for req in requests],
            return_exceptions=False,
        )
        return list(responses)

    def validate_email(self, email: str) -> bool:
        """Validate an email address.

        Args:
            email: Email address to validate

        Returns:
            True if valid, False otherwise
        """
        pattern = r"^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$"
        return bool(re.match(pattern, email))

    async def is_healthy(self) -> bool:
        """Check if AWS SES is healthy.

        Returns:
            True if healthy, False otherwise
        """
        if not self._client:
            return False

        try:
            # Try to get send quota as a health check
            await self._invoke("get_send_quota")
            return True
        except Exception:
            return False

    async def close(self) -> None:
        """Stop admission and drain SDK work before closing the client.

        Callable from any event loop or thread. Cancelling this await does not
        cancel the drain; await close again to observe completion. Socket
        timeouts are not a hard overall deadline: DNS or a trickling peer can
        extend this wait.
        """
        with self._lock:
            self._closing = True
            if self._close_future is None:
                closing: concurrent.futures.Future[None] = concurrent.futures.Future()
                # Published only once its drain thread runs, so a start failure
                # lets a later close() try again (admission stays closed).
                threading.Thread(
                    target=self._drain_and_close,
                    args=(closing,),
                    name="sendfn-ses-close",
                    daemon=True,
                ).start()
                self._close_future = closing
            closing = self._close_future
        await self._owned(closing)

    def _drain_and_close(self, outcome: concurrent.futures.Future[None]) -> None:
        try:
            with self._lock:
                pending = tuple(self._pending)
            concurrent.futures.wait(pending)
            with self._lock:
                client = self._client
                construction = self._initializing
                executor = self._executor
            if client is None and construction is not None:
                if not construction.cancelled() and construction.exception() is None:
                    client = construction.result()
            try:
                if client is not None:
                    client.close()
            finally:
                with self._lock:
                    self._client = None
                if executor is not None:
                    executor.shutdown(wait=True)
        except BaseException as error:  # Retained for every close await.
            outcome.set_exception(error)
        else:
            outcome.set_result(None)

    async def _send_simple_email(self, request: SendEmailRequest) -> SendEmailResponse:
        """Send a simple email without attachments."""
        destination = {"ToAddresses": request.to}
        if request.cc:
            destination["CcAddresses"] = request.cc
        if request.bcc:
            destination["BccAddresses"] = request.bcc

        message: dict[str, Any] = {
            "Subject": {"Data": request.subject, "Charset": "UTF-8"},
            "Body": {},
        }

        if request.html:
            message["Body"]["Html"] = {"Data": request.html, "Charset": "UTF-8"}
        if request.text:
            message["Body"]["Text"] = {"Data": request.text, "Charset": "UTF-8"}

        kwargs: dict[str, Any] = {
            "Source": request.from_email,
            "Destination": destination,
            "Message": message,
        }

        if request.reply_to:
            kwargs["ReplyToAddresses"] = [request.reply_to]

        if self.config.configuration_set_name:
            kwargs["ConfigurationSetName"] = self.config.configuration_set_name
        if request.tags:
            kwargs["Tags"] = [
                {"Name": name, "Value": value} for name, value in request.tags.items()
            ]

        response = await self._invoke("send_email", **kwargs)

        return SendEmailResponse(
            success=True,
            provider_message_id=response["MessageId"],
            timestamp=datetime.utcnow(),
        )

    def _require_client(self) -> Any:
        if self._client is None:
            raise EmailProviderError("AWS SES client is not initialized")
        return self._client

    async def _send_raw_email(self, request: SendEmailRequest) -> SendEmailResponse:
        """Send a raw email with attachments."""
        msg = MIMEMultipart()
        msg["Subject"] = request.subject
        msg["From"] = request.from_email
        msg["To"] = ", ".join(request.to)

        if request.cc:
            msg["Cc"] = ", ".join(request.cc)
        if request.reply_to:
            msg["Reply-To"] = request.reply_to

        # Keep alternative representations together before adding attachments.
        alternatives = MIMEMultipart("alternative")
        if request.text:
            alternatives.attach(MIMEText(request.text, "plain", "utf-8"))
        if request.html:
            alternatives.attach(MIMEText(request.html, "html", "utf-8"))
        msg.attach(alternatives)

        # Add attachments
        if request.attachments:
            for attachment in request.attachments:
                content = decode_attachment_content(attachment.content, attachment.encoding)
                part = MIMEApplication(content)
                part.add_header(
                    "Content-Disposition",
                    "attachment",
                    filename=attachment.filename,
                )
                if attachment.content_type:
                    part.set_type(attachment.content_type)
                msg.attach(part)

        # Build destinations
        destinations = request.to[:]
        if request.cc:
            destinations.extend(request.cc)
        if request.bcc:
            destinations.extend(request.bcc)

        kwargs: dict[str, Any] = {
            "Source": request.from_email,
            "Destinations": destinations,
            "RawMessage": {"Data": msg.as_string()},
        }

        if self.config.configuration_set_name:
            kwargs["ConfigurationSetName"] = self.config.configuration_set_name
        if request.tags:
            kwargs["Tags"] = [
                {"Name": name, "Value": value} for name, value in request.tags.items()
            ]

        response = await self._invoke("send_raw_email", **kwargs)

        return SendEmailResponse(
            success=True,
            provider_message_id=response["MessageId"],
            timestamp=datetime.utcnow(),
        )

    def _is_retryable_error(self, error: Exception) -> bool:
        """Check if an error is retryable.

        Args:
            error: Exception that occurred

        Returns:
            True if retryable, False otherwise
        """
        error_name = self._aws_error_name(error)
        retryable_errors = [
            "Throttling",
            "ThrottlingException",
            "ServiceUnavailable",
            "InternalFailure",
            "RequestTimeout",
            # Explicit throttling: SES refused the message.
            "TooManyRequestsException",
            # Connection never opened, so nothing reached SES: safe to send again.
            "EndpointConnectionError",
            "ConnectTimeoutError",
        ]
        if error_name in retryable_errors:
            return True
        # Any explicit HTTP 429 is a refusal, whatever its error code.
        response = getattr(error, "response", None)
        metadata = response.get("ResponseMetadata") if isinstance(response, dict) else None
        return isinstance(metadata, dict) and metadata.get("HTTPStatusCode") == 429

    def _aws_error_name(self, error: Exception) -> str:
        """Extract the stable AWS error code when boto-style response metadata exists."""
        response = getattr(error, "response", None)
        if isinstance(response, dict):
            error_block = response.get("Error")
            if isinstance(error_block, dict):
                code = error_block.get("Code")
                if isinstance(code, str) and code:
                    return code

        return type(error).__name__

    def _error_message(self, error: Exception) -> str:
        """The error text, except for transport failures, whose text names the request URL."""
        if _is_transport_error(error):
            return f"AWS SES transport failure ({type(error).__name__})"
        return str(error)

    def _error_code(self, error: Exception) -> str:
        """Map provider exceptions to stable provider-facing codes."""
        error_name = self._aws_error_name(error)
        if error_name in {"Throttling", "ThrottlingException"}:
            return "THROTTLING"
        return error_name
