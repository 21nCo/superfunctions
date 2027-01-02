"""Function-owned schema; applications choose when to run migrations."""

import hashlib
import re
from typing import Any


def validate_table_name(table_name: str) -> str:
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", table_name):
        raise ValueError("Invalid table name")
    return table_name


def get_sqlalchemy_table(metadata: Any, table_name: str = "catchfn_bugs") -> Any:
    from sqlalchemy import BigInteger, Column, Index, MetaData, String, Table, Text

    validate_table_name(table_name)
    if not isinstance(metadata, MetaData):
        raise TypeError("metadata must be SQLAlchemy MetaData")
    # PostgreSQL cuts names after 63 bytes, which would drop the endings that tell the
    # indexes apart.
    prefix = table_name
    if len(table_name) > 50:
        digest = hashlib.sha256(table_name.encode()).hexdigest()
        prefix = f"{table_name[:41]}_{digest[:8]}"
    return Table(
        table_name,
        metadata,
        Column("id", String(200), primary_key=True),
        Column("app", String(200), nullable=False),
        Column("timestamp", BigInteger, nullable=False),
        Column("receivedAt", BigInteger, nullable=False),
        Column("severity", String(20), nullable=False),
        Column("tags", Text, nullable=False),
        Column("sessionId", String(200)),
        Column("replayId", String(200)),
        Column("issueId", String(200)),
        Column("payload", Text, nullable=False),
        Index(prefix + "_app_time", "app", "timestamp"),
        Index(prefix + "_app_severity", "app", "severity"),
        Index(prefix + "_session", "sessionId"),
        Index(prefix + "_replay", "replayId"),
        Index(prefix + "_issue", "issueId"),
    )
