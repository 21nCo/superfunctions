"""Owned SES Query HTTP acceptance; no AWS/provider service calls."""

import asyncio
import concurrent.futures
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from urllib.parse import parse_qs

import pytest

from sendfn.email.aws_ses import AwsSesProvider
from sendfn.email.provider import SendEmailRequest
from sendfn.errors import EmailProviderError
from sendfn.models import AwsSesConfig


@pytest.fixture
def endpoint():
    entered, release = threading.Event(), threading.Event()
    release.set()
    state = {"requests": [], "drop": False}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = parse_qs(self.rfile.read(int(self.headers["content-length"])).decode())
            state["requests"].append(body)
            entered.set()
            release.wait(5)
            if state["drop"]:
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            if body["Action"] == ["GetSendQuota"]:
                action, result = (
                    "GetSendQuota",
                    "<Max24HourSend>200</Max24HourSend><MaxSendRate>1</MaxSendRate><SentLast24Hours>0</SentLast24Hours>",
                )
            else:
                action = body["Action"][0]  # SendEmail or SendRawEmail
                result = "<MessageId>owned-message-id</MessageId>"
            response = (
                f'<{action}Response xmlns="http://ses.amazonaws.com/doc/2010-12-01/">'
                f"<{action}Result>{result}</{action}Result>"
                f"<ResponseMetadata><RequestId>owned-request</RequestId></ResponseMetadata></{action}Response>"
            ).encode()
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/xml")
                self.send_header("Content-Length", str(len(response)))
                self.end_headers()
                self.wfile.write(response)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    config = AwsSesConfig(
        accessKeyId="owned-local-key",
        secretAccessKey="owned-local-secret",
        region="us-east-1",
        endpointUrl=f"http://127.0.0.1:{server.server_port}",
        connectTimeout=1.0,
        readTimeout=2.0,
    )
    try:
        yield config, state, entered, release
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        thread.join()


def request():
    return SendEmailRequest(
        from_email="sender@example.invalid",
        to=["recipient@example.invalid"],
        subject="Owned notification",
        html="<p>Owned body</p>",
        text="Owned body",
    )


@pytest.mark.asyncio
async def test_real_query_request_single_attempt_and_client_close(endpoint):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    try:
        response = await provider.send_email(request())
        assert response.success and response.provider_message_id == "owned-message-id"
        assert provider._client.meta.config.retries["total_max_attempts"] == 1
        assert provider._client.meta.config.connect_timeout == 1.0
        assert provider._client.meta.config.read_timeout == 2.0
        assert state["requests"][0]["Action"] == ["SendEmail"]
        assert state["requests"][0]["Destination.ToAddresses.member.1"] == [
            "recipient@example.invalid"
        ]
        assert state["requests"][0]["Message.Subject.Data"] == ["Owned notification"]
        assert await provider.is_healthy()
    finally:
        await provider.close()
    assert provider.pending_operations == 0 and provider._client is None
    with pytest.raises(EmailProviderError, match="closing"):
        await provider.send_email(request())
    assert len(state["requests"]) == 2


@pytest.mark.asyncio
async def test_cancelled_send_stays_owned_and_cancelled_close_still_drains(endpoint):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    await provider.initialize()
    release.clear()
    sending = asyncio.create_task(provider.send_email(request()))
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        sending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await sending
        assert provider.pending_operations == 1
        closing = asyncio.create_task(provider.close())
        await asyncio.sleep(0.02)
        assert not closing.done()
        with pytest.raises(EmailProviderError, match="closing"):
            await provider.send_email(request())
        closing.cancel()
        with pytest.raises(asyncio.CancelledError):
            await closing
        assert provider.pending_operations == 1
        release.set()
        await provider.close()
        assert provider.pending_operations == 0 and len(state["requests"]) == 1
    finally:
        release.set()
        await provider.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("drop", [False, True])
async def test_read_timeout_or_lost_response_has_no_sdk_replay(endpoint, drop):
    config, state, entered, release = endpoint
    config.read_timeout = 0.1
    provider = AwsSesProvider(config)
    state["drop"] = drop
    if not drop:
        release.clear()
    try:
        response = await provider.send_email(request())
        assert response.success is False
        assert len(state["requests"]) == 1
        await provider.close()
        assert provider.pending_operations == 0
    finally:
        release.set()
        await provider.close()


@pytest.mark.asyncio
async def test_cancelled_initialization_remains_owned_until_close(endpoint, monkeypatch):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    constructing, finish = threading.Event(), threading.Event()
    factory = provider._create_client
    closed = []

    def slow_factory():
        constructing.set()
        finish.wait(5)
        client = factory()
        close = client.close

        def tracked_close():
            close()
            closed.append(True)

        client.close = tracked_close
        return client

    monkeypatch.setattr(provider, "_create_client", slow_factory)
    opening = asyncio.create_task(provider.initialize())
    try:
        assert await asyncio.to_thread(constructing.wait, 2)
        opening.cancel()
        with pytest.raises(asyncio.CancelledError):
            await opening
        closing = asyncio.create_task(provider.close())
        await asyncio.sleep(0.02)
        assert not closing.done()
        finish.set()
        await closing
        assert closed == [True] and provider.pending_operations == 0
        assert not state["requests"]
    finally:
        finish.set()
        await provider.close()


@pytest.mark.parametrize("value", [0, -1, 121, float("inf"), True, "1"])
def test_invalid_socket_bounds_fail_before_client_creation(value):
    with pytest.raises(ValueError):
        AwsSesConfig(
            accessKeyId="key", secretAccessKey="secret", region="us-east-1", readTimeout=value
        )


@pytest.mark.parametrize(
    "value",
    [
        "file:///tmp/email",
        "https://test-user:test-secret-value@example.invalid",
        "https://example.invalid:bad",
        "https://example.invalid/?token=test-secret-value",
        "https://ses_dev.example.invalid",
        "https://-bad.example.invalid",
        "https://[not-ipv6]",
        "http://[fe80::1%25en0]/private-path",
        "https://[v1.example]/private-path",
        "https://" + ".".join(["a" * 63] * 4) + "./private-path",
    ],
)
def test_invalid_endpoint_rejected_without_echoing_it(value):
    config = AwsSesConfig(
        accessKeyId="key", secretAccessKey="secret", region="us-east-1", endpointUrl=value
    )
    with pytest.raises(EmailProviderError) as error:
        AwsSesProvider(config)
    assert value not in str(error.value)
    assert "test-secret-value" not in repr(error.value)


@pytest.mark.parametrize(
    "value", ["http://127.0.0.1:4566", "https://email.us-east-1.amazonaws.com", "http://[::1]:9/"]
)
def test_valid_endpoint_accepted(value):
    AwsSesProvider(
        AwsSesConfig(
            accessKeyId="key", secretAccessKey="secret", region="us-east-1", endpointUrl=value
        )
    )


def test_provider_moves_between_idle_event_loops(endpoint):
    """One asyncio.run per request (the Flask bridge) keeps working."""
    config, state, _entered, _release = endpoint
    provider = AwsSesProvider(config)
    for _ in range(2):
        assert asyncio.run(provider.send_email(request())).success
    assert asyncio.run(provider.is_healthy())
    asyncio.run(provider.close())
    asyncio.run(provider.close())
    assert len(state["requests"]) == 3


def test_metadata_is_not_copied_for_the_sdk_request(endpoint):
    config, _state, _entered, _release = endpoint
    provider = AwsSesProvider(config)
    message = request()
    message.metadata = {"lock": threading.Lock()}
    attachment = SimpleNamespace(
        filename="a.txt", content=b"body", content_type="text/plain", encoding=None, lock=threading.Lock()
    )
    message.attachments = [attachment]

    async def send():
        try:
            return await provider.send_email(message)
        finally:
            await provider.close()

    assert asyncio.run(send()).success


@pytest.mark.asyncio
async def test_transport_failure_message_does_not_name_the_endpoint():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    provider = AwsSesProvider(
        AwsSesConfig(
            accessKeyId="key",
            secretAccessKey="secret",
            region="us-east-1",
            endpointUrl=f"http://127.0.0.1:{port}/private-path",
            connectTimeout=1.0,
            readTimeout=1.0,
        )
    )
    try:
        result = await provider.send_email(request())
    finally:
        await provider.close()
    assert not result.success
    assert "private-path" not in result.error["message"]
    assert result.error["message"].startswith("AWS SES transport failure")


@pytest.mark.asyncio
async def test_failed_construction_retries_once_for_concurrent_callers(endpoint, monkeypatch):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    started, finish = threading.Event(), threading.Event()
    factory = provider._create_client
    attempts = []

    def fail_once():
        attempts.append(True)
        if len(attempts) == 1:
            started.set()
            finish.wait(5)
            raise RuntimeError("temporary construction failure")
        return factory()

    monkeypatch.setattr(provider, "_create_client", fail_once)
    first = asyncio.create_task(provider.initialize())
    try:
        assert await asyncio.to_thread(started.wait, 2)
        second = asyncio.create_task(provider.initialize())
        await asyncio.sleep(0)
        finish.set()
        results = await asyncio.gather(first, second, return_exceptions=True)
        assert all(isinstance(result, RuntimeError) for result in results)
        assert len(attempts) == 1
        await asyncio.gather(provider.initialize(), provider.initialize())
        assert len(attempts) == 2
        assert (await provider.send_email(request())).success
        assert len(state["requests"]) == 1
    finally:
        finish.set()
        await provider.close()


@pytest.mark.asyncio
async def test_close_during_failed_construction_never_retries(endpoint, monkeypatch):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    started, finish = threading.Event(), threading.Event()
    attempts = []

    def fail():
        attempts.append(True)
        started.set()
        finish.wait(5)
        raise RuntimeError("temporary construction failure")

    monkeypatch.setattr(provider, "_create_client", fail)
    opening = asyncio.create_task(provider.initialize())
    try:
        assert await asyncio.to_thread(started.wait, 2)
        closing = asyncio.create_task(provider.close())
        await asyncio.sleep(0)
        finish.set()
        with pytest.raises(RuntimeError, match="temporary"):
            await opening
        await closing
        with pytest.raises(EmailProviderError, match="closing"):
            await provider.initialize()
        assert len(attempts) == 1 and provider.pending_operations == 0
        assert not state["requests"]
    finally:
        finish.set()
        await provider.close()


@pytest.mark.asyncio
async def test_cancelled_close_keeps_draining_and_later_awaits_observe_its_failure(endpoint, monkeypatch):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    await provider.initialize()
    started, finish = threading.Event(), threading.Event()
    original_close = provider._client.close

    def fail_close():
        started.set()
        finish.wait(5)
        original_close()
        raise RuntimeError("owned close failure")

    monkeypatch.setattr(provider._client, "close", fail_close)
    closing = asyncio.create_task(provider.close())
    try:
        assert await asyncio.to_thread(started.wait, 2)
        closing.cancel()
        with pytest.raises(asyncio.CancelledError):
            await closing
        finish.set()
        for _ in range(2):
            with pytest.raises(RuntimeError, match="owned close failure"):
                await asyncio.wait_for(provider.close(), timeout=2)
        assert not state["requests"]
    finally:
        finish.set()


def test_overlapping_sends_from_threads_with_their_own_loops(endpoint):
    """A threaded server running asyncio.run per request shares one provider."""
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    release.clear()
    results: list = []

    def handle():
        results.append(asyncio.run(provider.send_email(request())))

    threads = [threading.Thread(target=handle) for _ in range(2)]
    try:
        for thread in threads:
            thread.start()
        for _ in range(200):
            if len(state["requests"]) == 2:
                break
            threading.Event().wait(0.01)
        assert len(state["requests"]) == 2
        assert provider.pending_operations == 2
    finally:
        release.set()
        for thread in threads:
            thread.join(5)
    assert [result.success for result in results] == [True, True]
    asyncio.run(provider.close())
    assert provider.pending_operations == 0


def test_close_from_another_loop_drains_a_send_in_flight(endpoint):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    release.clear()
    results: list = []
    sender = threading.Thread(target=lambda: results.append(asyncio.run(provider.send_email(request()))))
    sender.start()
    try:
        assert entered.wait(2)
        closer = threading.Thread(target=lambda: asyncio.run(provider.close()))
        closer.start()
        closer.join(0.2)
        assert closer.is_alive()  # Waiting for the send to settle.
    finally:
        release.set()
    sender.join(5)
    closer.join(5)
    assert results[0].success and provider.pending_operations == 0


@pytest.mark.parametrize("value", [["https://test-user:test-secret-value@example.invalid"], 42])
def test_wrong_typed_endpoint_never_reaches_a_validation_error(value):
    config = AwsSesConfig(
        accessKeyId="key", secretAccessKey="secret", region="us-east-1", endpointUrl=value
    )
    with pytest.raises(EmailProviderError) as error:
        AwsSesProvider(config)
    assert "test-secret-value" not in repr(error.value)


@pytest.mark.asyncio
async def test_connection_refused_before_sending_is_retryable():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    provider = AwsSesProvider(
        AwsSesConfig(
            accessKeyId="key",
            secretAccessKey="secret",
            region="us-east-1",
            endpointUrl=f"http://127.0.0.1:{port}",
            connectTimeout=1.0,
            readTimeout=1.0,
        )
    )
    try:
        result = await provider.send_email(request())
    finally:
        await provider.close()
    assert not result.success and result.error["retryable"] is True


def test_job_left_queued_by_a_failed_submit_never_runs(endpoint, monkeypatch):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    calls = []

    class QueueThenFail(concurrent.futures.ThreadPoolExecutor):
        def submit(self, fn, *args, **kwargs):
            super().submit(fn, *args, **kwargs)  # Queued, as CPython does before a worker start fails.
            raise RuntimeError("can't start new thread")

    monkeypatch.setattr(concurrent.futures, "ThreadPoolExecutor", QueueThenFail)
    with pytest.raises(RuntimeError):
        provider._start_work(lambda: calls.append(True))
    provider._executor.shutdown(wait=True)
    assert not calls and provider.pending_operations == 0


def test_close_retries_a_drain_thread_that_failed_to_start(endpoint, monkeypatch):
    config, state, entered, release = endpoint
    provider = AwsSesProvider(config)
    real_thread = threading.Thread
    failures = []

    class FailOnce(real_thread):
        def start(self):
            if not failures:
                failures.append(True)
                raise RuntimeError("can't start new thread")
            super().start()

    monkeypatch.setattr(threading, "Thread", FailOnce)
    with pytest.raises(RuntimeError):
        asyncio.run(provider.close())
    monkeypatch.setattr(threading, "Thread", real_thread)
    asyncio.run(asyncio.wait_for(provider.close(), timeout=2))
    with pytest.raises(EmailProviderError, match="closing"):
        asyncio.run(provider.send_email(request()))


def test_explicit_throttling_is_retryable(endpoint):
    config, _state, _entered, _release = endpoint
    provider = AwsSesProvider(config)
    error = Exception("throttled")
    error.response = {"Error": {"Code": "TooManyRequestsException"}}  # type: ignore[attr-defined]
    assert provider._is_retryable_error(error)


def test_any_explicit_429_is_retryable(endpoint):
    config, _state, _entered, _release = endpoint
    provider = AwsSesProvider(config)
    error = Exception("throttled")
    error.response = {  # type: ignore[attr-defined]
        "Error": {"Code": "RequestThrottledException"},
        "ResponseMetadata": {"HTTPStatusCode": 429},
    }
    assert provider._is_retryable_error(error)


@pytest.mark.asyncio
async def test_malformed_attachment_fails_only_its_send(endpoint):
    config, state, _entered, _release = endpoint
    provider = AwsSesProvider(config)
    message = request()
    message.attachments = [{}]
    try:
        result = await provider.send_email(message)
    finally:
        await provider.close()
    assert not result.success and not state["requests"]
