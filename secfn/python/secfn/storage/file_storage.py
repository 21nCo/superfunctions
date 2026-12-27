"""File-based storage for secfn data."""

import errno
import json
import os
import re
import stat
import sys
import tempfile
import threading
import warnings
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple, TypeVar

from ..types import RateLimitEntry, Role, Secret, SecretAccess, SecurityEvent, UserRole

T = TypeVar("T")

# The collections this package writes. On start-up their files, lock files
# and leftover temporary files are made owner-only.
KNOWN_COLLECTIONS = ("secrets", "secret_access", "events", "roles", "user_roles", "rate_limits")

# The names tempfile.mkstemp gives _save_collection's files: its random part is
# 8 characters. Anything else belongs to another program.
_TEMPORARY_FILE = re.compile(rf"\.(?:{'|'.join(KNOWN_COLLECTIONS)})\.[a-z0-9_]{{8}}\.tmp")


def _is_storage_file(name: str) -> bool:
    for collection in KNOWN_COLLECTIONS:
        if name in (f"{collection}.json", f"{collection}.lock"):
            return True
    return _TEMPORARY_FILE.fullmatch(name) is not None


def _restrict_file(dir_fd: int, name: str, attempts: int = 3) -> None:
    """Make a regular storage file owner-only, skipping other entries."""
    for _ in range(attempts):
        try:
            info = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                return

            # The entry can still change before open. Never follow a symlink
            # or block on a FIFO that replaced the file.
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
        except FileNotFoundError:
            return  # renamed away by a concurrent write since the listing
        except OSError as error:
            # A socket or symlink may have replaced the file and made open
            # fail. Keep failing closed when the entry is still regular.
            try:
                info = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            except FileNotFoundError:
                return
            if not stat.S_ISREG(info.st_mode):
                return
            if error.errno == errno.ELOOP:
                # A regular file is back after a refused symlink.
                continue
            raise
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                return
            if info.st_nlink == 0:
                # A concurrent write replaced the file after it was opened;
                # check the new one.
                continue
            if info.st_nlink > 1:
                raise PermissionError(
                    f"secfn storage file {name} has another hard link; refusing to use it"
                )
            if stat.S_IMODE(info.st_mode) & 0o077:
                os.fchmod(fd, 0o600)
            return
        finally:
            os.close(fd)
    raise PermissionError(f"secfn storage file {name} kept changing; could not check it")

if sys.platform == "win32":  # pragma: no cover - exercised on Windows only
    import msvcrt
    import time

    def _lock_file(fd: int) -> None:
        os.lseek(fd, 0, os.SEEK_SET)
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
                return
            except OSError as error:
                # LK_LOCK gives up after about ten seconds of contention;
                # keep waiting then, but raise any other failure.
                if error.errno not in (errno.EDEADLOCK, errno.EACCES):
                    raise
                time.sleep(0.05)

    def _unlock_file(fd: int) -> None:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)

else:
    import fcntl

    def _lock_file(fd: int) -> None:
        fcntl.flock(fd, fcntl.LOCK_EX)

    def _unlock_file(fd: int) -> None:
        fcntl.flock(fd, fcntl.LOCK_UN)


class FileStorage:
    """Simple file-based JSON storage for secfn data.

    Every read-modify-write of a collection holds an exclusive lock on that
    collection's lock file, so processes and threads that share a storage
    directory never lose each other's updates. Files are written owner-only.
    """

    def __init__(self, base_path: str = ".secfn"):
        """Initialize file storage.

        Args:
            base_path: Base directory for storage files
        """
        self.base_path = Path(base_path)
        if not self.base_path.exists():
            self.base_path.mkdir(mode=0o700, parents=True, exist_ok=True)
        if os.name == "posix":
            self._restrict_permissions()
        self._thread_lock = threading.RLock()

    def _restrict_permissions(self) -> None:
        """Make the storage directory and secfn's own files in it owner-only.

        Files written by older versions may still be readable by other users
        (for example 0644). Only the collections this package writes, their
        lock files and leftover temporary files are changed; other files are
        never touched. Non-regular entries are skipped. A regular storage file
        that cannot be tightened, or that has a second hard link, stops start-up.
        The directory is tightened only when the path is the
        directory itself, not a symlink to it. If that is refused, start-up
        stops when other users can write to the directory; when they can only
        read or search it, a warning is given.
        """
        try:
            dir_fd = os.open(self.base_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            is_symlink = False
        except OSError as error:
            # A refused symlink shows as ELOOP or (on macOS) ENOTDIR.
            if error.errno not in (errno.ELOOP, errno.ENOTDIR) or not self.base_path.is_symlink():
                raise
            # A symlink to the storage directory: its files are tightened
            # through it, but the directory is only warned about.
            dir_fd = os.open(self.base_path, os.O_RDONLY | os.O_DIRECTORY)
            is_symlink = True
        try:
            self._restrict_directory(dir_fd, is_symlink)
            for name in os.listdir(dir_fd):
                if _is_storage_file(name):
                    _restrict_file(dir_fd, name)
        finally:
            os.close(dir_fd)

    def _restrict_directory(self, dir_fd: int, is_symlink: bool) -> None:
        mode = stat.S_IMODE(os.fstat(dir_fd).st_mode)
        if not mode & 0o077:
            return
        if not is_symlink:
            try:
                os.fchmod(dir_fd, 0o700)
                return
            except OSError as error:
                if mode & 0o022:
                    raise PermissionError(
                        f"secfn storage directory {self.base_path} is writable by other users "
                        "and could not be restricted to its owner (0700); refusing to use it"
                    ) from error
        warnings.warn(
            f"secfn storage directory {self.base_path} is accessible to other users; "
            "its files are owner-only, but restrict the directory to its owner (0700).",
            stacklevel=4,
        )

    def _get_collection_path(self, collection: str) -> Path:
        """Get path for a collection file.

        Args:
            collection: Collection name

        Returns:
            Path to collection JSON file
        """
        return self.base_path / f"{collection}.json"

    @contextmanager
    def _locked(self, collection: str) -> Iterator[None]:
        """Hold the collection's exclusive inter-process lock."""
        lock_path = self.base_path / f"{collection}.lock"
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            _lock_file(fd)
        except BaseException:
            os.close(fd)
            raise
        try:
            yield
        finally:
            # Closing the descriptor releases the lock too, so a failed
            # unlock or close must not turn a committed write into an error.
            try:
                _unlock_file(fd)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass

    def _load_collection(self, collection: str) -> Dict[str, Any]:
        """Load collection from file.

        Args:
            collection: Collection name

        Returns:
            Dictionary of items keyed by ID
        """
        path = self._get_collection_path(collection)
        if not path.exists():
            return {}

        with open(path, "r") as f:
            data: Dict[str, Any] = json.load(f)
            return data

    def _save_collection(self, collection: str, data: Dict[str, Any]) -> None:
        """Save collection to file.

        Callers hold the collection lock. The data goes to a fresh owner-only
        temporary file that then replaces the collection atomically.

        Args:
            collection: Collection name
            data: Dictionary of items to save
        """
        path = self._get_collection_path(collection)
        fd, temp_name = tempfile.mkstemp(
            dir=self.base_path, prefix=f".{collection}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(data, f, indent=2)
                # The data must be on disk before the rename, or a crash can
                # leave the rename without it: an empty or truncated file.
                f.flush()
                os.fsync(f.fileno())
            os.replace(temp_name, path)
        except BaseException:
            try:
                os.unlink(temp_name)
            except FileNotFoundError:
                pass
            raise
        self._sync_directory()

    def _sync_directory(self) -> None:
        """Persist the directory entry of a completed rename (POSIX only).

        Best effort: the new data is already in place, so a failure here must
        not report the committed write as failed.
        """
        if os.name != "posix":
            return
        try:
            # O_DIRECTORY | O_NONBLOCK: never blocks on something else put in
            # the directory's place.
            fd = os.open(self.base_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK)
        except OSError:
            return
        try:
            os.fsync(fd)
        except OSError:
            # Directory sync is unsupported on some filesystems. The rename succeeded.
            pass
        finally:
            try:
                os.close(fd)
            except OSError:
                # Closing the directory descriptor cannot undo the rename.
                pass

    def modify(
        self, collection: str, update: Callable[[Dict[str, Any]], Tuple[bool, T]]
    ) -> T:
        """Run one atomic read-modify-write of a collection.

        `update` receives the collection's items, may change them in place, and
        returns `(changed, result)`; the items are written back only when
        `changed` is true. No other writer can interleave with the update.
        `update` must only change the items it is given: calling storage from
        it (above all `modify` on the same collection) can deadlock.
        """
        with self._thread_lock, self._locked(collection):
            items = self._load_collection(collection)
            changed, result = update(items)
            if changed:
                self._save_collection(collection, items)
            return result

    async def save(self, collection: str, id: str, data: Dict[str, Any]) -> None:
        """Save an item to a collection.

        Args:
            collection: Collection name
            id: Item ID
            data: Item data
        """

        def put(items: Dict[str, Any]) -> Tuple[bool, None]:
            items[id] = data
            return True, None

        self.modify(collection, put)

    async def get(self, collection: str, id: str) -> Optional[Dict[str, Any]]:
        """Get an item from a collection.

        Args:
            collection: Collection name
            id: Item ID

        Returns:
            Item data or None if not found
        """
        items = self._load_collection(collection)
        return items.get(id)

    async def find(
        self, collection: str, query: Optional[Dict[str, Any]] = None
    ) -> List[Dict[str, Any]]:
        """Find items in a collection matching query.

        Args:
            collection: Collection name
            query: Query dict (simple key-value matching)

        Returns:
            List of matching items
        """
        items = self._load_collection(collection)
        results = list(items.values())

        if query:
            filtered = []
            for item in results:
                match = True
                for key, value in query.items():
                    if key not in item or item[key] != value:
                        match = False
                        break
                if match:
                    filtered.append(item)
            results = filtered

        return results

    async def delete(self, collection: str, id: str) -> None:
        """Delete an item from a collection.

        Args:
            collection: Collection name
            id: Item ID
        """

        def remove(items: Dict[str, Any]) -> Tuple[bool, None]:
            if id not in items:
                return False, None
            del items[id]
            return True, None

        self.modify(collection, remove)

    # Convenience methods for specific collections
    async def save_secret(self, secret: Secret) -> None:
        """Save a secret."""
        await self.save("secrets", secret.id, secret.model_dump(by_alias=True))

    async def get_secret_by_key(self, key: str) -> Optional[Secret]:
        """Get secret by key."""
        secrets = await self.find("secrets", {"key": key})
        if secrets:
            return Secret(**secrets[0])
        return None

    async def list_secrets(
        self, filter: Optional[Dict[str, Any]] = None
    ) -> List[Secret]:
        """List all secrets with optional filter."""
        query = {}
        if filter:
            if "environment" in filter:
                query["environment"] = filter["environment"]
        secrets_data = await self.find("secrets", query)
        return [Secret(**s) for s in secrets_data]

    async def delete_secret(self, secret_id: str) -> None:
        """Delete a secret."""
        await self.delete("secrets", secret_id)

    async def log_secret_access(self, access: SecretAccess) -> None:
        """Log secret access."""
        await self.save("secret_access", access.id, access.model_dump(by_alias=True))

    async def get_secret_access_log(
        self, secret_id: str, limit: int = 100
    ) -> List[SecretAccess]:
        """Get access log for a secret."""
        all_access = await self.find("secret_access", {"secretId": secret_id})
        # Sort by timestamp descending
        all_access.sort(key=lambda x: x.get("timestamp", 0), reverse=True)
        return [SecretAccess(**a) for a in all_access[:limit]]

    async def save_event(self, event: SecurityEvent) -> None:
        """Save a security event."""
        await self.save("events", event.id, event.model_dump(by_alias=True))

    async def query_events(
        self, query: Optional[Dict[str, Any]] = None
    ) -> List[SecurityEvent]:
        """Query security events."""
        events_data = await self.find("events", query)
        return [SecurityEvent(**e) for e in events_data]

    async def save_role(self, role: Role) -> None:
        """Save a role."""
        await self.save("roles", role.id, role.model_dump(by_alias=True))

    async def get_role(self, role_id: str) -> Optional[Role]:
        """Get a role by ID."""
        role_data = await self.get("roles", role_id)
        if role_data:
            return Role(**role_data)
        return None

    async def save_user_role(self, user_role: UserRole) -> None:
        """Save a user role assignment."""
        key = f"{user_role.user_id}:{user_role.role_id}"
        await self.save("user_roles", key, user_role.model_dump(by_alias=True))

    async def get_user_roles(self, user_id: str) -> List[UserRole]:
        """Get all roles for a user."""
        all_roles = await self.find("user_roles")
        user_roles = [r for r in all_roles if r.get("userId") == user_id]
        return [UserRole(**r) for r in user_roles]

    async def save_rate_limit_entry(self, entry: RateLimitEntry) -> None:
        """Save a rate limit entry."""
        await self.save("rate_limits", entry.key, entry.model_dump(by_alias=True))

    async def update_rate_limit_entry(
        self,
        key: str,
        update: Callable[[Optional[RateLimitEntry]], Tuple[Optional[RateLimitEntry], T]],
    ) -> T:
        """Atomically read, update and write one rate limit entry.

        `update` receives the stored entry (or None) and returns the entry to
        store (None keeps the stored one unchanged) and a result to return.
        """

        def apply(items: Dict[str, Any]) -> Tuple[bool, T]:
            data = items.get(key)
            entry, result = update(RateLimitEntry(**data) if data else None)
            if entry is None:
                return False, result
            items[key] = entry.model_dump(by_alias=True)
            return True, result

        return self.modify("rate_limits", apply)

    async def get_rate_limit_entry(self, key: str) -> Optional[RateLimitEntry]:
        """Get a rate limit entry."""
        entry_data = await self.get("rate_limits", key)
        if entry_data:
            return RateLimitEntry(**entry_data)
        return None
