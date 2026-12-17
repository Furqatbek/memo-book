"""The layout document schema (spec Part 3), stored as one JSONB column.

`page.placements` is a LIST from day one (spec Part 12) — the seam that
made multi-photo pages a validator change rather than a migration of every
stored layout. `page.layout` names the slot grid those placements fill.
"""
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.domain.cover_templates import (
    COVER_TEMPLATES,
    DEFAULT_COVER_TEMPLATE,
)
from app.domain.geometry import (
    TRIM_H_MM,
    TRIM_W_MM,
    RectMM,
    clamp_text_box,
    validate_placement,
)
from app.domain.layouts import DEFAULT_LAYOUT, LAYOUT_IDS, MAX_PLACEMENTS_PER_PAGE
from app.domain.stickers import sticker_ids
from app.domain.textline import one_line

LAYOUT_SCHEMA_VERSION = 1


class PlacementDoc(BaseModel):
    model_config = ConfigDict(extra="forbid")

    photo_id: str
    x_mm: float
    y_mm: float
    w_mm: float
    h_mm: float
    rotation: float = Field(default=0, ge=-360, le=360)
    fit: Literal["cover", "contain"] = "cover"
    # Crop control for "cover" framing, where the photo's aspect rarely
    # matches the slot's. zoom 1.0 = just covers the slot; focus is the
    # point of the photo held in view (0..1 of the overflow, 0.5 = centre).
    # The defaults reproduce a plain centred crop, so layouts saved before
    # these fields existed keep rendering byte-identically.
    zoom: float = Field(default=1.0, ge=1.0, le=4.0)
    focus_x: float = Field(default=0.5, ge=0, le=1)
    focus_y: float = Field(default=0.5, ge=0, le=1)
    # Set on both halves of a photo that runs across the fold, so the editor
    # can move and crop them as one object (A65). The renderer ignores it:
    # each half is an ordinary placement that happens to hang off the page.
    spread_id: str | None = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def _inside_canvas(self):
        # Raises InvalidPlacement (a DomainError) -> 422 with a structured code.
        validate_placement(RectMM(self.x_mm, self.y_mm, self.w_mm, self.h_mm))
        return self


class TextBoxDoc(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(max_length=64)
    x_mm: float
    y_mm: float
    w_mm: float = Field(gt=0)
    h_mm: float = Field(gt=0)
    content: str = Field(max_length=1000)
    font: str = Field(default="Inter", max_length=64)
    size_pt: float = Field(default=11, ge=4, le=144)
    align: Literal["left", "center", "right"] = "left"
    color: str = Field(default="#1a1a1a", pattern=r"^#[0-9a-fA-F]{6}$")
    # Degrees, clockwise, about the box centre (matches CSS rotate()).
    # The safe-area clamp applies to the unrotated box; a rotated box's
    # corners may extend slightly past it — accepted for MVP.
    rotation: float = Field(default=0, ge=-360, le=360)

    @field_validator("content")
    @classmethod
    def _content_is_one_line(cls, v: str) -> str:
        # Never reject: like the clamp below, store what will be printed.
        return one_line(v)

    @model_validator(mode="after")
    def _clamp_to_safe_area(self):
        # Server-side clamping (spec Part 3): never reject, silently clamp and
        # return the clamped value so the editor can reflect it.
        clamped = clamp_text_box(RectMM(self.x_mm, self.y_mm, self.w_mm, self.h_mm))
        object.__setattr__(self, "x_mm", clamped.x)
        object.__setattr__(self, "y_mm", clamped.y)
        object.__setattr__(self, "w_mm", clamped.w)
        object.__setattr__(self, "h_mm", clamped.h)
        return self


HEX_COLOR = r"^#[0-9a-fA-F]{6}$"


class StickerDoc(BaseModel):
    """A vendored decorative sticker (square asset, aspect fixed at 1:1).
    Position is the CENTRE in canvas mm — stickers may deliberately hang off
    the page edge (classic scrapbook look); the renderer clips at bleed."""

    model_config = ConfigDict(extra="forbid")

    id: str = Field(max_length=64)
    sticker_id: str = Field(max_length=64)
    x_mm: float = Field(ge=-40, le=194)   # canvas 154mm wide + overhang room
    y_mm: float = Field(ge=-40, le=256)   # canvas 216mm tall + overhang room
    w_mm: float = Field(ge=5, le=120)
    # Degrees, clockwise, about the centre (matches CSS rotate()).
    rotation: float = Field(default=0, ge=-360, le=360)

    @field_validator("sticker_id")
    @classmethod
    def _known_sticker(cls, v):
        if v not in sticker_ids():
            raise ValueError(f"unknown sticker {v!r}")
        return v


class CoverRectDoc(BaseModel):
    """Where the cover photo sits on the front panel, in trim mm. A rectangle
    reaching a trim edge bleeds off it; each renderer supplies its own
    overhang (A70). Values may sit slightly outside the panel so a template
    can be nudged, but never far enough to lose the photo."""

    model_config = ConfigDict(extra="forbid")

    x_mm: float = Field(ge=-TRIM_W_MM, le=TRIM_W_MM)
    y_mm: float = Field(ge=-TRIM_H_MM, le=TRIM_H_MM)
    w_mm: float = Field(gt=0, le=2 * TRIM_W_MM)
    h_mm: float = Field(gt=0, le=2 * TRIM_H_MM)


class BackCoverDoc(BaseModel):
    """The back panel — the same slot grid an interior page uses (A91).

    Blank is the default and stays the default: empty `placements` leaves the
    back the flat `cover.bg_color` it has always been, so every layout stored
    before this field existed means exactly what it meant before.

    Photos only, deliberately. Interior pages carry `texts` and `stickers`
    too, but the back is the one surface nobody turns to while reading.
    Adding them later is a field, not a migration — the same seam that made
    `placements` a list from day one.
    """

    model_config = ConfigDict(extra="forbid")

    layout: str = Field(default=DEFAULT_LAYOUT, max_length=32)
    placements: list[PlacementDoc] = Field(default_factory=list)

    @field_validator("layout")
    @classmethod
    def _known_layout(cls, v):
        if v not in LAYOUT_IDS:
            raise ValueError(f"unknown back cover layout {v!r}")
        return v

    @field_validator("placements")
    @classmethod
    def _placement_cap(cls, v):
        if len(v) > MAX_PLACEMENTS_PER_PAGE:
            raise ValueError(
                f"the back cover holds at most {MAX_PLACEMENTS_PER_PAGE} photos")
        return v


class CoverDoc(BaseModel):
    model_config = ConfigDict(extra="forbid")

    photo_id: str | None = None
    # A ready-made design from the catalogue, whose artwork prints behind
    # everything else (A71). None = no artwork, just colour and the
    # customer's own photo. Never validated against the catalogue: a design
    # the founder retires must not stop an existing book from rendering.
    design_id: str | None = Field(default=None, max_length=64)
    # Named composition the cover was built from — the editor uses it to show
    # which card is active. The geometry below is what actually renders, so a
    # book keeps its look even if a template is later redrawn (A70).
    template: str = Field(default=DEFAULT_COVER_TEMPLATE, max_length=32)
    # None = the whole front panel, which is what every cover did before
    # templates existed.
    photo_rect: CoverRectDoc | None = None
    # Framing inside that rectangle, exactly as placements do it (A62/A68).
    photo_zoom: float = Field(default=1.0, ge=1.0, le=4.0)
    photo_focus_x: float = Field(default=0.5, ge=0.0, le=1.0)
    photo_focus_y: float = Field(default=0.5, ge=0.0, le=1.0)
    title: str = Field(default="", max_length=200)
    subtitle: str = Field(default="", max_length=200)
    title_font: str = Field(default="Inter", max_length=64)
    title_size_pt: float = Field(default=28, ge=4, le=144)
    # None = automatic (white with shadow over a photo, dark ink otherwise).
    title_color: str | None = Field(default=None, pattern=HEX_COLOR)
    bg_color: str = Field(default="#ffffff", pattern=HEX_COLOR)
    # Centre of the title block on the front panel, trim-origin mm.
    # None = the classic fixed position (kept for existing covers).
    title_x_mm: float | None = Field(default=None, ge=0, le=148)
    title_y_mm: float | None = Field(default=None, ge=0, le=210)
    # Clockwise degrees about the block centre, like text boxes.
    title_rotation: float = Field(default=0, ge=-360, le=360)
    stickers: list[StickerDoc] = Field(default_factory=list, max_length=20)
    # Blank unless the customer puts photos there (A91).
    back: BackCoverDoc = Field(default_factory=BackCoverDoc)

    @field_validator("title", "subtitle")
    @classmethod
    def _titles_are_one_line(cls, v: str) -> str:
        # The editor's title fields cannot hold a line break, so this is for
        # whatever else writes a layout: same rule as page text.
        return one_line(v)

    @field_validator("template")
    @classmethod
    def _known_template(cls, v):
        # Never reject: a cover naming a template we have retired must still
        # open, and its stored geometry is what renders anyway.
        return v if v in COVER_TEMPLATES else DEFAULT_COVER_TEMPLATE


class PageDoc(BaseModel):
    model_config = ConfigDict(extra="forbid")

    index: int = Field(ge=0)
    bg_color: str = Field(default="#ffffff", pattern=HEX_COLOR)
    # Which slot grid this page uses. Placements carry their own geometry;
    # the id tells the editor how many slots exist, including empty ones.
    layout: str = Field(default=DEFAULT_LAYOUT, max_length=32)
    placements: list[PlacementDoc] = Field(default_factory=list)
    texts: list[TextBoxDoc] = Field(default_factory=list, max_length=20)
    stickers: list[StickerDoc] = Field(default_factory=list, max_length=20)

    @field_validator("layout")
    @classmethod
    def _known_layout(cls, v):
        if v not in LAYOUT_IDS:
            raise ValueError(f"unknown page layout {v!r}")
        return v

    @field_validator("placements")
    @classmethod
    def _placement_cap(cls, v):
        if len(v) > MAX_PLACEMENTS_PER_PAGE:
            raise ValueError(
                f"a page holds at most {MAX_PLACEMENTS_PER_PAGE} photos"
            )
        return v


class LayoutDoc(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: Literal[1] = LAYOUT_SCHEMA_VERSION
    cover: CoverDoc = Field(default_factory=CoverDoc)
    pages: list[PageDoc] = Field(default_factory=list)

    @model_validator(mode="after")
    def _indices_match_positions(self):
        for pos, page in enumerate(self.pages):
            if page.index != pos:
                raise ValueError(f"page at position {pos} has index {page.index}")
        return self


def empty_layout(page_count: int) -> dict:
    doc = LayoutDoc(pages=[PageDoc(index=i) for i in range(page_count)])
    return doc.model_dump()


def reflow_layout(current: dict, new_page_count: int) -> tuple[dict, list[str]]:
    """Re-flow an existing layout to a new page count.

    Shrinking truncates trailing pages (warning lists what was dropped —
    the API warns, it never silently drops content). Growing appends empty
    pages. Indices are renumbered to stay contiguous.
    """
    doc = LayoutDoc.model_validate(current)
    warnings: list[str] = []

    if new_page_count < len(doc.pages):
        dropped = doc.pages[new_page_count:]
        dropped_photos = sum(len(p.placements) for p in dropped)
        dropped_texts = sum(len(p.texts) for p in dropped)
        dropped_stickers = sum(len(p.stickers) for p in dropped)
        if dropped_photos or dropped_texts or dropped_stickers:
            warnings.append(
                f"truncated {len(dropped)} pages containing {dropped_photos} "
                f"placed photos, {dropped_texts} text boxes and "
                f"{dropped_stickers} stickers"
            )
        doc.pages = doc.pages[:new_page_count]
    elif new_page_count > len(doc.pages):
        doc.pages = doc.pages + [
            PageDoc(index=i) for i in range(len(doc.pages), new_page_count)
        ]

    for pos, page in enumerate(doc.pages):
        page.index = pos

    return doc.model_dump(), warnings
