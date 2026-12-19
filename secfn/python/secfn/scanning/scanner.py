"""Secret scanner for detecting hardcoded secrets in code."""

import os
import re
import time
from pathlib import Path
from typing import Iterator, List, Optional, Set, Tuple
from urllib.parse import unquote

from ..storage.file_storage import FileStorage
from ..types import SecretPattern, SecretScanResult
from ..utils.helpers import calculate_entropy, generate_id, redact_secret
from .patterns import DEFAULT_PATTERNS
from .redaction import merge_spans, occurrence_spans, private_key_spans, redact_spans

# Captured groups shorter than this are too generic to redact everywhere,
# unless the pattern names the group "secret".
MIN_CAPTURED_VALUE = 8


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
        spans: List[Tuple[int, int]] = []
        found: List[Tuple[SecretPattern, "re.Match[str]", float]] = []

        values: Set[str] = set()

        for pattern_def, compiled_pattern in self.compiled_patterns:
            for match in compiled_pattern.finditer(content):
                self._learn(match, spans, values)
                if "secret" in compiled_pattern.groupindex:
                    # A match can swallow another one inside its span (one
                    # URL running into the next in a comma-separated list).
                    # Find those too, so their passwords are learned.
                    for inner in self._overlapping(compiled_pattern, content, match):
                        self._learn(inner, spans, values)

                match_text = match.group(0)
                entropy = calculate_entropy(match_text)

                # Check minimum entropy if specified
                if pattern_def.entropy and entropy < self.min_entropy:
                    continue

                found.append((pattern_def, match, entropy))

        if not found:
            return results

        # Other occurrences only need redacting where they reach a returned
        # context window, including ones (from a multi-line custom pattern)
        # that cross a window's edge.
        for start, end in self._context_windows(content, found):
            for value in values:
                spans.extend(
                    occurrence_spans(
                        content,
                        value,
                        max(0, start - len(value) + 1),
                        min(len(content), end + len(value) - 1),
                    )
                )
        redacted_content = redact_spans(content, spans + private_key_spans(content))

        for pattern_def, match, entropy in found:
            # Get line and column
            line_num = content[: match.start()].count("\n") + 1
            col_num = match.start() - content[: match.start()].rfind("\n")
            redacted_match = redact_secret(match.group(0))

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
    def _learn(match: "re.Match[str]", spans: List[Tuple[int, int]], values: Set[str]) -> None:
        """Record a match's span and the values it shows, for redaction."""
        if match.end() > match.start():
            spans.append((match.start(), match.end()))
            values.add(match.group(0))
        # A captured value (such as the key after "api_key=") may also appear
        # elsewhere without the text around it. A group named "secret" (a
        # URL's password) counts at any length.
        values.update(
            group for group in match.groups() if group and len(group) >= MIN_CAPTURED_VALUE
        )
        secret = match.groupdict().get("secret")
        if secret:
            # A URL password may be percent-encoded; its decoded form can
            # appear elsewhere too.
            values.update(value for value in (secret, unquote(secret)) if value)

    @staticmethod
    def _overlapping(
        compiled_pattern: "re.Pattern[str]", content: str, outer: "re.Match[str]"
    ) -> Iterator["re.Match[str]"]:
        """Yield every match that starts inside outer's span.

        Such a match may end past outer (a quote can end outer first); its
        whole span is redacted too.
        """
        position = outer.start() + 1
        while position < outer.end():
            inner = compiled_pattern.search(content, position)
            if inner is None or inner.start() >= outer.end():
                return
            yield inner
            position = inner.start() + 1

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
            ValueError: If the directory itself is a symlink, which would be
                walked at its target, outside the requested tree
        """
        results: List[SecretScanResult] = []
        dir_path = Path(directory)

        if dir_path.is_symlink():
            raise ValueError(f"Refusing to scan {directory}: the directory is a symlink")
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
        content: str, found: List[Tuple[SecretPattern, "re.Match[str]", float]], context_lines: int = 2
    ) -> List[Tuple[int, int]]:
        """Return merged character ranges of the lines around each finding."""
        line_starts = [0] + [i + 1 for i, ch in enumerate(content) if ch == "\n"]
        windows = []
        for _, match, _ in found:
            line = content.count("\n", 0, match.start())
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
