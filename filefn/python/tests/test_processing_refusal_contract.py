"""FILE-105: a processing-limit refusal is recorded only once its text is final.

A job learns of a refusal the moment it is recorded, possibly from another
thread (a processor's asyncio.to_thread work), and lists its text then. This
check needs only the standard library: it loads filefn/processing/limits.py on
its own, without the filefn package or its dependencies.

    python3 -B -m unittest discover -s filefn/python/tests -p test_processing_refusal_contract.py
"""

import contextvars
import importlib.util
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


class RenderingInterrupted(BaseException):
    pass


class InterruptingCount(int):
    def __format__(self, spec: str) -> str:
        raise RenderingInterrupted()


class RefusalRecordedFromAWorkerThread(unittest.TestCase):
    def test_another_thread_reads_the_final_text_as_soon_as_it_is_recorded(self) -> None:
        recorded = threading.Event()
        read = threading.Event()
        seen: List[str] = []

        def on_record() -> None:
            # Called in the worker thread; it stops there until the job's
            # thread has read the refusal, as a job woken by it may.
            recorded.set()
            read.wait(5)

        def refuse() -> None:
            limits.ensure_pixels_within((20_000, 20_000))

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
            self.assertTrue(recorded.wait(5))
            seen.append(str(recorder.refusal))
        finally:
            read.set()
            thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(seen, [f"{PIXELS_TEXT} (400000000 > 100000000)"])
        self.assertEqual(recorder.refusal.args, (seen[0],))

    def test_a_count_too_long_to_render_is_recorded_with_the_code_in_its_text(self) -> None:
        seen: List[Any] = []
        with limits.recording_refusals(lambda: seen.append(str(recorder.refusal))) as recorder:
            refusal = limits.ProcessingLimitError("pixels", 100, 10**5000)
        self.assertIs(recorder.refusal, refusal)
        self.assertEqual(seen, [f"{PIXELS_TEXT} (over the limit)"])

    def test_a_refusal_whose_rendering_is_interrupted_is_still_recorded(self) -> None:
        with limits.recording_refusals() as recorder:
            with self.assertRaises(RenderingInterrupted):
                limits.ProcessingLimitError("pixels", 100, InterruptingCount(101))
        self.assertIsNotNone(recorder.refusal)
        self.assertEqual(str(recorder.refusal), f"{PIXELS_TEXT} (over the limit)")


if __name__ == "__main__":
    unittest.main()
