"""Runs the scan-context cost check as part of the suite."""

import subprocess
import sys
from pathlib import Path

CHECK = Path(__file__).parent / "stdlib_checks" / "sec36_check.py"


def test_scan_context_searches_all_values_in_one_pass() -> None:
    # A separate process, because the check replaces secfn.types.
    done = subprocess.run(
        [sys.executable, "-I", "-B", str(CHECK)], capture_output=True, text=True, check=False
    )

    assert done.returncode == 0, done.stdout + done.stderr
