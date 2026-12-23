# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow==12.0.0", "pymupdf==1.26.6"]
# ///
"""Turn scans into a whole-page view and overlapping close-ups of each page.

Usage: closeups.py SOURCE_FOLDER OUTPUT_FOLDER MOST_PAGES PAGES_PER_PART

Agents shrink a large picture when they open it, so small writing is lost. The
close-ups keep it. Nothing is sharpened or retouched. Names say only where a
piece came from, never what it is. A long file goes into numbered folders, a part
in each. Prints the names in each folder as JSON.
"""

import json
import math
import sys
from pathlib import Path

import pymupdf
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 400_000_000
WHOLE, WIDE, TALL, OVERLAP = 1800, 1500, 1300, 120


def pages(path):
    if path.read_bytes()[:4] == b"%PDF":
        for page in pymupdf.open(path):
            pixels = page.get_pixmap(dpi=300)
            yield Image.frombytes("RGB", (pixels.width, pixels.height), pixels.samples)
    else:
        yield ImageOps.exif_transpose(Image.open(path)).convert("RGB")


source, output = Path(sys.argv[1]), Path(sys.argv[2])
most, per_part = int(sys.argv[3]), int(sys.argv[4])
parts = []


def save(image, name):
    image.save(output / str(len(parts)) / name, quality=93)
    parts[-1].append(name)


count = 0
for path in sorted(source.iterdir()):
    for page in pages(path):
        count += 1
        if count > most:
            sys.exit(f"More than {most} pages. Split it into smaller records.")
        if (count - 1) % per_part == 0:
            parts.append([])
            (output / str(len(parts))).mkdir()
        if max(page.size) < 1600:
            page = page.resize((page.width * 2, page.height * 2), Image.LANCZOS)
        whole = page.copy()
        whole.thumbnail((WHOLE, WHOLE))
        save(whole, f"page{count}-whole.jpg")
        columns = math.ceil(page.width / WIDE)
        rows = math.ceil(page.height / TALL)
        wide, tall = page.width / columns, page.height / rows
        for row in range(rows):
            for column in range(columns):
                box = (
                    max(0, column * wide - OVERLAP),
                    max(0, row * tall - OVERLAP),
                    min(page.width, (column + 1) * wide + OVERLAP),
                    min(page.height, (row + 1) * tall + OVERLAP),
                )
                piece = page.crop(tuple(map(int, box)))
                save(piece, f"page{count}-row{row + 1}-col{column + 1}.jpg")
print(json.dumps(parts))
