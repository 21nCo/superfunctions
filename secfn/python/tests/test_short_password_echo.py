"""A very short database password repeated beside a finding stays hidden."""

import pytest
from stdlib_checks.short_password_echo_check import CASES, Case

from secfn.scanning import SecretScanner, SecretScannerConfig
from secfn.storage import FileStorage


@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_scan_context_hides_a_repeated_short_password(
    case: Case, file_storage: FileStorage
) -> None:
    scanner = SecretScanner(SecretScannerConfig(storage=file_storage))

    [result] = scanner.scan_content(case.content, "test.env")

    # Equality also covers the surrounding text and the number of lines.
    assert result.context == case.expected_context
