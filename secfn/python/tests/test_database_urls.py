"""Database URL detection and password learning in the secret scanner."""

import tracemalloc
from typing import Any, Callable, List, Optional

import pytest
from stdlib_checks import sec44_check as checks

from secfn.scanning import SecretScanner, SecretScannerConfig, patterns
from secfn.storage import FileStorage
from secfn.types import SecretPattern, Severity

Scan = Callable[[str], List[Any]]


@pytest.fixture
def scan(file_storage: FileStorage) -> Scan:
    scanner = SecretScanner(SecretScannerConfig(storage=file_storage))
    return lambda content: scanner.scan_content(content, "config.txt")


@pytest.mark.parametrize(
    "check",
    [
        checks.check_echoes,
        checks.check_url_past_the_match_end,
        checks.check_separate_echo_groups,
        checks.check_legacy_match_echo,
        checks.check_many_shared_passwords,
        checks.check_shared_password_past_the_search,
        checks.check_shared_ending_alone,
        checks.check_random_echoes,
        checks.check_positions_and_contexts,
        checks.check_long_lines,
        checks.check_memory,
    ],
)
def test_database_urls_in_scan_results(scan: Scan, check: Callable[[Scan], None]) -> None:
    check(scan)


def test_database_urls_cover_everything_the_base_pattern_covers() -> None:
    checks.check_against_base_pattern(SecretScanner, patterns)


def custom_scanner(
    file_storage: FileStorage, pattern: str, entropy: Optional[float] = None
) -> SecretScanner:
    definition = SecretPattern(
        name="Custom",
        pattern=pattern,
        entropy=entropy,
        description="Custom pattern",
        severity=Severity.HIGH,
    )
    return SecretScanner(SecretScannerConfig(storage=file_storage, patterns=[definition]))


@pytest.mark.parametrize("compiled_first", [True, False])
def test_the_compiled_pattern_decides_what_is_found(
    file_storage: FileStorage, compiled_first: bool
) -> None:
    before, after = r"test-value", patterns.DATABASE_URL_PATTERN
    if not compiled_first:
        before, after = after, before
    scanner = custom_scanner(file_storage, before)
    scanner.patterns[0].pattern = after

    results = scanner.scan_content("test-value\n" + checks.url("postgres", "test-pw"), "config.txt")

    assert [result.line for result in results] == [1 if compiled_first else 2]


def test_rejected_empty_matches_are_not_kept(file_storage: FileStorage) -> None:
    scanner = custom_scanner(file_storage, r"(?=x)", entropy=4.5)
    line = "x" * (64 * 1024)

    peak = checks.peak_memory(lambda text: scanner.scan_content(text, "config.txt"), line)

    assert peak < 16 * len(line), f"{peak // len(line)} bytes per character"


def test_a_memory_probe_keeps_an_active_trace(scan: Scan) -> None:
    was_tracing = tracemalloc.is_tracing()
    tracemalloc.start()
    try:
        held = bytearray(4 * 1024 * 1024)
        del held
        earlier_peak = tracemalloc.get_traced_memory()[1]

        peak = checks.peak_memory(scan, checks.url("postgres", "test-pw"))

        assert 0 < peak < 1024 * 1024
        assert tracemalloc.is_tracing()
        assert tracemalloc.get_traced_memory()[1] >= earlier_peak
    finally:
        if not was_tracing:
            tracemalloc.stop()
