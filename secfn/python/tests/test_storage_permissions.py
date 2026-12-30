"""Start-up checks on the mode of the storage directory."""

import errno
import os
import re
import stat
import tempfile
import warnings
from pathlib import Path

import pytest
from stdlib_checks import sec43_check as checks

from secfn.storage import FileStorage
from secfn.storage.file_storage import KNOWN_COLLECTIONS

pytestmark = pytest.mark.skipif(os.name != "posix", reason="needs POSIX permissions")


@pytest.fixture
def refuse_fchmod(monkeypatch: pytest.MonkeyPatch) -> None:
    """Refuse every fchmod, as for a directory owned by another account."""

    def refuse(fd: int, mode: int) -> None:
        raise PermissionError(errno.EPERM, "Operation not permitted")

    monkeypatch.setattr(os, "fchmod", refuse)


def make_directory(path: Path, mode: int) -> Path:
    path.mkdir()
    path.chmod(mode)  # mkdir's own mode is subject to the umask
    return path


def mode_of(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


@pytest.mark.usefixtures("refuse_fchmod")
@pytest.mark.parametrize("mode", [0o770, 0o777, 0o720, 0o702])
def test_writable_directory_that_cannot_be_tightened_stops_start_up(
    tmp_path: Path, mode: int
) -> None:
    base = make_directory(tmp_path / "store", mode)

    with pytest.raises(PermissionError, match=re.escape(str(base))):
        FileStorage(str(base))


@pytest.mark.usefixtures("refuse_fchmod")
def test_readable_directory_that_cannot_be_tightened_only_warns(tmp_path: Path) -> None:
    base = make_directory(tmp_path / "store", 0o755)

    with pytest.warns(UserWarning, match="accessible to other users"):
        FileStorage(str(base))

    assert mode_of(base) == 0o755


def test_symlinked_writable_directory_only_warns(tmp_path: Path) -> None:
    # fchmod works here, so tightening the target would show in its mode.
    target = make_directory(tmp_path / "target", 0o777)
    link = tmp_path / "link"
    link.symlink_to(target, target_is_directory=True)

    with pytest.warns(UserWarning, match="accessible to other users"):
        FileStorage(str(link))

    assert mode_of(target) == 0o777


@pytest.mark.parametrize("mode", [0o770, 0o777])
def test_writable_directory_is_tightened_without_a_warning(tmp_path: Path, mode: int) -> None:
    base = make_directory(tmp_path / "store", mode)

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        FileStorage(str(base))

    assert mode_of(base) == 0o700


def test_only_temporary_files_the_package_can_create_are_tightened(tmp_path: Path) -> None:
    base = make_directory(tmp_path / "store", 0o700)
    for name in (*checks.OWN_NAMES, *checks.UNRELATED_NAMES):
        path = base / name
        path.write_text("{}")
        path.chmod(0o644)

    FileStorage(str(base))

    for name in checks.OWN_NAMES:
        assert mode_of(base / name) == 0o600, name
    for name in checks.UNRELATED_NAMES:
        assert mode_of(base / name) == 0o644, name


@pytest.mark.parametrize("collection", KNOWN_COLLECTIONS)
def test_leftover_temporary_file_of_every_collection_is_tightened(
    tmp_path: Path, collection: str
) -> None:
    base = make_directory(tmp_path / "store", 0o700)
    # The same call the package makes when it saves a collection.
    fd, name = tempfile.mkstemp(dir=base, prefix=f".{collection}.", suffix=".tmp")
    os.close(fd)
    leftover = Path(name)
    leftover.chmod(0o644)

    FileStorage(str(base))

    assert mode_of(leftover) == 0o600
