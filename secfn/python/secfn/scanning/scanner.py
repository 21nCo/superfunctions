"""Secret scanner for detecting hardcoded secrets in code."""

import os
import re
import sys
import time
from array import array
from pathlib import Path
from typing import Dict, Iterator, List, Optional, Set, Tuple
from urllib.parse import unquote

from ..storage.file_storage import FileStorage
from ..types import SecretPattern, SecretScanResult
from ..utils.helpers import calculate_entropy, generate_id, redact_secret
from .patterns import DATABASE_URL_PATTERN, DEFAULT_PATTERNS, iter_database_urls
from .redaction import Span, merge_spans, private_key_spans, redact_spans

# Captured groups shorter than this are too generic to redact everywhere,
# unless the pattern names the group "secret".
MIN_CAPTURED_VALUE = 8

# Texts to redact wherever they appear, each with the lengths of its endings that
# are to be redacted too. Passwords that share one "@" are all endings of the
# longest, so one text holds them however many there are.
LearnedValues = Dict[str, Set[int]]


def _learn(value: str, values: LearnedValues) -> None:
    if value:
        values.setdefault(value, set()).add(len(value))


def _learn_passwords(content: str, starts: List[int], end: int, values: LearnedValues) -> None:
    """Learn the passwords from each of the ascending starts to end, raw and percent-decoded.

    A decoded form can appear elsewhere too. The text between two starts ends
    with ":", which no percent-encoded character spans, so it decodes by itself.
    """
    raw = content[starts[0] : end]
    values.setdefault(raw, set()).update(end - start for start in starts)
    if "%" not in raw:
        return
    stops = [*starts[1:], end]
    parts = [unquote(content[start:stop]) for start, stop in zip(starts, stops, strict=True)]
    lengths = values.setdefault("".join(parts), set())
    length = 0
    for part in reversed(parts):
        length += len(part)
        lengths.add(length)


class _EchoFinder:
    """Finds every occurrence of the learned values in one pass (Aho-Corasick).

    The values are stored and the text is read from right to left, so a value
    and its endings share one path. Time and memory are linear in the learned
    text plus the searched text, however many values there are or overlap.

    A node is one character of a value. Its usual child is the next node, so a
    long value costs three integers per character, and only further children
    are in a dict.
    """

    def __init__(self, values: LearnedValues) -> None:
        self.max_length = max(map(len, values), default=0)
        # Per node: its character, the node to continue from when no child
        # fits, and the length of the longest value that ends its path. A
        # node after a value's last one has no character. Node 0 is the root.
        self.codes = array("i", [-1, -1])
        self.longest = array("i", [0, 0])
        self.branches: Dict[int, Dict[int, int]] = {}
        for value, lengths in values.items():
            self._add(value, lengths)
        self.fallbacks = array("i", [0]) * len(self.codes)
        self._link()

    def _child(self, node: int, code: int) -> int:
        """Return the child of node for a character, or 0."""
        if self.codes[node + 1] == code:
            return node + 1
        branches = self.branches.get(node)
        return branches.get(code, 0) if branches else 0

    def _add(self, value: str, lengths: Set[int]) -> None:
        codes = array("i", map(ord, reversed(value)))
        node = depth = 0
        for code in codes:
            child = self._child(node, code)
            if not child:
                break
            node = child
            depth += 1
            if depth in lengths:
                self.longest[node] = depth
        if depth == len(codes):
            return
        first = len(self.codes)
        self.branches.setdefault(node, {})[codes[depth]] = first
        self.codes.extend(codes[depth:])
        self.codes.append(-1)
        self.longest.extend(array("i", [0]) * (len(codes) - depth + 1))
        for length in lengths:
            if length > depth:
                self.longest[first + length - depth - 1] = length

    def _link(self) -> None:
        """Set fallbacks, and give each node the longest value its fallback ends."""
        codes, longest, fallbacks = self.codes, self.longest, self.fallbacks
        level = list(self.branches.get(0, {}).values())
        while level:
            children: List[int] = []
            for node in level:
                if not longest[node]:
                    longest[node] = longest[fallbacks[node]]
                following = list(self.branches[node].values()) if node in self.branches else []
                if codes[node + 1] != -1:
                    following.append(node + 1)
                for child in following:
                    fallbacks[child] = self._next(fallbacks[node], codes[child])
                children += following
            level = children

    def _next(self, node: int, code: int) -> int:
        """Return the node for the longest path that ends with node's path and a character."""
        codes, branches, fallbacks = self.codes, self.branches, self.fallbacks
        while True:
            if codes[node + 1] == code:
                return node + 1
            if node in branches and code in branches[node]:
                return branches[node][code]
            if not node:
                return 0
            node = fallbacks[node]

    def spans(self, content: str, windows: List[Span]) -> Iterator[Span]:
        """Yield spans that cover exactly the occurrences that reach into the windows."""
        margin = self.max_length - 1
        if margin < 0:
            return
        for start, end in merge_spans(
            (max(0, start - margin), min(len(content), end + margin)) for start, end in windows
        ):
            node = 0
            covered: Optional[Span] = None
            for index in range(end - 1, start - 1, -1):
                node = self._next(node, ord(content[index]))
                length = self.longest[node]
                if not length:
                    continue
                if covered and index + length >= covered[0]:
                    covered = (index, max(covered[1], index + length))
                else:
                    if covered:
                        yield covered
                    covered = (index, index + length)
            if covered:
                yield covered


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

        values: LearnedValues = {}

        for pattern_def, compiled_pattern in self.compiled_patterns:
            if pattern_def.pattern == DATABASE_URL_PATTERN:
                matches = self._find_database_urls(content, spans, values)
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
        windows = self._context_windows(content, found)
        spans.extend(_EchoFinder(values).spans(content, windows))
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
        compiled_pattern: "re.Pattern[str]", content: str, spans: List[Span], values: LearnedValues
    ) -> List[Span]:
        """Return a pattern's matches, adding what to redact to spans and values."""
        matches: List[Span] = []
        for match in compiled_pattern.finditer(content):
            matches.append(match.span())
            if match.end() > match.start():
                spans.append(match.span())
                _learn(match.group(0), values)
            # A captured value (such as the key after "api_key=") may
            # also appear elsewhere without the text around it. A group
            # named "secret" (a URL's password) counts at any length.
            for group in match.groups():
                if group and len(group) >= MIN_CAPTURED_VALUE:
                    _learn(group, values)
            secret = match.groupdict().get("secret")
            if secret:
                _learn_passwords(secret, [0], len(secret), values)
        return matches

    @staticmethod
    def _find_database_urls(content: str, spans: List[Span], values: LearnedValues) -> List[Span]:
        """Return DATABASE_URL_PATTERN's matches, adding what to redact to spans and values.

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
                _learn_passwords(content, password_starts, password_end, values)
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
                _learn(content[url.start : url.end], values)
            if not url.has_driver and url.start >= plain_end:
                plain_end = url.end
                _learn(content[url.start : url.end], values)

        if password_starts:
            _learn_passwords(content, password_starts, password_end, values)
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
