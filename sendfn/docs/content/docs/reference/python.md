---
title: Python SDK reference
description: Install, configure and use sendfn 0.0.1 from PyPI.
---

These examples are for `sendfn` 0.0.1 on PyPI. It supports email (AWS SES), push (APNS and
FCM) and a console SMS provider for development. See [Python SDK](/docs/python) for what 0.0.1
doesn't have yet, including SNS signature checks on the SES webhook.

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

For both email and push (`all` excludes web-framework extras):

```bash
pip install 'sendfn[all]'
```

For FastAPI integration:

```bash
pip install 'sendfn[fastapi]'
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

- Email through AWS SES, with attachments
- Templates with variables, conditionals and loops
- A suppression list
- Delivery event records
- Push through FCM and APNS (the `push` extra)
- A console SMS provider for development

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

## License

MIT License - see LICENSE file for details.

## Links

- [Documentation](https://sendfn.com/docs)
- [GitHub](https://github.com/21nCo/superfunctions)
- [Issues](https://github.com/21nCo/superfunctions/issues)
