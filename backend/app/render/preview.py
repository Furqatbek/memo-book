"""Preview page rendering (spec Part 5): 72 DPI, RGB, watermarked.

Exists to satisfy the "no going back after payment" confirmation. It must
never be reusable as the print file: it is low-resolution, JPEG-compressed,
visibly watermarked, and stored under a separate key namespace.
"""
import io
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps

from app.domain.geometry import CANVAS_H_PX
from app.render.compose import compose_page

PREVIEW_DPI = 72
PREVIEW_SCALE = PREVIEW_DPI / 300  # compose_page scale factor

# The share view (CR-003-1). Bigger than the preview because this image IS
# the advertisement — it gets pasted into Telegram and looked at on a phone
# — and far below print, so that a forwarded link can never yield usable
# copies of somebody's family photographs.
#
# DERIVED FROM THE CEILING, not from a DPI that happens to land near it. A
# fixed 144 DPI reads as "inside the 1200px limit" and is not: the page is
# 216mm tall, so 144 DPI gives 1225px. Deriving it means the constant below
# is the promise, and the resolution follows.
SHARE_MAX_EDGE_PX = 1200
SHARE_SCALE = SHARE_MAX_EDGE_PX / CANVAS_H_PX
SHARE_DPI = round(SHARE_SCALE * 300, 1)   # ~141, for reading only
SHARE_JPEG_QUALITY = 82
PREVIEW_JPEG_QUALITY = 72

FONT_PATH = Path(__file__).parent / "fonts" / "DejaVuSans-Bold.ttf"
WATERMARK_TEXT = "PREVIEW"


def _draw_texts(img: Image.Image, page: dict,
                scale: float = PREVIEW_SCALE) -> None:
    """Approximate the vector text of the print PDF on the raster preview.

    At 72 DPI one PDF point equals one pixel, so size_pt maps directly; at
    any other scale it is multiplied through. `scale` defaults to the
    preview's own, so the preview — which is the contract with the customer
    — renders exactly as it always did, and the share view (CR-003-1)
    reuses this rather than growing a second copy that could drift from it.
    """
    factor = scale / PREVIEW_SCALE
    from app.domain.geometry import BLEED_MM, PX_PER_MM
    from app.domain.textline import one_line
    from app.render.interior import family_ttf

    draw = ImageDraw.Draw(img)
    for text in page.get("texts", []):
        size_px = max(6, round(float(text.get("size_pt", 11)) * factor))
        font = ImageFont.truetype(str(family_ttf(text.get("font"))), size_px)
        x = (text["x_mm"] + BLEED_MM) * PX_PER_MM * scale
        y = (text["y_mm"] + BLEED_MM) * PX_PER_MM * scale
        w = text["w_mm"] * PX_PER_MM * scale
        # One line, whatever was stored: `textlength` below raises on a line
        # break, and that took the whole preview with it.
        content = one_line(text.get("content", ""))
        align = text.get("align", "left")
        color = text.get("color", "#1a1a1a")
        rotation = float(text.get("rotation", 0) or 0) % 360

        if rotation:
            # PIL can't draw rotated text: render the box onto a transparent
            # layer, rotate it clockwise (negative angle in PIL terms), and
            # composite centred on the box centre — mirroring the PDF.
            h = text.get("h_mm", 10) * PX_PER_MM * scale
            w_px, h_px = max(1, round(w)), max(size_px, round(h))
            pad = size_px
            layer = Image.new("RGBA", (w_px + 2 * pad, h_px + 2 * pad), (0, 0, 0, 0))
            ldraw = ImageDraw.Draw(layer)
            tx = pad
            if align in ("center", "right"):
                text_w = ldraw.textlength(content, font=font)
                tx = pad + ((w_px - text_w) / 2 if align == "center" else w_px - text_w)
            ldraw.text((tx, pad), content, font=font, fill=color)
            layer = layer.rotate(-rotation, expand=True, resample=Image.BICUBIC)
            cx, cy = x + w_px / 2, y + h_px / 2
            img.paste(layer, (round(cx - layer.width / 2), round(cy - layer.height / 2)),
                      layer)
            continue

        if align in ("center", "right"):
            text_w = draw.textlength(content, font=font)
            x = x + (w - text_w) / 2 if align == "center" else x + w - text_w
        draw.text((x, y), content, font=font, fill=color)


def _draw_stickers(img: Image.Image, stickers: list,
                   scale: float = PREVIEW_SCALE) -> None:
    """Composite the vendored sticker PNGs the same way the PDFs do:
    centred at (x_mm, y_mm), rotated clockwise, above the photo and below
    text. Uses the print assets downscaled, so preview and print match."""
    from app.domain.geometry import BLEED_MM, PX_PER_MM
    from app.render.interior import STICKER_DIR

    for sticker in stickers:
        path = STICKER_DIR / f"{sticker['sticker_id']}.png"
        w_px = max(1, round(float(sticker["w_mm"]) * PX_PER_MM * scale))
        layer = Image.open(path).convert("RGBA").resize(
            (w_px, w_px), resample=Image.LANCZOS)
        rotation = float(sticker.get("rotation", 0) or 0) % 360
        if rotation:
            layer = layer.rotate(-rotation, expand=True, resample=Image.BICUBIC)
        cx = (float(sticker["x_mm"]) + BLEED_MM) * PX_PER_MM * scale
        cy = (float(sticker["y_mm"]) + BLEED_MM) * PX_PER_MM * scale
        img.paste(layer, (round(cx - layer.width / 2),
                          round(cy - layer.height / 2)), layer)


def _watermark(img: Image.Image) -> Image.Image:
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    font = ImageFont.truetype(str(FONT_PATH), max(24, img.width // 8))
    step = max(80, img.height // 5)
    for y in range(0, img.height + step, step):
        draw.text((10, y), f"{WATERMARK_TEXT} · {WATERMARK_TEXT}",
                  font=font, fill=(128, 128, 128, 88))
    overlay = overlay.rotate(30, expand=False)
    combined = Image.alpha_composite(img.convert("RGBA"), overlay)
    return combined.convert("RGB")


def render_preview_page(page: dict, photo_bytes: dict[str, bytes],
                        bg_image_bytes: bytes | None = None) -> bytes:
    """One page -> watermarked 72dpi JPEG. Empty pages render as watermarked
    blanks — the preview shows the book exactly as it would print.

    `bg_image_bytes` is the cover back panel's design artwork (A95); interior
    pages never pass one.
    """
    page_jpeg = compose_page(page, photo_bytes, scale=PREVIEW_SCALE,
                             bg_image_bytes=bg_image_bytes)
    img = Image.open(io.BytesIO(page_jpeg))
    img.load()
    _draw_stickers(img, page.get("stickers", []))
    _draw_texts(img, page)
    img = _watermark(img)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=PREVIEW_JPEG_QUALITY)
    return out.getvalue()


def _num(cover: dict, key: str, default: float) -> float:
    value = cover.get(key)
    return default if value is None else float(value)


def _preview_photo_box(cover: dict, w: int, h: int,
                       scale: float = PREVIEW_SCALE) -> tuple[int, int, int, int]:
    """The cover template's photo rectangle on this preview canvas.

    Same rule as the print sheet (app/render/cover.py:photo_box_px): a
    rectangle reaching a trim edge bleeds off it, and here the overhang is
    the 3mm preview bleed rather than the turn-in. The left edge bleeds too,
    because this canvas shows only the front panel — there is no spine on it
    to protect (A70).
    """
    from app.domain.cover_templates import photo_rect_for
    from app.domain.geometry import BLEED_MM, PX_PER_MM, TRIM_H_MM, TRIM_W_MM

    rect = photo_rect_for(cover)
    # Millimetres to pixels ON THIS CANVAS: the page scale and the print
    # resolution both apply, which is why it is not simply PX_PER_MM.
    px_per_mm = PX_PER_MM * scale

    def px(mm: float) -> int:
        return round((mm + BLEED_MM) * px_per_mm)

    left = 0 if rect["x_mm"] <= 0 else px(rect["x_mm"])
    top = 0 if rect["y_mm"] <= 0 else px(rect["y_mm"])
    right = (w if rect["x_mm"] + rect["w_mm"] >= TRIM_W_MM
             else px(rect["x_mm"] + rect["w_mm"]))
    bottom = (h if rect["y_mm"] + rect["h_mm"] >= TRIM_H_MM
              else px(rect["y_mm"] + rect["h_mm"]))
    return left, top, max(left + 1, right), max(top + 1, bottom)


def render_preview_cover(cover: dict, photo_bytes: bytes | None,
                        artwork_bytes: bytes | None = None,
                        scale: float = PREVIEW_SCALE,
                        watermark: bool = True) -> bytes:
    """The cover FRONT panel -> watermarked 72dpi JPEG, so the customer
    confirms the cover along with the pages. Mirrors the cover PDF's front:
    background colour, full-panel photo, title/subtitle at their chosen
    position/rotation (or the classic centred default)."""
    from app.domain.geometry import CANVAS_H_PX, CANVAS_W_PX, PX_PER_MM
    from app.render.compose import _fit_cover, hex_to_rgb
    from app.render.interior import family_ttf

    w = max(1, round(CANVAS_W_PX * scale))
    h = max(1, round(CANVAS_H_PX * scale))
    img = Image.new("RGB", (w, h), hex_to_rgb(cover.get("bg_color")))

    # A ready-made design's artwork sits behind everything (A71); on this
    # canvas it covers the whole front panel, bleed included.
    if artwork_bytes:
        art = Image.open(io.BytesIO(artwork_bytes))
        art.load()
        art = ImageOps.exif_transpose(art)
        if art.mode != "RGB":
            art = art.convert("RGB")
        img.paste(_fit_cover(art, w, h), (0, 0))

    if photo_bytes:
        photo = Image.open(io.BytesIO(photo_bytes))
        photo.load()
        photo = ImageOps.exif_transpose(photo)
        if photo.mode != "RGB":
            photo = photo.convert("RGB")
        left, top, right, bottom = _preview_photo_box(cover, w, h, scale)
        img.paste(_fit_cover(photo, right - left, bottom - top,
                             zoom=_num(cover, "photo_zoom", 1.0),
                             focus_x=_num(cover, "photo_focus_x", 0.5),
                             focus_y=_num(cover, "photo_focus_y", 0.5)),
                  (left, top))

    _draw_stickers(img, cover.get("stickers", []))

    from app.domain.textline import one_line

    title = one_line(cover.get("title")).strip()
    subtitle = one_line(cover.get("subtitle")).strip()
    if title or subtitle:
        title_size = max(6, round(float(cover.get("title_size_pt") or 28)))
        family = cover.get("title_font")
        bold = ImageFont.truetype(str(family_ttf(family, bold=True)), title_size)
        regular = ImageFont.truetype(str(family_ttf(family)), max(6, title_size // 2))
        # Same defaults the editor shows when the block was never moved.
        cx_mm = cover.get("title_x_mm") if cover.get("title_x_mm") is not None else 74.0
        cy_mm = cover.get("title_y_mm") if cover.get("title_y_mm") is not None else 122.0
        rotation = float(cover.get("title_rotation", 0) or 0) % 360
        # Same rule as the print sheet: white only where the title really
        # lands on the photo, contrasting ink otherwise (A70).
        from app.domain.cover_templates import title_on_photo
        from app.render.cover import auto_title_color

        over = bool(artwork_bytes) or (
            bool(photo_bytes) and title_on_photo(cover, float(cx_mm), float(cy_mm)))
        color = cover.get("title_color") or (
            "#ffffff" if over else auto_title_color(cover.get("bg_color")))

        pad = title_size * 2
        layer = Image.new("RGBA", (w + 2 * pad, w + 2 * pad), (0, 0, 0, 0))
        ldraw = ImageDraw.Draw(layer)
        lcx, lcy = layer.width / 2, layer.height / 2
        if title:
            ldraw.text((lcx, lcy - title_size * 0.55), title, font=bold,
                       fill=color, anchor="mm")
        if subtitle:
            ldraw.text((lcx, lcy + title_size * 0.75), subtitle, font=regular,
                       fill=color, anchor="mm")
        if rotation:
            layer = layer.rotate(-rotation, expand=True, resample=Image.BICUBIC)
        from app.domain.geometry import BLEED_MM

        px = (cx_mm + BLEED_MM) * PX_PER_MM * scale
        py = (cy_mm + BLEED_MM) * PX_PER_MM * scale
        img.paste(layer, (round(px - layer.width / 2), round(py - layer.height / 2)),
                  layer)

    img = _watermark(img) if watermark else img
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=PREVIEW_JPEG_QUALITY)
    return out.getvalue()


def render_share_page(page: dict, photo_bytes: dict[str, bytes],
                      bg_image_bytes: bytes | None = None) -> bytes:
    """One page for the share view: no watermark, 144 DPI (CR-003-1).

    Same composition, same text and sticker drawing as the preview — the
    scale is a parameter precisely so this cannot drift from what the
    customer confirmed. The watermark is absent on purpose: this is the
    book being shown off, not the proof being approved.
    """
    page_jpeg = compose_page(page, photo_bytes, scale=SHARE_SCALE,
                             bg_image_bytes=bg_image_bytes)
    img = Image.open(io.BytesIO(page_jpeg))
    img.load()
    _draw_stickers(img, page.get("stickers", []), scale=SHARE_SCALE)
    _draw_texts(img, page, scale=SHARE_SCALE)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=SHARE_JPEG_QUALITY)
    return out.getvalue()


def render_share_cover(cover: dict, photo_bytes: bytes | None,
                       artwork_bytes: bytes | None = None) -> bytes:
    """The cover for the share view — and the og:image of the share page,
    which makes it the first thing anybody sees of this product."""
    return render_preview_cover(cover, photo_bytes, artwork_bytes,
                                scale=SHARE_SCALE, watermark=False)
