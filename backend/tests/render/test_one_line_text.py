"""Text in a book is one line — everywhere, including what is already saved.

Pressing Enter in a page text box stored a line break. The preview then
failed outright ("can't measure length of multiline text"), which the
customer saw as "Preview failed — try again" and which stopped the order;
the print file would have drawn the break as a missing-glyph box. See
`app.domain.textline`.
"""
import pytest
from PIL import ImageDraw, ImageFont

from app.domain.textline import one_line
from app.render.cover import build_cover_pdf
from app.render.interior import build_pdf, family_ttf
from app.render.preview import render_preview_cover, render_preview_page
from app.schemas.layout import LayoutDoc


@pytest.mark.parametrize(("typed", "printed"), [
    ("Samarqand\n2024", "Samarqand 2024"),
    ("Samarqand\r\n2024", "Samarqand 2024"),
    ("Samarqand\n\n\n2024", "Samarqand 2024"),      # a run is one space
    ("Samarqand\n", "Samarqand"),                    # the browser's trailing break
    ("\nSamarqand", "Samarqand"),
    ("tab\there", "tab here"),
    ("line\u2028separator", "line separator"),
    ("a  b", "a  b"),                                # typed spaces are kept
    ("  padded  ", "  padded  "),
    ("Toshkent — Самарқанд — Nókis", "Toshkent — Самарқанд — Nókis"),
    ("", ""),
    (None, ""),
])
def test_a_line_break_is_a_space(typed, printed):
    assert one_line(typed) == printed


def test_nothing_that_breaks_a_line_survives():
    # Everything str.splitlines() would split on: if one of these got
    # through, a renderer would be handed two lines again.
    every = "".join(chr(c) for c in range(0x3000) if len(f"a{chr(c)}b".splitlines()) > 1)
    assert len(every) >= 10
    assert one_line(f"a{every}b") == "a b"
    assert len(one_line(f"a{every}b").splitlines()) == 1


def text_page(content: str, align: str = "center", rotation: float = 0) -> dict:
    return {"index": 0, "placements": [],
            "texts": [{"id": "t", "x_mm": 39, "y_mm": 170, "w_mm": 70, "h_mm": 14,
                       "content": content, "font": "sans", "size_pt": 14,
                       "align": align, "color": "#1a1a1a", "rotation": rotation}]}


def test_pillow_still_refuses_what_the_preview_used_to_hand_it():
    # The premise. If a Pillow upgrade ever makes this measurable, the fix is
    # still right (print draws one line) but this file's story needs redoing.
    from PIL import Image
    draw = ImageDraw.Draw(Image.new("RGB", (10, 10)))
    font = ImageFont.truetype(str(family_ttf("sans")), 14)
    with pytest.raises(ValueError, match="multiline"):
        draw.textlength("Samarqand\n2024", font=font)


@pytest.mark.parametrize("align", ["left", "center", "right"])
@pytest.mark.parametrize("rotation", [0, 37.5])
def test_the_preview_draws_a_break_as_a_space(align, rotation):
    # Centred and right-aligned raised; left-aligned drew two lines, which is
    # not what the print file does either. Now all three are the one-line
    # picture, to the byte.
    broken = render_preview_page(text_page("Samarqand\n2024", align, rotation), {})
    spaced = render_preview_page(text_page("Samarqand 2024", align, rotation), {})
    blank = render_preview_page(text_page("", align, rotation), {})
    assert broken == spaced
    assert broken != blank          # and it did draw the words


@pytest.mark.parametrize("align", ["left", "center", "right"])
@pytest.mark.parametrize("rotation", [0, 37.5])
def test_the_print_file_draws_a_break_as_a_space(align, rotation):
    import fitz

    def drawn(content: str, tag: str) -> tuple[bytes, str]:
        pdf = build_pdf([text_page(content, align, rotation)], lambda pid: b"",
                        cache_tag=f"one-line-{tag}-{align}-{rotation}")
        page = fitz.open(stream=pdf, filetype="pdf")[0]
        chars = "".join(c["c"] for block in page.get_text("rawdict")["blocks"]
                        for line in block.get("lines", [])
                        for span in line["spans"] for c in span["chars"])
        return page.get_pixmap(dpi=100).samples, chars

    broken, chars = drawn("Samarqand\n2024", "broken")
    spaced, _ = drawn("Samarqand 2024", "spaced")
    # Not "are the words there": they were there before too, either side of
    # a glyph the font does not have, drawn as an empty box 8pt wide. Word
    # extraction reads that box as a gap and reports nothing wrong.
    assert "\x00" not in chars and "\n" not in chars
    assert chars.replace(" ", "") == "Samarqand2024"
    assert broken == spaced           # the same ink in the same places


def test_a_saved_layout_holds_what_will_be_printed():
    doc = LayoutDoc.model_validate({
        "cover": {"title": "Bizning\nsayohat", "subtitle": "2026\r\n"},
        "pages": [text_page("Samarqand\n2024")],
    })
    assert doc.pages[0].texts[0].content == "Samarqand 2024"
    assert doc.cover.title == "Bizning sayohat"
    assert doc.cover.subtitle == "2026"


def test_a_cover_title_with_a_break_is_one_line_in_preview_and_print():
    import fitz

    broken = {"title": "Bizning\nsayohat", "subtitle": "2026", "title_size_pt": 28}
    spaced = {**broken, "title": "Bizning sayohat"}
    assert render_preview_cover(broken, None) == render_preview_cover(spaced, None)

    pdf = build_cover_pdf(broken, 16, None, cache_tag="one-line-cover")
    words = [w[4] for w in fitz.open(stream=pdf, filetype="pdf")[0].get_text("words")]
    assert words[:2] == ["Bizning", "sayohat"]
