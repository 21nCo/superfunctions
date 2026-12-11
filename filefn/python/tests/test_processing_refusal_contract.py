"""FILE-105: a processing-limit refusal is recorded only once its text is final.

A job learns of a refusal the moment it is recorded, possibly from another
thread (a processor's asyncio.to_thread work), and lists its text then. Making
that text runs no code a count's type overrides and takes no time whatever the
count, so nothing a processor passes in can hold the refusal unrecorded. This
check needs only the standard library: it loads filefn/processing/limits.py on
its own, without the filefn package or its dependencies.

    python3 -B -m unittest discover -s filefn/python/tests -p test_processing_refusal_contract.py
"""

import contextvars
import importlib.util
import sys
import threading
import unittest
from pathlib import Path
from types import ModuleType
from typing import Any, List

_LIMITS_PATH = Path(__file__).resolve().parents[1] / "filefn" / "processing" / "limits.py"


def _load_limits() -> ModuleType:
    spec = importlib.util.spec_from_file_location("filefn_refusal_contract_limits", _LIMITS_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


limits = _load_limits()
PIXELS_TEXT = "FILEFN_PROCESSING_INPUT_TOO_LARGE: processing input exceeds the pixels limit"


class BlockingCount(int):
    """A count whose own rendering never returns until it is released."""

    released = threading.Event()
    rendered: List[str] = []

    def _block(self, how: str) -> str:
        self.rendered.append(how)
        self.released.wait(5)
        return "rendered by its type"

    def __format__(self, spec: str) -> str:
        return self._block("format")

    def __str__(self) -> str:
        return self._block("str")

    def __repr__(self) -> str:
        return self._block("repr")

    def __index__(self) -> int:
        self._block("index")
        return 0


class RefusalRecordedFromAWorkerThread(unittest.TestCase):
    def _read_as_recorded(self, refuse: Any) -> List[str]:
        """Runs `refuse` in a worker thread and returns the refusal text read
        from this thread as soon as it was recorded there."""
        recorded = threading.Event()
        read = threading.Event()
        seen: List[str] = []

        def on_record() -> None:
            # Called in the worker thread; it stops there until the job's
            # thread has read the refusal, as a job woken by it may.
            recorded.set()
            read.wait(5)

        def worker() -> None:
            try:
                context.run(refuse)
            except limits.ProcessingLimitError:
                pass

        with limits.recording_refusals(on_record) as recorder:
            context = contextvars.copy_context()
        thread = threading.Thread(target=worker)
        thread.start()
        try:
            self.assertTrue(recorded.wait(5), "the refusal was not recorded")
            seen.append(str(recorder.refusal))
        finally:
            read.set()
            BlockingCount.released.set()
            thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(recorder.refusal.args, (seen[0],))
        return seen

    def test_another_thread_reads_the_final_text_as_soon_as_it_is_recorded(self) -> None:
        seen = self._read_as_recorded(lambda: limits.ensure_pixels_within((20_000, 20_000)))
        self.assertEqual(seen, [f"{PIXELS_TEXT} (400000000 > 100000000)"])

    def test_a_count_whose_type_renders_it_is_recorded_without_running_that_code(self) -> None:
        BlockingCount.released.clear()
        BlockingCount.rendered.clear()

        def refuse() -> None:
            raise limits.ProcessingLimitError("pixels", BlockingCount(100), BlockingCount(101))

        seen = self._read_as_recorded(refuse)
        self.assertEqual(seen, [f"{PIXELS_TEXT} (101 > 100)"])
        self.assertEqual(BlockingCount.rendered, [])

    def test_a_count_too_long_to_render_is_recorded_with_the_code_in_its_text(self) -> None:
        seen: List[Any] = []
        with limits.recording_refusals(lambda: seen.append(str(recorder.refusal))) as recorder:
            refusal = limits.ProcessingLimitError("pixels", 100, 10**5000)
        self.assertIs(recorder.refusal, refusal)
        self.assertEqual(seen, [f"{PIXELS_TEXT} (over the limit)"])

    @unittest.skipUnless(hasattr(sys, "set_int_max_str_digits"), "no int-to-str digit limit")
    def test_a_huge_count_is_recorded_with_the_code_in_its_text_without_rendering_it(self) -> None:
        # With no digit limit, rendering these counts would take seconds.
        previous = sys.get_int_max_str_digits()
        sys.set_int_max_str_digits(0)
        try:
            seen: List[Any] = []
            with limits.recording_refusals(lambda: seen.append(str(recorder.refusal))) as recorder:
                refusal = limits.ProcessingLimitError("pixels", 1 << 2_000_000, 1 << 2_000_001)
                over = limits.ProcessingLimitError("pixels", 1 << 2_000_000)
        finally:
            sys.set_int_max_str_digits(previous)
        self.assertIs(recorder.refusal, refusal)
        self.assertEqual(seen, [f"{PIXELS_TEXT} (over the limit)"])
        self.assertEqual(str(over), f"{PIXELS_TEXT} (over the limit)")
        largest = (1 << 128) - 1
        self.assertEqual(str(limits.ProcessingLimitError("pixels", largest)), f"{PIXELS_TEXT} (over {largest})")
        self.assertEqual(str(limits.ProcessingLimitError("pixels", 1, largest + 1)), f"{PIXELS_TEXT} (over the limit)")


if __name__ == "__main__":
    unittest.main()
