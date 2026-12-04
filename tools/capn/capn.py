# /// script
# requires-python = ">=3.11"
# dependencies = ["Pillow==13.0.0"]
# ///
"""Compose annotated PNGs from one or two existing screenshots."""

import argparse
import json
import math
import re
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageColor, ImageDraw, ImageFont

MAX_WIDTH = 1600
PAD, GAP, RAIL, NUMBER_STRIP = 32, 24, 248, 36
FONTS = (
    Path(__file__).resolve().parents[2]
    / "subspace-desktop/products/subspace/assets/fonts"
)
RED, YELLOW = "#e13c4d", "#f9d34b"


def colour(value):
    if not isinstance(value, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", value):
        raise ValueError("colours must use #RRGGBB")
    return value


def ink(fill):
    def linear(channel):
        c = channel / 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    r, g, b = (linear(channel) for channel in ImageColor.getrgb(fill))
    luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
    return "#000000" if (luminance + 0.05) ** 2 >= 1.05 * 0.05 else "#ffffff"


def text_lines(text, font, width):
    lines, line = [], ""
    for word in text.split():
        if font.getlength(word) > width:
            raise ValueError(f"word is too wide for its label: {word!r}")
        candidate = f"{line} {word}".lstrip()
        if line and font.getlength(candidate) > width:
            lines.append(line)
            candidate = word
        line = candidate
    return [*lines, line] if line else []


def paint_text(draw, lines, x, y, font, fill, anchor="lt"):
    for line in lines:
        draw.text((x, y), line, fill=fill, font=font, anchor=anchor)
        y += font.size + 6
    return y


def coordinates(values, length):
    if len(values) != length or any(type(value) is not int for value in values):
        raise ValueError("coordinates must be integer pixel positions")
    return values


def rect_in(bounds, size, name):
    left, top, right, bottom = coordinates(bounds, 4)
    width, height = size
    if not (0 <= left < right <= width and 0 <= top < bottom <= height):
        raise ValueError(f"{name} is outside the crop or has no area")
    return left, top, right, bottom


@dataclass(frozen=True)
class Mark:
    point: tuple
    label: str
    fill: str
    number: int | None = None
    overlay: bool = False
    box: tuple | None = None


def make_mark(spec, size, rail, background):
    kind = spec["kind"]
    label = spec["label"]
    if not label.strip():
        raise ValueError("each callout needs a label")
    if kind == "box":
        box = rect_in(spec["rect"], size, "box")
        left, top, right, bottom = box
        point = (
            (right - 1, (top + bottom) / 2)
            if rail == "right"
            else ((left + right) / 2, bottom - 1)
        )
        return Mark(point, label, colour(spec.get("color", RED)), box=box)
    if kind not in ("arrow", "number"):
        raise ValueError("callout kind must be arrow, box or number")
    x, y = coordinates(spec["at"], 2)
    if not (0 <= x < size[0] and 0 <= y < size[1]):
        raise ValueError("callout target is outside the crop")
    if kind == "arrow":
        return Mark((x, y), label, colour(spec.get("color", RED)))
    number = spec["number"]
    placement = spec.get("placement", "margin")
    if (
        type(number) is not int
        or not 1 <= number <= 99
        or placement not in ("margin", "overlay")
    ):
        raise ValueError(
            "numbered callouts need a number from 1 to 99 and placement margin or overlay"
        )
    overlay = placement == "overlay"
    neutral = "#bed1df" if ink(background) == "#ffffff" else "#43576d"
    default = (RED if number % 2 else YELLOW) if overlay else neutral
    return Mark((x, y), label, colour(spec.get("color", default)), number, overlay)


def load_panels(spec, directory, background):
    panels = []
    original_size = None
    numbers = set()
    for panel in spec["panels"]:
        rail = panel.get("rail", "right")
        if rail not in ("right", "below"):
            raise ValueError("rail must be right or below")
        with Image.open(directory / panel["image"], formats=["PNG"]) as source:
            if original_size is not None and source.size != original_size:
                raise ValueError("before and after must have the same dimensions")
            original_size = source.size
            crop = rect_in(spec.get("crop", (0, 0, *source.size)), source.size, "crop")
            image = source.crop(crop).convert("RGBA")
        marks = [
            make_mark(mark, image.size, rail, background)
            for mark in panel.get("callouts", [])
        ]
        if len(marks) > 4:
            raise ValueError(
                "use at most four callouts per panel; split dense screens into separate cards"
            )
        for mark in marks:
            if mark.number in numbers:
                raise ValueError(f"number {mark.number} is repeated")
            if mark.number is not None:
                numbers.add(mark.number)
        panels.append((image, rail, marks))
    return panels


def draw_arrow(canvas, start, end, fill):
    if math.dist(start, end) < 9:
        return
    left = math.floor(min(start[0], end[0])) - 16
    top = math.floor(min(start[1], end[1])) - 16
    width = math.ceil(max(start[0], end[0])) - left + 17
    height = math.ceil(max(start[1], end[1])) - top + 17
    layer = Image.new("RGBA", (2 * width, 2 * height))
    draw = ImageDraw.Draw(layer)
    start, end = [(2 * (x - left), 2 * (y - top)) for x, y in (start, end)]
    angle = math.atan2(end[1] - start[1], end[0] - start[0])
    head = [
        end,
        *[
            (end[0] - 28 * math.cos(angle + turn), end[1] - 28 * math.sin(angle + turn))
            for turn in (-0.51, 0.51)
        ],
    ]
    edge = ink(fill)
    draw.line((start, end), fill=edge, width=12)
    draw.polygon(head, fill=fill, outline=edge, width=3)
    draw.line((start, end), fill=fill, width=6)
    layer = layer.resize((width, height), Image.Resampling.LANCZOS)
    canvas.paste(layer, (left, top), layer)


def draw_marker(draw, point, mark, font):
    x, y = point
    edge = ink(mark.fill)
    draw.ellipse((x - 14, y - 14, x + 14, y + 14), fill=mark.fill, outline=edge)
    draw.text((x, y), str(mark.number), fill=edge, font=font, anchor="mm")


def distribute(points, size, spacing):
    """Keep label slots in target order and at least spacing pixels apart."""
    first = spacing / 2
    for index, point in enumerate(points):
        last = size - spacing * (len(points) - index - 0.5)
        slot = max(first, min(point, last))
        yield slot
        first = slot + spacing


@dataclass
class Panel:
    image: Image.Image
    rail: str
    marks: list
    slots: list
    labels: list
    numbers: list
    number_strip: int
    width: int
    height: int


def tilt(index):
    return 0.14 if index % 2 == 0 else -0.20


def prepare_panels(sources, layout, font):
    strips = [
        NUMBER_STRIP
        if any(mark.number is not None and not mark.overlay for mark in marks)
        else 0
        for _, _, marks in sources
    ]
    sides = [
        strip + (RAIL if any(mark.number is None for mark in marks) else 0)
        if rail == "right"
        else 0
        for (_, rail, marks), strip in zip(sources, strips, strict=True)
    ]
    columns = len(sources) if layout == "side-by-side" else 1
    side_width = sum(sides) if columns > 1 else max(sides)
    image_width = sources[0][0].width
    available = (MAX_WIDTH - 2 * PAD - GAP * (columns - 1) - side_width) // columns
    width = min(image_width, available)
    height = max(1, round(sources[0][0].height * width / image_width))
    panels = []
    for (image, rail, marks), side, number_strip in zip(
        sources, sides, strips, strict=True
    ):
        axis = 1 if rail == "right" else 0
        numbers = [mark for mark in marks if mark.number is not None]
        marks = sorted(
            (mark for mark in marks if mark.number is None),
            key=lambda mark: mark.point[axis],
        )
        spacing = 62 if rail == "right" else 114
        size = max(height if rail == "right" else width, spacing * len(marks))
        # Project the original integer targets onto the rendered screenshot.
        scale = (width / image.width, height / image.height)
        far_edge = number_strip + (width + 24 if rail == "right" else height + 23)
        across = 1 - axis
        desired = []
        for index, mark in enumerate(marks):
            at = mark.point[axis] * scale[axis]
            distance = far_edge - mark.point[across] * scale[across]
            desired.append(at + tilt(index) * distance)
        slots = list(distribute(desired, size, spacing))
        label_width = RAIL - 58 if rail == "right" else spacing - 12
        labels = [text_lines(mark.label, font, label_width) for mark in marks]
        if rail == "right" and any(len(lines) > 3 for lines in labels):
            raise ValueError("shorten the label to three lines or fewer")
        extra = (
            50 + max((len(lines) for lines in labels), default=0) * (font.size + 6)
            if marks
            else 0
        )
        panel_width, panel_height = (
            (width + side, size)
            if rail == "right"
            else (size, height + number_strip + extra)
        )
        panels.append(
            Panel(
                image,
                rail,
                marks,
                slots,
                labels,
                numbers,
                number_strip,
                panel_width,
                panel_height,
            )
        )
    return panels, (width, height)


def draw_panel(canvas, draw, panel, image_size, origin, font, marker_font, foreground):
    x, y = origin
    width, height = image_size
    image = panel.image.resize(image_size, Image.Resampling.LANCZOS)
    canvas.paste(image, origin, image)
    draw.rectangle((x - 1, y - 1, x + width, y + height), outline=foreground + "48")

    sx, sy = width / panel.image.width, height / panel.image.height
    for index, (mark, slot, label) in enumerate(
        zip(panel.marks, panel.slots, panel.labels, strict=True)
    ):
        tip = (x + mark.point[0] * sx, y + mark.point[1] * sy)
        right = panel.rail == "right"
        if right:
            start = (x + width + panel.number_strip + 24, y + slot)
            note = (start[0] + 22, start[1] - len(label) * (font.size + 6) / 2 + 3)
        else:
            start = (x + slot, y + height + panel.number_strip + 23)
            note = (start[0], start[1] + 21)

        if mark.box is not None:
            left, top, right_edge, bottom = mark.box
            x0, y0 = x + math.floor(left * sx), y + math.floor(top * sy)
            bounds = (
                x0,
                y0,
                max(x0, x + math.ceil(right_edge * sx) - 1),
                max(y0, y + math.ceil(bottom * sy) - 1),
            )
            draw.rectangle(bounds, outline=ink(mark.fill), width=5)
            draw.rectangle(bounds, outline=mark.fill, width=2)
        across, along = (0, 1) if right else (1, 0)
        distance = abs(start[across] - tip[across])
        if abs(start[along] - tip[along]) < 0.12 * distance:
            start = list(start)
            start[along] = tip[along] + tilt(index) * distance
            start = tuple(start)
        draw_arrow(canvas, start, tip, mark.fill)
        paint_text(draw, label, *note, font, foreground, anchor="lt" if right else "mt")

    for mark in panel.numbers:
        point = (x + mark.point[0] * sx, y + mark.point[1] * sy)
        if not mark.overlay:
            point = (
                (x + width + 18, point[1])
                if panel.rail == "right"
                else (point[0], y + height + 18)
            )
        draw_marker(draw, point, mark, marker_font)


def render(spec, directory):
    background = colour(spec.get("background", "#212730"))
    foreground = ink(background)
    layout = spec.get("layout", "stacked")
    if layout not in ("side-by-side", "stacked") or len(spec["panels"]) not in (1, 2):
        raise ValueError(
            "give one or two panels and use side-by-side or stacked layout"
        )
    regular = FONTS / "Inter-Regular.ttf"
    semibold = FONTS / "Inter-SemiBold.ttf"
    title, body = ImageFont.truetype(semibold, 34), ImageFont.truetype(regular, 19)
    label, marker = ImageFont.truetype(regular, 16), ImageFont.truetype(semibold, 15)
    panels, image_size = prepare_panels(
        load_panels(spec, directory, background), layout, label
    )
    columns = layout == "side-by-side"
    content = (
        sum(p.width for p in panels) + GAP * (len(panels) - 1)
        if columns
        else max(p.width for p in panels)
    )
    width = max(450, content + 2 * PAD)
    heading = text_lines(spec["title"], title, width - 2 * PAD)
    if not heading:
        raise ValueError("the card needs a title")
    description = text_lines(spec.get("description", ""), body, width - 2 * PAD)
    header = PAD + len(heading) * 40 + len(description) * 25 + 24
    block = (
        max(p.height + 28 for p in panels)
        if columns
        else sum(p.height + 28 + GAP for p in panels) - GAP
    )
    numbers = sorted(
        (mark for panel in panels for mark in panel.numbers),
        key=lambda mark: mark.number,
    )
    key = [
        text_lines(f"{mark.number}. {mark.label}", body, width - 2 * PAD - 22)
        for mark in numbers
    ]
    key_height = (
        GAP + 42 + sum(len(lines) * (body.size + 6) for lines in key) if key else 0
    )
    height = header + block + key_height + PAD
    if height > 6000:
        raise ValueError("card exceeds 6000 px in height; use a smaller crop")
    canvas = Image.new("RGB", (width, height), background)
    draw = ImageDraw.Draw(canvas, "RGBA")
    y = paint_text(draw, heading, PAD, PAD, title, foreground)
    paint_text(draw, description, PAD, y, body, foreground)
    draw.line((PAD, header - 12, width - PAD, header - 12), fill=foreground + "48")
    x, y = PAD, header
    names = ("Before", "After") if len(panels) == 2 else ("Screenshot",)
    for name, panel in zip(names, panels, strict=True):
        draw.text((x, y), name, font=body, fill=foreground, anchor="lt")
        draw_panel(
            canvas, draw, panel, image_size, (x, y + 28), label, marker, foreground
        )
        if columns:
            x += panel.width + GAP
        else:
            y += panel.height + 28 + GAP

    if key:
        y = header + block + GAP
        draw.line((PAD, y, width - PAD, y), fill=foreground + "48")
        draw.text((PAD, y + 16), "Key", font=body, fill=foreground, anchor="lt")
        y += 42
        for mark, lines in zip(numbers, key, strict=True):
            draw.rectangle(
                (PAD, y + 4, PAD + 11, y + 15),
                fill=mark.fill,
                outline=foreground + "48",
            )
            y = paint_text(draw, lines, PAD + 22, y, body, foreground)
    return canvas


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "spec", type=Path, help="JSON spec; image paths are relative to this file"
    )
    parser.add_argument("output", type=Path, help="new PNG file")
    args = parser.parse_args()
    try:
        spec = json.loads(args.spec.read_text(encoding="utf-8"))
        image = render(spec, args.spec.parent)
        with args.output.open("xb") as output:
            image.save(output, format="PNG")
    except FileExistsError:
        parser.exit(1, f"capn: output already exists: {args.output}\n")
    except (
        AttributeError,
        IndexError,
        KeyError,
        OSError,
        TypeError,
        ValueError,
        Image.DecompressionBombError,
    ) as error:
        parser.exit(1, f"capn: {error}\n")


if __name__ == "__main__":
    main()
