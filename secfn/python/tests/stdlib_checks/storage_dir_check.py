"""Check the storage directory's start-up rules with the standard library only.

Run: python3.12 -I -B secfn/python/tests/stdlib_checks/storage_dir_check.py

Loads the real secfn.storage module without the package's dependencies: the
secfn package is a bare namespace and secfn.types holds stand-in models.
"""

import errno
import importlib
import os
import stat
import sys
import tempfile
import types
import warnings
from pathlib import Path
from unittest import TestCase, main, mock

PACKAGE = Path(__file__).resolve().parents[2] / "secfn"
MODELS = ("RateLimitEntry", "Role", "Secret", "SecretAccess", "SecurityEvent", "UserRole")


def load_storage() -> type:
    package = types.ModuleType("secfn")
    package.__path__ = [str(PACKAGE)]
    models = types.ModuleType("secfn.types")
    for name in MODELS:
        setattr(models, name, type(name, (), {}))
    sys.modules.update({"secfn": package, "secfn.types": models})
    storage: type = importlib.import_module("secfn.storage").FileStorage
    return storage


FileStorage = load_storage()


class StorageDirectoryCheck(TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory(prefix="secfn_check_")
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name) / "store"
        self.base.mkdir()

    def start(self, path: Path, refuse: bool) -> list[str]:
        """Create the storage and return its warnings."""
        refusal = PermissionError(errno.EPERM, "Operation not permitted")
        fchmod = mock.Mock(side_effect=refusal) if refuse else os.fchmod
        with mock.patch.object(os, "fchmod", fchmod), warnings.catch_warnings(record=True) as seen:
            warnings.simplefilter("always")
            FileStorage(str(path))
        return [str(warning.message) for warning in seen]

    def assert_warned(self, messages: list[str]) -> None:
        self.assertEqual(len(messages), 1, messages)
        self.assertIn("accessible to other users", messages[0])

    def test_refused_writable_directory_stops_start_up(self) -> None:
        for mode in (0o770, 0o777):
            with self.subTest(mode=oct(mode)):
                self.base.chmod(mode)
                with self.assertRaises(PermissionError) as raised:
                    self.start(self.base, refuse=True)
                self.assertIn(str(self.base), str(raised.exception))

    def test_refused_readable_directory_warns(self) -> None:
        self.base.chmod(0o755)
        self.assert_warned(self.start(self.base, refuse=True))

    def test_symlinked_writable_directory_warns(self) -> None:
        self.base.chmod(0o777)
        link = self.base.with_name("link")
        link.symlink_to(self.base, target_is_directory=True)
        # fchmod works here, so tightening the target would show in its mode.
        self.assert_warned(self.start(link, refuse=False))
        self.assertEqual(stat.S_IMODE(self.base.stat().st_mode), 0o777)

    def test_writable_directory_is_tightened(self) -> None:
        for mode in (0o770, 0o777):
            with self.subTest(mode=oct(mode)):
                self.base.chmod(mode)
                self.assertEqual(self.start(self.base, refuse=False), [])
                self.assertEqual(stat.S_IMODE(self.base.stat().st_mode), 0o700)


if __name__ == "__main__":
    main()
