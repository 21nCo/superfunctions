"""Database URL detection and password learning in the secret scanner."""

from typing import Any, Callable, List

import pytest
from stdlib_checks import sec44_check as checks

from secfn.scanning import SecretScanner, SecretScannerConfig, patterns
from secfn.storage import FileStorage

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
