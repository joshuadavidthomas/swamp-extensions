#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "numpy>=1.26",
#   "opencv-python-headless>=4.9",
#   "pillow>=10.0",
#   "pymupdf>=1.24",
#   "scikit-image>=0.22",
# ]
# ///
"""Forensic, non-generative image enhancer for degraded historical records.

Uses deterministic computer-vision signal recovery (illumination flattening,
CLAHE local contrast, Sauvola historical-document thresholding, inversion,
color/PCA stain & bleed-through separation, and headstone relief enhancement).
Never hallucinates strokes and never overwrites source files.

Examples:
  uv run enhance-scan.py scan.jpg -o .cache/forensic.jpg
  uv run enhance-scan.py deed.pdf --page 2 --crop 0.05,0.20,0.95,0.60 -o .cache/deed-crop.jpg
  uv run enhance-scan.py stone.jpg --preset stone -o .cache/stone-forensic.jpg
  uv run enhance-scan.py census.jpg --mode divide --deskew -o .cache/census-flat.jpg
"""

from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import pymupdf
import numpy as np
from PIL import Image, ImageDraw
from skimage.filters import threshold_sauvola


def load_image(path: Path, page: int, dpi: int) -> np.ndarray:
    """Load an image or PDF page as RGB uint8 numpy array."""
    if path.suffix.lower() == ".pdf":
        doc = pymupdf.open(str(path))
        try:
            idx = max(0, min(page - 1, len(doc) - 1))
            pix = doc[idx].get_pixmap(dpi=dpi, alpha=False)
            arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
            if pix.n == 1:
                arr = cv2.cvtColor(arr, cv2.COLOR_GRAY2RGB)
            elif pix.n == 4:
                arr = cv2.cvtColor(arr, cv2.COLOR_RGBA2RGB)
            return arr.copy()
        finally:
            doc.close()

    with Image.open(path) as im:
        im = im.convert("RGB")
        return np.array(im, dtype=np.uint8)


def apply_crop(rgb: np.ndarray, crop_spec: str) -> np.ndarray:
    """Crop by normalized [0..1] or pixel coordinates: x0,y0,x1,y1."""
    parts = [float(x.strip()) for x in crop_spec.split(",")]
    if len(parts) != 4:
        raise ValueError("--crop expects 4 comma-separated numbers: x0,y0,x1,y1")
    h, w = rgb.shape[:2]
    x0, y0, x1, y1 = parts
    if max(parts) <= 1.001:
        x0, x1 = x0 * w, x1 * w
        y0, y1 = y0 * h, y1 * h
    ix0 = max(0, min(w - 1, int(round(min(x0, x1)))))
    ix1 = max(ix0 + 1, min(w, int(round(max(x0, x1)))))
    iy0 = max(0, min(h - 1, int(round(min(y0, y1)))))
    iy1 = max(iy0 + 1, min(h, int(round(max(y0, y1)))))
    return rgb[iy0:iy1, ix0:ix1]


def deskew_rgb(rgb: np.ndarray) -> tuple[np.ndarray, float]:
    """Estimate small skew angle (within +/-12 deg) and rotate to level lines."""
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    edges = cv2.Canny(blur, 40, 140)
    lines = cv2.HoughLinesP(edges, 1, np.pi / 360, threshold=80, minLineLength=max(40, gray.shape[1] // 8), maxLineGap=15)
    if lines is None:
        return rgb, 0.0
    angles = []
    for line in lines[:, 0]:
        x1, y1, x2, y2 = line
        if x2 == x1:
            continue
        ang = np.degrees(np.arctan2(y2 - y1, x2 - x1))
        if -12.0 <= ang <= 12.0:
            angles.append(ang)
    if not angles:
        return rgb, 0.0
    angle = float(np.median(angles))
    if abs(angle) < 0.25:
        return rgb, 0.0
    h, w = rgb.shape[:2]
    mat = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), angle, 1.0)
    rotated = cv2.warpAffine(rgb, mat, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    return rotated, angle


def stretch_percentiles(gray: np.ndarray, low: float = 0.5, high: float = 99.5) -> np.ndarray:
    lo, hi = np.percentile(gray, (low, high))
    if hi <= lo + 1e-3:
        return gray
    out = np.clip((gray.astype(np.float32) - lo) * (255.0 / (hi - lo)), 0, 255)
    return out.astype(np.uint8)


def illumination_divide(gray: np.ndarray, sigma: float = 0.0) -> np.ndarray:
    """Flatten uneven microfilm lighting, gutter shadows, and paper staining."""
    h, w = gray.shape[:2]
    if sigma <= 0:
        sigma = max(18.0, min(90.0, min(h, w) * 0.06))
    bg = cv2.GaussianBlur(gray.astype(np.float32), (0, 0), sigmaX=sigma, sigmaY=sigma)
    bg = np.maximum(bg, 1.0)
    divided = np.clip((gray.astype(np.float32) / bg) * 245.0, 0, 255).astype(np.uint8)
    return stretch_percentiles(divided, 0.5, 99.0)


def clahe_enhance(gray: np.ndarray, clip: float = 3.0) -> np.ndarray:
    flat = illumination_divide(gray)
    clahe = cv2.createCLAHE(clipLimit=clip, tileGridSize=(8, 8))
    return clahe.apply(flat)


def sauvola_enhance(gray: np.ndarray) -> np.ndarray:
    flat = illumination_divide(gray)
    h, w = flat.shape[:2]
    win = max(15, min(61, (min(h, w) // 18) | 1))
    thresh = threshold_sauvola(flat, window_size=win, k=0.22)
    # Softened binary blend preserves stroke anti-aliasing while stripping background noise
    binary = (flat > thresh).astype(np.uint8) * 255
    blended = cv2.addWeighted(flat, 0.30, binary, 0.70, 0)
    return blended


def unsharp(gray: np.ndarray, amount: float = 1.6, sigma: float = 1.5) -> np.ndarray:
    blur = cv2.GaussianBlur(gray, (0, 0), sigma)
    return cv2.addWeighted(gray, 1.0 + amount, blur, -amount, 0)


def invert_sharp(gray: np.ndarray) -> np.ndarray:
    c = clahe_enhance(gray, clip=3.2)
    inv = 255 - c
    return stretch_percentiles(unsharp(inv, amount=1.4, sigma=1.2), 1.0, 99.5)


def color_unmix_or_highpass(rgb: np.ndarray, gray: np.ndarray) -> tuple[str, np.ndarray]:
    """On color scans, separate faded ink from yellowing/bleed-through via channel/PCA unmixing."""
    chroma = np.mean(np.abs(rgb[:, :, 0].astype(np.float32) - rgb[:, :, 2].astype(np.float32)))
    if chroma < 4.5:
        # Grayscale scan: return strong high-pass sharpened strokes
        hp = unsharp(illumination_divide(gray), amount=2.4, sigma=2.0)
        return "HIGH-PASS SHARP", stretch_percentiles(hp, 0.5, 99.5)

    # Compare Blue channel, Red channel, and Lab L-channel minus b* yellowing; pick sharpest local contrast
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    l_ch, a_ch, b_ch = lab[:, :, 0], lab[:, :, 1], lab[:, :, 2]
    # Remove yellow/brown paper stain component (b* above neutral 128)
    deyellow = np.clip(l_ch - 0.55 * np.maximum(b_ch - 128.0, 0.0), 0, 255).astype(np.uint8)
    blue_flat = illumination_divide(rgb[:, :, 2])
    deyellow_flat = illumination_divide(deyellow)
    # Also compute 2nd principal component if bleed-through separates cleanly from front ink
    score_blue = float(cv2.Laplacian(blue_flat, cv2.CV_64F).var())
    score_dey = float(cv2.Laplacian(deyellow_flat, cv2.CV_64F).var())
    if score_blue > score_dey * 1.15:
        return "BLUE CH (STAIN STRIP)", stretch_percentiles(blue_flat, 0.5, 99.2)
    return "LAB DE-YELLOW", stretch_percentiles(deyellow_flat, 0.5, 99.2)


def stone_lichen_suppress(rgb: np.ndarray) -> np.ndarray:
    """Suppress green/yellow moss & lichen on weathered granite/limestone markers."""
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    l_ch, a_ch, b_ch = lab[:, :, 0], lab[:, :, 1], lab[:, :, 2]
    # Green lichen has low a*; orange/yellow lichen has high b*. Combine lightness with neutral chroma suppression.
    suppressed = np.clip(l_ch + 0.45 * np.maximum(128.0 - a_ch, 0.0) - 0.25 * np.abs(b_ch - 128.0), 0, 255).astype(np.uint8)
    clahe = cv2.createCLAHE(clipLimit=3.5, tileGridSize=(8, 8))
    return stretch_percentiles(unsharp(clahe.apply(suppressed), amount=1.6, sigma=1.4), 0.5, 99.5)


def stone_relief(gray: np.ndarray) -> np.ndarray:
    """Directional relief / emboss edge enhancement for shallow carved lettering."""
    base = clahe_enhance(gray, clip=3.0)
    gx = cv2.Sobel(base, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(base, cv2.CV_32F, 0, 1, ksize=3)
    # Directional top-left lighting relief highlights carved grooves
    relief = 128.0 + 0.65 * gx + 0.85 * gy
    relief_u8 = np.clip(relief, 0, 255).astype(np.uint8)
    return stretch_percentiles(relief_u8, 1.0, 99.0)


def make_contact_sheet(panels: list[tuple[str, np.ndarray]], max_panel_dim: int = 900) -> Image.Image:
    """Assemble labeled panels into a crisp grid optimized for vision-model reading."""
    n = len(panels)
    h0, w0 = panels[0][1].shape[:2]
    # Wide crops stack cleanly in 2 columns; tall crops look better in 3 columns
    cols = 2 if (w0 / max(1, h0) >= 1.15 or n <= 4) else 3
    rows = (n + cols - 1) // cols

    scale = min(1.0, max_panel_dim / float(max(w0, h0)))
    # Also gently upscale tiny crops (<=350px) with bicubic so text isn't microscopic
    if max(w0, h0) < 350:
        scale = min(2.5, 500.0 / float(max(w0, h0)))
    pw = max(1, int(round(w0 * scale)))
    ph = max(1, int(round(h0 * scale)))
    header = 26
    pad = 8

    canvas_w = cols * pw + (cols + 1) * pad
    canvas_h = rows * (ph + header) + (rows + 1) * pad
    canvas = Image.new("RGB", (canvas_w, canvas_h), (245, 245, 245))
    draw = ImageDraw.Draw(canvas)

    for idx, (label, img) in enumerate(panels):
        r, c = divmod(idx, cols)
        x = pad + c * (pw + pad)
        y = pad + r * (ph + header + pad)
        if img.ndim == 2:
            pil_im = Image.fromarray(img, mode="L").convert("RGB")
        else:
            pil_im = Image.fromarray(img, mode="RGB")
        if (pw, ph) != (w0, h0):
            pil_im = pil_im.resize((pw, ph), Image.Resampling.BICUBIC)
        draw.rectangle([x, y, x + pw, y + header], fill=(32, 34, 38))
        draw.text((x + 8, y + 7), label, fill=(245, 245, 245))
        canvas.paste(pil_im, (x, y + header))

    return canvas


def main() -> None:
    ap = argparse.ArgumentParser(description="Forensic non-generative enhancer for historical genealogy scans.")
    ap.add_argument("input", type=Path, help="Input image or PDF path")
    ap.add_argument("-o", "--out", type=Path, default=None, help="Output image path (never overwrites input)")
    ap.add_argument("--page", type=int, default=1, help="1-indexed PDF page number (default: 1)")
    ap.add_argument("--dpi", type=int, default=300, help="PDF render DPI (default: 300)")
    ap.add_argument("--crop", type=str, default=None, help="Crop box x0,y0,x1,y1 (normalized 0..1 or pixels)")
    ap.add_argument("--rotate", type=int, choices=[0, 90, 180, 270], default=0, help="Clockwise rotation in degrees")
    ap.add_argument("--deskew", action="store_true", help="Auto-deskew small tilt (+/-12 deg)")
    ap.add_argument("--preset", choices=["document", "stone"], default="document", help="Enhancement preset")
    ap.add_argument(
        "--mode",
        choices=["sheet", "divide", "clahe", "sauvola", "invert", "unmix", "stone-lichen", "stone-relief"],
        default="sheet",
        help="Output a multi-panel forensic sheet (default) or a single enhanced filter",
    )
    ap.add_argument("--max-panel", type=int, default=900, help="Max pixel dimension per sheet panel (default: 900)")
    args = ap.parse_args()

    src = args.input.resolve()
    if not src.exists():
        raise SystemExit(f"Input file not found: {src}")

    out = args.out.resolve() if args.out else src.with_name(f"{src.stem}.forensic.jpg")
    if out == src:
        raise SystemExit("Refusing to overwrite original archival scan; choose a distinct --out path.")
    out.parent.mkdir(parents=True, exist_ok=True)

    rgb = load_image(src, page=args.page, dpi=args.dpi)
    if args.rotate == 90:
        rgb = cv2.rotate(rgb, cv2.ROTATE_90_CLOCKWISE)
    elif args.rotate == 180:
        rgb = cv2.rotate(rgb, cv2.ROTATE_180)
    elif args.rotate == 270:
        rgb = cv2.rotate(rgb, cv2.ROTATE_90_COUNTERCLOCKWISE)

    if args.crop:
        rgb = apply_crop(rgb, args.crop)

    deskew_angle = 0.0
    if args.deskew:
        rgb, deskew_angle = deskew_rgb(rgb)

    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)

    if args.mode != "sheet":
        if args.mode == "divide":
            result = illumination_divide(gray)
        elif args.mode == "clahe":
            result = clahe_enhance(gray)
        elif args.mode == "sauvola":
            result = sauvola_enhance(gray)
        elif args.mode == "invert":
            result = invert_sharp(gray)
        elif args.mode == "unmix":
            _, result = color_unmix_or_highpass(rgb, gray)
        elif args.mode == "stone-lichen":
            result = stone_lichen_suppress(rgb)
        elif args.mode == "stone-relief":
            result = stone_relief(gray)
        else:
            raise ValueError(args.mode)
        Image.fromarray(result, mode="L").save(out, quality=94)
        print(f"Saved {args.mode} -> {out} ({result.shape[1]}x{result.shape[0]}, deskew={deskew_angle:+.2f} deg)")
        return

    if args.preset == "stone":
        panels = [
            ("1. RAW CROP", rgb),
            ("2. CLAHE + MICRO-CONTRAST", unsharp(clahe_enhance(gray, clip=3.5), amount=1.5, sigma=1.3)),
            ("3. LICHEN / MOSS SUPPRESS", stone_lichen_suppress(rgb)),
            ("4. DIRECTIONAL RELIEF", stone_relief(gray)),
        ]
    else:
        unmix_label, unmix_img = color_unmix_or_highpass(rgb, gray)
        panels = [
            ("1. RAW CROP", rgb),
            ("2. DIVIDE (FLAT LIGHTING)", illumination_divide(gray)),
            ("3. CLAHE (LOCAL CONTRAST)", clahe_enhance(gray)),
            ("4. SAUVOLA (FADED INK)", sauvola_enhance(gray)),
            ("5. INVERT + SHARP", invert_sharp(gray)),
            (f"6. {unmix_label}", unmix_img),
        ]

    sheet = make_contact_sheet(panels, max_panel_dim=args.max_panel)
    sheet.save(out, quality=93)
    print(f"Saved {args.preset} forensic sheet ({len(panels)} panels) -> {out} ({sheet.width}x{sheet.height}, deskew={deskew_angle:+.2f} deg)")


if __name__ == "__main__":
    main()
