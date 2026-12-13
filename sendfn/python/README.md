# SendFn Python SDK

Self-hosted communications platform SDK for email, push notifications, and SMS.

## Installation

```bash
pip install sendfn
```

For email support (AWS SES):

```bash
pip install 'sendfn[email]'
```

For push notification support:

```bash
pip install 'sendfn[push]'
```

For email, push, and database support (`all` excludes web-framework extras):

```bash
pip install 'sendfn[all]'
```

For FastAPI integration:

```bash
pip install 'sendfn[fastapi]'
```

## Verify From Repo Root

Use a Python 3.10+ interpreter when running the repo-local package commands.

```bash
python -m pip install -e ./packages/python-core
python -m pip install -e './sendfn/python[dev,email,push,fastapi]'
python -m pytest sendfn/python/tests
```

## Quick Start

### Email Sending

```python
import asyncio
import os

async def main():
    from sendfn import create_sendfn, SendfnConfig
    from sendfn.models import EmailConfig, AwsSesConfig, SendEmailParams
    from sendfn.database import MemoryAdapter

    # Create configuration
    config = SendfnConfig(
        database=MemoryAdapter(),
        email=EmailConfig(
            from_email="noreply@example.com",
            from_name="My App",
            aws_ses=AwsSesConfig(
                access_key_id=os.environ["AWS_ACCESS_KEY_ID"],
                secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"],
                region="us-east-1",
            ),
        ),
    )

    # Create client
    sendfn = create_sendfn(config)

    # Send an email
    transaction = await sendfn.send_email(
        SendEmailParams(
            user_id="user-123",
            to="user@example.com",
            subject="Welcome!",
            html="<h1>Welcome to our app!</h1>",
            text="Welcome to our app!",
        )
    )

    print(f"Email sent! Transaction ID: {transaction.id}")

if __name__ == "__main__":
    asyncio.run(main())
```

### Using Templates

```python
async def register_welcome(sendfn):
    from sendfn.models import EmailTemplate, SendEmailParams

    # Register a custom template
    template = EmailTemplate(
        id="welcome",
        name="Welcome Email",
        subject="Welcome to {{appName}}!",
        html="<h1>Hi {{userName}}!</h1><p>Welcome to {{appName}}.</p>",
        variables=["userName", "appName"],
    )

    await sendfn.register_template(template)

    # Send email using template
    transaction = await sendfn.send_email(
        SendEmailParams(
            user_id="user-123",
            to="user@example.com",
            template_id="welcome",
            template_data={
                "userName": "John",
                "appName": "My App",
            },
        )
    )

# Call `await register_welcome(sendfn)` inside main() after creating the client.
```

### Suppression List

```python
async def manage_suppression(sendfn):
    # Check if email is suppressed
    result = await sendfn.check_suppression_list("user@example.com")
    if result["suppressed"]:
        print(f"Email is suppressed: {result['entry'].reason}")

    # Add to suppression list
    await sendfn.add_to_suppression_list(
        email="spam@example.com",
        reason="manual",
        source="admin-action",
    )

    # Remove from suppression list
    await sendfn.remove_from_suppression_list("user@example.com")

# Call `await manage_suppression(sendfn)` inside main() after creating the client.
```

### Event Tracking

```python
async def show_events(sendfn):
    # Get events for an email transaction
    events = await sendfn.get_email_events(transaction_id="...")

    for event in events:
        print(f"{event.event_type} at {event.event_timestamp}")

# Call `await show_events(sendfn)` inside main() after creating the client.
```

## Features

- ✅ **Email Sending** - AWS SES support with attachments
- ✅ **Template Engine** - Variable interpolation, conditionals, loops
- ✅ **Suppression Lists** - Automatic bounce and complaint handling
- ✅ **Event Tracking** - Track delivery, bounces, opens, clicks
- ✅ **Database Agnostic** - Works with any database via adapters
- ✅ **Push Notifications** - FCM and APNS support with the `push` extra
- ✅ **SMS** - Basic SMS provider abstraction and console provider support

## Configuration

### Email Configuration

```python
import os
EmailConfig(
    from_email="noreply@example.com",  # Required
    from_name="My App",  # Optional
    reply_to="support@example.com",  # Optional
    aws_ses=AwsSesConfig(
        access_key_id=os.environ["AWS_ACCESS_KEY_ID"],
        secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"],
        region="us-east-1",
        configuration_set_name="my-config-set",  # Optional
    ),
)
```

### Options

```python
SendfnOptions(
    suppression_enabled=True,  # Enable suppression list checking
    retry_attempts=3,  # Number of retry attempts
    retry_delay=1000,  # Delay between retries (ms)
    event_tracking=True,  # Enable event tracking
)
```

## Database Adapters

### Memory Adapter (for testing)

```python
from sendfn.database import MemoryAdapter

adapter = MemoryAdapter()
```

### With Superfunctions DB

Install the SQLAlchemy integration and a driver for your database:

```bash
python -m pip install 'sendfn[database]' psycopg
```

```python
import os
from sqlalchemy import create_engine
from sendfn.database import create_sqlalchemy_schema
from superfunctions_sqlalchemy import create_adapter

engine = create_engine(os.environ["DATABASE_URL"])
create_sqlalchemy_schema(engine)  # New installations; use this metadata in migrations for existing databases.
adapter = create_adapter(engine)
```

For Alembic or another migration runner, import `build_sqlalchemy_metadata()` from
`sendfn.database` and use the returned metadata as the migration target. When the
adapter uses a `namespace_prefix`, pass the same prefix to the schema helper.

## Development

```bash
python -m pip install -e ./packages/python-core
python -m pip install -e './sendfn/python[dev,email,push,fastapi]'
python -m pytest sendfn/python/tests
```

## Webhook Setup

Authorize every SNS topic that may deliver SES lifecycle events. SendFn does not expose the handler with an empty allowlist.

```python
config = SendfnConfig(
    database=adapter,
    aws_sns_topic_arns=[
        "arn:aws:sns:us-east-1:123456789012:sendfn-production",
    ],
)
sendfn = create_sendfn(config)
handler = sendfn.get_webhook_handlers()["awsSes"]
```

AWS SES webhook endpoints must receive the full SNS envelope unchanged. The handler contract expects the original SNS signature fields (`Signature`, `SigningCertURL`, `Timestamp`, and `Message`) so signature verification can run before lifecycle events are trusted. Do not strip the SNS wrapper or forward only the inner SES JSON.

## Examples

- `examples/basic_email.py`
- `examples/templates.py`
- `examples/suppression.py`

## SES operation ownership and shutdown

`AwsSesConfig` accepts `connectTimeout`/`readTimeout` (seconds, greater than zero,
at most 120; defaults 5/10) and an optional trusted `endpointUrl`. The default uses
the AWS regional endpoint. An override must be an HTTP(S) URL string with a valid host
name or IP address (no IPv6 zone ID) and no embedded credentials, query or fragment; use HTTPS for
production. It is checked when the provider is built, and the error never repeats
the rejected value. Transport failures are reported as `AWS SES transport failure
(<error type>)` rather than botocore's text, which names the request URL. Credentials remain explicit. The SDK makes
**one HTTP attempt per provider call**; SendFn's higher-level retry/backoff policy
remains responsible for any retry. This removes hidden multiplication of retries
inside Botocore.

A fully settled client-construction failure can be retried by a later call;
concurrent callers share one construction task. Cancelled construction remains
owned, and closing prevents any new construction attempt.

Provider initialization, sends and health checks run on a provider-owned thread
pool and remain tracked if their awaiting caller cancels. `pending_operations`
reports outstanding SDK operations. Cancellation means the external result is
unknown: it does not cancel an already running thread, and must not be interpreted
as permission to send the same email again. Because the work is not tied to an event
loop, one provider can serve callers on several loops and threads at once (for
example a threaded server whose Flask bridge runs `asyncio.run` per request), and
`close()` can be awaited from any of them. `close()` stops new admissions, drains
admitted operations, closes the SDK client and shuts the pool down. Cancelling a
`close()` await leaves its drain running; await `close()` again to observe
completion. A close failure is retained for every later close await, including when
its original caller cancelled. A closed provider cannot be reopened.

A connection that could not be opened (`EndpointConnectionError`,
`ConnectTimeoutError`) never reached SES, and explicit throttling
(`Throttling`, `TooManyRequestsException`, or any other HTTP 429 that botocore
parses, so that its status is known) is a refusal, so both are reported as
retryable and SendFn's retry policy may send again. A read timeout or a dropped response is not
retryable: SES may already have accepted the message.

Socket bounds are **not a hard overall wall-clock deadline**: DNS resolution or a
peer that keeps supplying bytes can extend operation/drain time. A shutdown that
cannot finish draining has outstanding work and is not cleanly complete. Use a
process-level supervisor if hard termination is required. `Sendfn.close()` shares one shutdown between concurrent callers (on any loop or
thread), closes every provider and the database even if one fails, and then raises
the first failure. A shutdown that failed, or was cancelled because its event loop
ended, is not final: a later `close()` closes only what is still open. These semantics cover the real SES provider, not arbitrary
application-supplied providers.

## License

MIT License - see LICENSE file for details.

## Links

- [Documentation](https://sendfn.com/docs)
- [GitHub](https://github.com/21nCo/superfunctions)
- [Issues](https://github.com/21nCo/superfunctions/issues)
