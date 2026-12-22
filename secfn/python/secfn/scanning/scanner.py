"""Secret scanner for detecting hardcoded secrets in code."""

import os
import re
import sys
import time
from collections import deque
from pathlib import Path
from typing import Deque, Dict, Iterator, List, Optional, Set, Tuple
from urllib.parse import unquote

from ..storage.file_storage import FileStorage
from ..types import SecretPattern, SecretScanResult
from ..utils.helpers import calculate_entropy, generate_id, redact_secret
from .patterns import DATABASE_URL_PATTERN, DEFAULT_PATTERNS, DatabaseUrl, iter_database_urls
from .redaction import Span, merge_spans, occurrence_spans, private_key_spans, redact_spans

# Captured groups shorter than this are too generic to redact everywhere,
# unless the pattern names the group "secret".
MIN_CAPTURED_VALUE = 8

# Database URL heads that share one "@" are ambiguous: each could start the
# password. This many of the innermost ones are learned whole, which keeps the
# learned text proportional to the input. All longer ones end with the longest
# of these, so their echoes are found by that ending.
MAX_SHARED_PASSWORDS = 8

# The echo search skips an already redacted span at least this long. A shorter
# one is cheaper to search than to split the search around.
MIN_SKIPPED_SPAN = 4096

# The echo search looks up more equally long values than this in one pass.
MIN_GROUP_LOOKUP = 256


def _learn_password(password: str, values: Set[str]) -> None:
    """Add a URL password and its percent-decoded form, which can appear elsewhere too."""
    values.update(value for value in (password, unquote(password)) if value)


class SecretScannerConfig:
    """Configuration for secret scanner."""

    def __init__(
        self,
        storage: FileStorage,
        patterns: Optional[List[SecretPattern]] = None,
        exclude_paths: Optional[List[str]] = None,
        min_entropy: float = 3.5,
        max_file_size: int = 1024 * 1024,  # 1MB
    ):
        """Initialize scanner config.

        Args:
            storage: Storage backend
            patterns: Secret patterns to use (defaults to DEFAULT_PATTERNS)
            exclude_paths: Paths to exclude from scanning
            min_entropy: Minimum entropy for matches
            max_file_size: Maximum file size to scan (bytes)
        """
        self.storage = storage
        self.patterns = patterns or DEFAULT_PATTERNS
        self.exclude_paths = exclude_paths or []
        self.min_entropy = min_entropy
        self.max_file_size = max_file_size


class SecretScanner:
    """Scanner for detecting hardcoded secrets in files."""

    def __init__(self, config: SecretScannerConfig):
        """Initialize secret scanner.

        Args:
            config: Scanner configuration
        """
        self.storage = config.storage
        self.patterns = config.patterns
        self.exclude_paths = config.exclude_paths
        self.min_entropy = config.min_entropy
        self.max_file_size = config.max_file_size

        # Compile regex patterns
        self.compiled_patterns = [
            (p, re.compile(p.pattern)) for p in self.patterns
        ]

    async def scan_file(self, file_path: str) -> List[SecretScanResult]:
        """Scan a single file for secrets.

        Args:
            file_path: Path to file to scan

        Returns:
            List of scan results
        """
        results: List[SecretScanResult] = []
        path = Path(file_path)

        # Check file size
        if path.stat().st_size > self.max_file_size:
            return results

        # Read file content
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
        except Exception:
            return results

        return self.scan_content(content, str(path))

    def scan_content(self, content: str, file: str) -> List[SecretScanResult]:
        """Scan text for secrets.

        No result carries a raw secret: `match` holds the redacted value, and
        `context` is cut from a copy of the content with every pattern match
        (including ones the entropy filter rejects) and every private-key
        block redacted.

        Args:
            content: Text to scan
            file: Path reported on each result

        Returns:
            List of scan results
        """
        results: List[SecretScanResult] = []
        spans: List[Span] = []
        found: List[Tuple[SecretPattern, int, int, float]] = []

        values: Set[str] = set()
        endings: Dict[str, int] = {}

        for pattern_def, compiled_pattern in self.compiled_patterns:
            if pattern_def.pattern == DATABASE_URL_PATTERN:
                matches = self._find_database_urls(content, spans, values, endings)
            else:
                matches = self._find_matches(compiled_pattern, content, spans, values)

            for start, end in matches:
                entropy = calculate_entropy(content[start:end])

                # Check minimum entropy if specified
                if pattern_def.entropy and entropy < self.min_entropy:
                    continue

                found.append((pattern_def, start, end, entropy))

        if not found:
            return results

        # Other occurrences only need redacting where they reach a returned
        # context window, including ones (from a multi-line custom pattern)
        # that cross a window's edge.
        values_by_length: Dict[int, Set[str]] = {}
        for value in values:
            values_by_length.setdefault(len(value), set()).add(value)
        windows = self._context_windows(content, found)
        searched = list(self._without_long_spans(windows, merge_spans(spans)))
        for start, end in searched:
            for length, group in values_by_length.items():
                spans.extend(
                    self._echo_spans(
                        content,
                        length,
                        group,
                        max(0, start - length + 1),
                        min(len(content), end + length - 1),
                    )
                )
        for ending, lead in endings.items():
            spans.extend(self._ending_spans(content, ending, lead, searched))
        redacted_content = redact_spans(content, spans + private_key_spans(content))

        for pattern_def, start, end, entropy in found:
            # Get line and column
            line_num = content.count("\n", 0, start) + 1
            col_num = start - content.rfind("\n", 0, start)
            redacted_match = redact_secret(content[start:end])

            results.append(
                SecretScanResult(
                    id=generate_id("scan"),
                    timestamp=int(time.time() * 1000),
                    file=file,
                    line=line_num,
                    column=col_num,
                    pattern=pattern_def.name,
                    match=redacted_match,
                    redactedMatch=redacted_match,
                    severity=pattern_def.severity,
                    entropy=entropy,
                    context=self._extract_context(redacted_content, line_num),
                    resolved=False,
                    falsePositive=False,
                )
            )

        return results

    @staticmethod
    def _find_matches(
        compiled_pattern: "re.Pattern[str]", content: str, spans: List[Span], values: Set[str]
    ) -> List[Span]:
        """Return a pattern's matches, adding what to redact to spans and values."""
        matches: List[Span] = []
        for match in compiled_pattern.finditer(content):
            matches.append(match.span())
            if match.end() > match.start():
                spans.append(match.span())
                values.add(match.group(0))
            # A captured value (such as the key after "api_key=") may
            # also appear elsewhere without the text around it. A group
            # named "secret" (a URL's password) counts at any length.
            values.update(
                group for group in match.groups() if group and len(group) >= MIN_CAPTURED_VALUE
            )
            secret = match.groupdict().get("secret")
            if secret:
                _learn_password(secret, values)
        return matches

    @staticmethod
    def _find_database_urls(
        content: str, spans: List[Span], values: Set[str], endings: Dict[str, int]
    ) -> List[Span]:
        """Return DATABASE_URL_PATTERN's matches, adding what to redact to the other arguments.

        One match runs to the next whitespace or quote, so it can cover a list
        of URLs or a nested one. The password of every URL in it is learned,
        and a URL that starts inside a match but ends after it extends the
        redacted span. Passwords too many to learn whole are added to endings:
        the ending they share, with the most characters any has before it.
        """
        matches: List[Span] = []
        shared: Deque[DatabaseUrl] = deque(maxlen=MAX_SHARED_PASSWORDS)
        covered: Optional[Span] = None
        match_end = plain_end = longest_start = 0

        def learn(url: DatabaseUrl) -> None:
            _learn_password(content[url.password_start : url.password_end], values)

        def learn_shared() -> None:
            for candidate in shared:
                learn(candidate)
            if shared and longest_start < shared[0].password_start:
                longest = content[longest_start : shared[0].password_end]
                ending = content[shared[0].password_start : shared[0].password_end]
                for whole, part in ((longest, ending), (unquote(longest), unquote(ending))):
                    endings[part] = max(endings.get(part, 0), len(whole) - len(part))

        for url in iter_database_urls(content):
            if not shared or shared[-1].password_end != url.password_end:
                learn_shared()
                shared.clear()
                longest_start = url.password_start
            shared.append(url)

            if covered and url.start < covered[1]:
                covered = (covered[0], url.end)
            else:
                if covered:
                    spans.append(covered)
                covered = (url.start, url.end)

            # Matches do not overlap. Those of the URLs without a driver are
            # followed separately: a driver URL in front must not hide the
            # text and password that would be learned without it.
            if url.start >= match_end:
                match_end = url.end
                matches.append((url.start, url.end))
                values.add(content[url.start : url.end])
                learn(url)
            if not url.has_driver and url.start >= plain_end:
                plain_end = url.end
                values.add(content[url.start : url.end])
                learn(url)

        learn_shared()
        if covered:
            spans.append(covered)
        return matches

    async def scan_directory(
        self, directory: str, recursive: bool = True
    ) -> List[SecretScanResult]:
        """Scan a directory for secrets.

        Args:
            directory: Directory path to scan
            recursive: Whether to scan recursively

        Returns:
            List of all scan results

        Raises:
            ValueError: If the scan root uses a symlink other than a standard
                macOS system ancestor
        """
        results: List[SecretScanResult] = []
        dir_path = Path(directory)

        absolute_root = dir_path.absolute()
        if sys.platform == "darwin" and len(absolute_root.parts) > 2:
            anchor, first, *remaining = absolute_root.parts
            if first in ("etc", "tmp", "var"):
                # Expand only the standard root aliases with their system targets.
                alias = Path(anchor, first)
                target = Path("private", first)
                system_path = Path("/") / target
                if alias.is_symlink() and alias.readlink() in (target, system_path):
                    absolute_root = system_path.joinpath(*remaining)
        for component in (*reversed(absolute_root.parents), absolute_root):
            if component.is_symlink():
                raise ValueError(f"Refusing to scan {directory}: {component} is a symlink")
        if not dir_path.is_dir():
            return results

        for file_path in self._walk_files(dir_path, recursive):
            # Check if excluded
            if self._is_excluded(str(file_path)):
                continue

            # Scan file
            file_results = await self.scan_file(str(file_path))
            results.extend(file_results)

        return results

    @staticmethod
    def _walk_files(root: Path, recursive: bool) -> Iterator[Path]:
        """List regular files under root without following any symlink.

        A symlinked file or directory can point outside the scanned tree, so
        neither is scanned or entered.
        """
        for current, dirs, files in os.walk(root, followlinks=False):
            base = Path(current)
            for name in sorted(files):
                path = base / name
                if not path.is_symlink() and path.is_file():
                    yield path
            if not recursive:
                return
            dirs[:] = sorted(d for d in dirs if not (base / d).is_symlink())

    @staticmethod
    def _context_windows(
        content: str, found: List[Tuple[SecretPattern, int, int, float]], context_lines: int = 2
    ) -> List[Span]:
        """Return merged character ranges of the lines around each finding."""
        line_starts = [0] + [i + 1 for i, ch in enumerate(content) if ch == "\n"]
        windows = []
        for _, match_start, _, _ in found:
            line = content.count("\n", 0, match_start)
            first = max(0, line - context_lines)
            last = min(len(line_starts) - 1, line + context_lines)
            end = line_starts[last + 1] if last + 1 < len(line_starts) else len(content)
            windows.append((line_starts[first], end))
        return merge_spans(windows)

    @staticmethod
    def _echo_spans(
        content: str, length: int, group: Set[str], start: int, end: int
    ) -> Iterator[Span]:
        """Yield every occurrence in content[start:end] of a group of equally long values.

        A large group is looked up in one pass, so a long list of different
        passwords does not cost one search of the window each.
        """
        # One pass costs a few hundred searches, and more for longer values.
        if len(group) > MIN_GROUP_LOOKUP + length:
            for index in range(start, end - length + 1):
                if content[index : index + length] in group:
                    yield index, index + length
        else:
            for value in group:
                yield from occurrence_spans(content, value, start, end)

    @staticmethod
    def _ending_spans(
        content: str, ending: str, lead: int, searched: List[Span]
    ) -> Iterator[Span]:
        """Yield every occurrence of ending with the lead characters before it.

        The lead is that of the longest password, so text before a shorter one
        can be redacted with it. The ending can lie past a searched range that
        its lead reaches into.
        """
        length = len(ending)
        for start, end in merge_spans(
            (max(0, start - length + 1), min(len(content), end + lead + length - 1))
            for start, end in searched
        ):
            for found_start, found_end in occurrence_spans(content, ending, start, end):
                yield max(0, found_start - lead), found_end

    @staticmethod
    def _without_long_spans(windows: List[Span], covered: List[Span]) -> Iterator[Span]:
        """Yield the parts of sorted windows outside long, already redacted spans."""
        long_spans = [span for span in covered if span[1] - span[0] >= MIN_SKIPPED_SPAN]
        index = 0
        for start, end in windows:
            while index < len(long_spans) and long_spans[index][1] <= start:
                index += 1
            cursor = start
            for span_start, span_end in long_spans[index:]:
                if span_start >= end:
                    break
                if span_start > cursor:
                    yield cursor, span_start
                cursor = max(cursor, span_end)
            if cursor < end:
                yield cursor, end

    def _extract_context(self, content: str, line_num: int, context_lines: int = 2) -> str:
        """Extract context around a line.

        Args:
            content: File content
            line_num: Line number (1-indexed)
            context_lines: Number of lines before/after to include

        Returns:
            Context string
        """
        lines = content.split("\n")
        start = max(0, line_num - context_lines - 1)
        end = min(len(lines), line_num + context_lines)

        context_lines_list = lines[start:end]
        return "\n".join(context_lines_list)

    def _is_excluded(self, path: str) -> bool:
        """Check if path should be excluded.

        Args:
            path: File path

        Returns:
            True if excluded
        """
        for exclude_pattern in self.exclude_paths:
            if exclude_pattern in path:
                return True

            # Simple glob-like matching
            if "*" in exclude_pattern:
                pattern = exclude_pattern.replace("*", ".*")
                if re.match(pattern, path):
                    return True

        return False
