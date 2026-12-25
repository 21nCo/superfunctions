"""Secret scanner for detecting hardcoded secrets in code."""

import os
import re
import sys
import time
from bisect import bisect_right
from pathlib import Path
from typing import Dict, Iterable, Iterator, List, Optional, Set, Tuple
from urllib.parse import unquote

from ..storage.file_storage import FileStorage
from ..types import SecretPattern, SecretScanResult
from ..utils.helpers import calculate_entropy, generate_id, redact_secret
from .patterns import DATABASE_URL_PATTERN, DEFAULT_PATTERNS, iter_database_urls
from .redaction import Span, merge_spans, occurrence_spans, private_key_spans, redact_spans

# Captured groups shorter than this are too generic to redact everywhere,
# unless the pattern names the group "secret".
MIN_CAPTURED_VALUE = 8


def _learn_passwords(
    content: str, starts: List[int], end: int, values: Set[str], endings: Dict[str, Set[int]]
) -> None:
    """Learn the URL passwords from each of the ascending starts to end.

    Each is learned raw and percent-decoded, a form that can appear elsewhere
    too. All are endings of the longest, so they are stored as lengths of it:
    whole copies would add up to the square of the input.
    """
    raw = content[starts[0] : end]
    if len(starts) == 1:
        values.update((raw, unquote(raw)))
        return
    endings.setdefault(raw, set()).update(end - start for start in starts)
    if "%" not in raw:
        return
    # The text between two starts ends with ":", which no percent-encoded
    # character spans, so each part decodes by itself.
    stops = [*starts[1:], end]
    parts = [unquote(content[start:stop]) for start, stop in zip(starts, stops, strict=True)]
    lengths = endings.setdefault("".join(parts), set())
    length = 0
    for part in reversed(parts):
        length += len(part)
        lengths.add(length)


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
        endings: Dict[str, Set[int]] = {}

        for pattern_def, compiled_pattern in self.compiled_patterns:
            # The definition can be changed after it was compiled, so it does not decide.
            matches: Iterable[Span]
            if compiled_pattern.pattern == DATABASE_URL_PATTERN:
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

        # Found once and shared by all results: one long line can hold many findings.
        line_starts = [0] + [i + 1 for i, ch in enumerate(content) if ch == "\n"]
        lines = [bisect_right(line_starts, start) for _, start, _, _ in found]

        # Other occurrences only need redacting where they reach a returned
        # context window, including ones (from a multi-line custom pattern)
        # that cross a window's edge.
        margin = max(map(len, (*values, *endings)), default=1) - 1
        reach = merge_spans(
            (max(0, start - margin), min(len(content), end + margin))
            for start, end in self._context_windows(content, line_starts, lines)
        )
        spans.extend(occurrence_spans(content, values, reach, endings))
        redacted_content = redact_spans(content, spans + private_key_spans(content))
        redacted_lines = redacted_content.split("\n")
        contexts = {line: self._extract_context(redacted_lines, line) for line in set(lines)}

        for (pattern_def, start, end, entropy), line_num in zip(found, lines, strict=True):
            col_num = start - line_starts[line_num - 1] + 1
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
                    context=contexts[line_num],
                    resolved=False,
                    falsePositive=False,
                )
            )

        return results

    @staticmethod
    def _find_matches(
        compiled_pattern: "re.Pattern[str]", content: str, spans: List[Span], values: Set[str]
    ) -> Iterator[Span]:
        """Yield a pattern's matches, adding what to redact to spans and values.

        They are not collected first: a pattern that matches the empty string
        does so at every offset.
        """
        for match in compiled_pattern.finditer(content):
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
                values.update((secret, unquote(secret)))
            yield match.span()

    @staticmethod
    def _find_database_urls(
        content: str, spans: List[Span], values: Set[str], endings: Dict[str, Set[int]]
    ) -> List[Span]:
        """Return DATABASE_URL_PATTERN's matches, adding what to redact to the other arguments.

        One match runs to the next whitespace or quote, so it can cover a list
        of URLs or a nested one. The password of every URL in it is learned,
        and a URL that starts inside a match but ends after it extends the
        redacted span.
        """
        matches: List[Span] = []
        password_starts: List[int] = []
        covered: Optional[Span] = None
        match_end = plain_end = password_end = 0

        for url in iter_database_urls(content):
            if password_starts and url.password_end != password_end:
                _learn_passwords(content, password_starts, password_end, values, endings)
                password_starts = []
            password_starts.append(url.password_start)
            password_end = url.password_end

            if covered and url.start < covered[1]:
                covered = (covered[0], url.end)
            else:
                if covered:
                    spans.append(covered)
                covered = (url.start, url.end)

            # Matches do not overlap. Those of the URLs without a driver are
            # followed separately: a driver URL in front must not hide the
            # text that would be learned without it.
            if url.start >= match_end:
                match_end = url.end
                matches.append((url.start, url.end))
                values.add(content[url.start : url.end])
            if not url.has_driver and url.start >= plain_end:
                plain_end = url.end
                values.add(content[url.start : url.end])

        if password_starts:
            _learn_passwords(content, password_starts, password_end, values, endings)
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
        content: str, line_starts: List[int], lines: List[int], context_lines: int = 2
    ) -> List[Span]:
        """Return merged character ranges of the lines around each 1-indexed line."""
        windows = []
        for line in set(lines):
            first = max(0, line - context_lines - 1)
            last = line + context_lines
            end = line_starts[last] if last < len(line_starts) else len(content)
            windows.append((line_starts[first], end))
        return merge_spans(windows)

    @staticmethod
    def _extract_context(lines: List[str], line_num: int, context_lines: int = 2) -> str:
        """Extract context around a line.

        Args:
            lines: Lines of the file
            line_num: Line number (1-indexed)
            context_lines: Number of lines before/after to include

        Returns:
            Context string
        """
        return "\n".join(lines[max(0, line_num - context_lines - 1) : line_num + context_lines])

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
