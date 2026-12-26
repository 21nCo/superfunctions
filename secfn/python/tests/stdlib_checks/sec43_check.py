"""Temporary-file name and passwordless database URL checks, standard library only.

Run it directly where pydantic is not installed:

    python3.12 -I -B secfn/python/tests/stdlib_checks/sec43_check.py

`tests/test_storage_permissions.py` and `tests/test_database_urls.py` use the
same names and vectors against the installed package.
"""

import importlib
import sys
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Tuple

if __name__ == "__main__":
    # -I leaves the tests directory out of the import path.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from stdlib_checks import sec44_check

OWN_NAMES = (
    "events.json",
    "events.lock",
    ".events.abcd1234.tmp",
    ".user_roles.a_b_c_12.tmp",
)
UNRELATED_NAMES = (
    ".events.user-export.tmp",
    ".events.abc.tmp",
    ".events.abcd123.tmp",
    ".events.abcd12345.tmp",
    # Other letters than in OWN_NAMES: some file systems ignore case.
    ".events.WXYZ1234.tmp",
    ".events.abcd-123.tmp",
    ".events.abcd1234.tmp.bak",
    ".events.abcd1234.tmp\n",
    ".other.abcd1234.tmp",
    "events.abcd1234.tmp",
)


def check_storage_names(is_storage_file: Callable[[str], bool]) -> None:
    for name in OWN_NAMES:
        assert is_storage_file(name), f"{name!r} is not treated as a storage file"
    for name in UNRELATED_NAMES:
        assert not is_storage_file(name), f"{name!r} is treated as a storage file"


def passwordless_runs() -> Dict[str, str]:
    """Return lines of 256 KiB in which no URL has an "@"."""

    def repeat(text: str, size: int = sec44_check.PROBE_SIZE) -> str:
        return text * (size // len(text) + 1)

    plain = "postgres://h:5432/db,"
    driver = "postgresql+psycopg2://h:5432/db,"
    heads = "postgres://u:"
    third = sec44_check.PROBE_SIZE // 3
    return {
        "passwordless with a port": repeat(plain),
        "passwordless with a driver and a port": repeat(driver),
        "repeated heads": repeat(heads),
        "mixed": repeat(plain, third) + repeat(driver, third) + repeat(heads, third),
    }


def _timed_scan(scan: Callable[[str], List[Any]], name: str, text: str) -> List[Any]:
    # CPU time, and the best of three tries, so that other work on the machine
    # does not fail a scan that is fast enough.
    for _ in range(3):
        started = time.process_time()
        results = scan(text)
        if time.process_time() - started < sec44_check.PROBE_SECONDS:
            return results
    raise AssertionError(f"{name}: no try took under {sec44_check.PROBE_SECONDS}s")


def check_passwordless_runs(scan: Callable[[str], List[Any]]) -> None:
    runs = passwordless_runs()
    for name, line in runs.items():
        assert _timed_scan(scan, name, line) == [], f"{name}: a URL without a password is found"

    credentialed = sec44_check.url("postgres", "test-last")
    text = f"{runs['mixed']},{credentialed}\nbefore test-last after\n"
    results = _timed_scan(scan, "mixed with one password", text)
    assert len(results) == 1, f"mixed with one password: {len(results)} findings"
    context = results[0].context
    assert "test-last" not in context, "the password at the end of the run is visible"
    assert "\nbefore [redacted] after" in context, "the text beside the echo is lost"


def main() -> None:
    patterns, scanner = sec44_check._load_scanning()
    file_storage = importlib.import_module("secfn.storage.file_storage")
    instance = scanner.SecretScanner(scanner.SecretScannerConfig(storage=None))

    def scan(content: str) -> List[Any]:
        results: List[Any] = instance.scan_content(content, "config.txt")
        return results

    checks: Tuple[Tuple[Callable[..., None], Tuple[Any, ...]], ...] = (
        (check_storage_names, (file_storage._is_storage_file,)),
        (check_passwordless_runs, (scan,)),
        # Spans and learned passwords equal the published pattern's on 4,000 random runs.
        (sec44_check.check_against_base_pattern, (scanner.SecretScanner, patterns)),
    )
    failed = False
    for check, arguments in checks:
        try:
            check(*arguments)
        except Exception as error:
            failed = True
            print(f"FAIL {check.__name__}: {type(error).__name__}: {error}")
        else:
            print(f"ok   {check.__name__}")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
