"""A delimiter token mismatch is logged by its shape -- empty, a copy with
characters dropped, the right token in the wrong case -- never by its value,
so a log can tell a copying slip from a different token."""

import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("OPENAI_API_KEY", "test-key")

from security import ms_ocr_sanitisation
from security.ms_ocr_sanitisation import TokenMismatchError, token_shape, verify_token


TOKEN = "0123456789abcdef0123456789abcdef"


class TokenShapeTests(unittest.TestCase):
    def test_missing_or_empty(self):
        self.assertEqual(token_shape(TOKEN, None), "no token returned")
        self.assertEqual(token_shape(TOKEN, "  "), "an empty token")

    def test_the_issued_token_with_something_around_it_or_in_another_case(self):
        self.assertEqual(token_shape(TOKEN, f" {TOKEN}\n"), "the issued token with whitespace around it")
        self.assertEqual(token_shape(TOKEN, TOKEN.upper()), "the issued token in a different case")
        self.assertEqual(token_shape(TOKEN, f"MARK_SCHEME_OCR_{TOKEN}"),
                         "the issued token inside 16 extra characters")

    def test_a_miscopy_says_how_far_it_is_from_the_issued_token(self):
        self.assertEqual(token_shape(TOKEN, TOKEN[:-4]), "28 characters (hex), 4 edits from the issued token")
        self.assertEqual(token_shape(TOKEN, TOKEN[:10] + "x" + TOKEN[11:]),
                         "32 characters (not all hex), 1 edit from the issued token")
        self.assertEqual(token_shape("a" * 32, "b" * 32), "32 characters (hex), 32 edits from the issued token")

    def test_a_very_long_value_is_not_compared(self):
        self.assertEqual(token_shape(TOKEN, "x" * 500), "500 characters, not compared")


class VerifyTokenLoggingTests(unittest.TestCase):
    def test_a_mismatch_logs_its_shape_and_source_but_never_a_token(self):
        reported = TOKEN[:-4]
        with self.assertLogs("ai-service", level="WARNING") as logs, self.assertRaises(TokenMismatchError):
            verify_token(TOKEN, reported, source="Luna range run")
        line = "\n".join(logs.output)
        self.assertIn("[SECURITY] Delimiter token mismatch (Luna range run): "
                      "28 characters (hex), 4 edits from the issued token", line)
        self.assertNotIn(reported, line)
        self.assertNotIn(TOKEN, line)

    def test_without_a_source_the_shape_is_still_logged(self):
        with self.assertLogs("ai-service", level="WARNING") as logs, self.assertRaises(TokenMismatchError):
            verify_token(TOKEN, "")
        self.assertIn("[SECURITY] Delimiter token mismatch: an empty token", "\n".join(logs.output))

    def test_a_matching_token_logs_nothing(self):
        with self.assertNoLogs("ai-service", level="WARNING"):
            verify_token(TOKEN, TOKEN)

    def test_existing_callers_keep_working_with_two_arguments(self):
        with self.assertLogs("ai-service", level="WARNING"), self.assertRaises(TokenMismatchError):
            ms_ocr_sanitisation.verify_token(TOKEN, "wrong")


if __name__ == "__main__":
    unittest.main()
