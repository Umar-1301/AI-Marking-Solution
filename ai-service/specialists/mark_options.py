"""The marks a teacher can pick from in the Luna range.

Each mark comes with the level of the band it is in, so the Feedback page's
mark picker can show the improvements (specialists/feedback_examples.py) for
that band.
"""

from validation.band_levels import level_numbers, mark_range


def mark_options(luna_range: dict, band_marks: list[dict]) -> list[dict]:
    """Each mark from the range's low to high, with the level of the band it
    is in, or None when no band covers it."""
    bands = [(marks, number) for band, number in zip(band_marks, level_numbers(band_marks) or [])
             if (marks := mark_range(band.get("marks")))]
    return [
        {"mark": mark, "level": next((number for (low, high), number in bands if low <= mark <= high), None)}
        for mark in range(luna_range["low_mark"], luna_range["high_mark"] + 1)
    ]
