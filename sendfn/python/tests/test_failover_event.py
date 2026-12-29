"""The TypeScript client's failover events can be read by the Python models."""

from datetime import datetime, timezone
from typing import get_args

from sendfn.models import CommunicationEvent, EventType


def test_communication_event_accepts_failover():
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    event = CommunicationEvent(
        id="00000000-0000-4000-8000-000000000001",
        referenceId="email-1",
        referenceType="email",
        eventType="failover",
        provider="first",
        metadata={"failureClass": "failover", "nextProvider": "second"},
        eventTimestamp=now,
        createdAt=now,
    )
    assert event.event_type == "failover"
    assert "failover" in get_args(EventType)
