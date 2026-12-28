"""Lets tests import the helper modules next to them under any pytest import mode.

``scripts/python_release.py`` runs a copy of this directory against the installed
wheel with ``--import-mode=importlib``, which does not add it to ``sys.path``.
"""

import sys
from pathlib import Path

TESTS_DIR = str(Path(__file__).resolve().parent)

if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)
