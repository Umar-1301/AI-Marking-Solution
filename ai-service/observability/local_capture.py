"""The switch for local data collection, for diagnosis on a developer's machine.

The raw OCR and final-marker captures (raw_response_capture.py, which hold
pupils' work), the OCR run monitor (ocr_request_capture.py) and the
descriptor debug file (event_log.py) write nothing unless
LOCAL_CAPTURE_ENABLED is "true". Set it only in a local .env: the service
running in Azure never sets it, so it collects nothing there. Read on every
call, so a local run or a test can switch it.
"""

import os


def local_capture_enabled() -> bool:
    return os.getenv("LOCAL_CAPTURE_ENABLED", "").strip().lower() == "true"
