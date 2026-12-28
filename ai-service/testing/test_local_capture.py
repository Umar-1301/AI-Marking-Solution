"""Local data collection is off unless LOCAL_CAPTURE_ENABLED=true.

The raw OCR and final-marker captures (pupils' work), the OCR run monitor
and the descriptor debug file are for diagnosis on a developer's machine.
Unless the local .env switches them on, nothing is written, so the service
running in Azure collects nothing (observability/local_capture.py).
"""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from observability import event_log
from observability.local_capture import local_capture_enabled
from observability.ocr_request_capture import record_batch_ocr_request
from observability.raw_response_capture import (
    save_raw_final_marking_response,
    save_raw_student_ocr_response,
)


def switch(value):
    """The environment with LOCAL_CAPTURE_ENABLED set to value, or removed."""
    patcher = patch.dict(os.environ)
    patcher.start()
    os.environ.pop("LOCAL_CAPTURE_ENABLED", None)
    if value is not None:
        os.environ["LOCAL_CAPTURE_ENABLED"] = value
    return patcher


class SwitchTests(unittest.TestCase):
    def test_only_true_turns_it_on(self):
        for value, expected in [(None, False), ("", False), ("1", False), ("yes", False),
                                ("false", False), ("true", True), ("TRUE", True), (" true ", True)]:
            patcher = switch(value)
            try:
                self.assertEqual(local_capture_enabled(), expected, value)
            finally:
                patcher.stop()


class OffByDefaultTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(switch(None).stop)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name) / "raw data"
        for target in ("observability.raw_response_capture.RAW_DATA_DIR",
                       "observability.ocr_request_capture.RAW_DATA_DIR"):
            patcher = patch(target, self.directory)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_no_student_ocr_capture(self):
        self.assertIsNone(save_raw_student_ocr_response({"handwritten_work": "essay"}, {"pages": []}))
        self.assertFalse(self.directory.exists())

    def test_no_final_marker_capture(self):
        self.assertIsNone(save_raw_final_marking_response('{"a": 1}', response_id="r"))
        self.assertFalse(self.directory.exists())

    def test_no_ocr_run_monitor(self):
        record_batch_ocr_request("run-1", {"phase": "start"})
        self.assertFalse(self.directory.exists())

    def test_no_descriptor_debug_file(self):
        debug_path = self.directory.parent / "descriptors.txt"
        with patch.object(event_log, "_DESCRIPTOR_DEBUG_LOG_PATH", debug_path):
            event_log.log_descriptor_integrity_comparison(
                question_number="1", ao="AO1", band="Level 1", descriptor="text",
                model_descriptors=["text"], flattened_model_descriptors="text",
                normalised_descriptor="text", normalised_flattened_model_descriptors="text",
                content_matches=True,
            )
        self.assertFalse(debug_path.exists())


class SwitchedOnTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(switch("true").stop)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name) / "raw data"

    def test_ocr_run_monitor_writes_when_on(self):
        with patch("observability.ocr_request_capture.RAW_DATA_DIR", self.directory):
            record_batch_ocr_request("run-1", {"phase": "start"})
        self.assertTrue((self.directory / "ocr-provider-run-1.ndjson").exists())

    def test_descriptor_debug_file_writes_when_on(self):
        debug_path = Path(self.directory.parent) / "descriptors.txt"
        with patch.object(event_log, "_DESCRIPTOR_DEBUG_LOG_PATH", debug_path):
            event_log.log_descriptor_integrity_comparison(
                question_number="1", ao="AO1", band="Level 1", descriptor="text",
                model_descriptors=["text"], flattened_model_descriptors="text",
                normalised_descriptor="text", normalised_flattened_model_descriptors="text",
                content_matches=True,
            )
        self.assertIn("[DESCRIPTOR DEBUG]", debug_path.read_text())


if __name__ == "__main__":
    unittest.main()
