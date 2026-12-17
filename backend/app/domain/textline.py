"""Text in a book is one line.

Every renderer draws a piece of text as a single line from a single point:
the print interior (`drawString`), the print cover, the preview and the
share view. None of them wraps and none of them knows what a line break is.

The editor did not know that. Pressing Enter in a page text box stored
"Samarqand\\n2024". What each renderer then did with it was different, and
none of it was two lines:

  * the preview raised — Pillow's `textlength` refuses multi-line text — so
    for a centred or right-aligned box (centred is what a new box is) the
    customer got "Preview failed — try again", with nothing saying why, and
    could not order until they found and deleted the right text;
  * the print interior would have drawn one line with the break as a
    missing-glyph box in the middle of it.

So a line break is a space, in one place: here. The schema applies it when a
layout is saved, so a stored document says what will be printed; the
renderers apply it again as they draw, because documents saved before this
existed are still in the database and a renderer must not be something a
stray character can stop.
"""
import re

# What `str.splitlines()` breaks on, and the tab: every character that asks
# for a new line or a jump, none of which a single drawn line can honour.
_BREAKS = re.compile("[\r\n\t\x0b\x0c\x1c-\x1e\x85\u2028\u2029]+")


def one_line(text: str | None) -> str:
    """`text` with every run of line breaks replaced by one space.

    Breaks at either end are dropped rather than turned into spaces: a
    trailing one is usually the browser's bookkeeping, and a space there
    would shift centred text by half its width for no reason anyone typed.
    Nothing else is touched — spaces the customer typed stay as typed.
    """
    return " ".join(part for part in _BREAKS.split(text or "") if part)
