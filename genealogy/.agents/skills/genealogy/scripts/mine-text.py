#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "pymupdf>=1.24",
#   "rapidfuzz>=3.6",
# ]
# ///
"""Look for names in local PDFs, text files, folders, or a book on Archive.org.

Finds each term as typed, and words spelled nearly the same, which catches many
scanning mistakes. It does not match by sound, so list the spellings you want.
With --near, a page counts only when a second name turns up close to the first.

Examples:
  uv run mine-text.py book.pdf --terms "Example,Exampel" --near "Carter,Karter" --window 500
  uv run mine-text.py --ia <item-id> --terms "Example,Exampel" --near "Carter"
  uv run mine-text.py folder/ --terms "Example" --fuzzy 86
  uv run mine-text.py deeds.pdf --terms "Example" --render-dir pages/
"""

from __future__ import annotations

import argparse
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import pymupdf
from rapidfuzz import fuzz

WORD_RE = re.compile(r"[A-Za-z][A-Za-z'-]{2,}")


def fetch_ia_text(item_id: str, cache_dir: Path) -> Path:
    """Download Archive.org DjVu/OCR text for an item into local cache."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    cached = cache_dir / f"{item_id}.txt"
    if cached.exists() and cached.stat().st_size > 200:
        return cached

    meta_url = f"https://archive.org/metadata/{item_id}"
    req = urllib.request.Request(meta_url, headers={"User-Agent": "genealogy-mine-text/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            meta = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.URLError as exc:
        raise SystemExit(f"Failed to fetch Archive.org metadata for '{item_id}': {exc}") from exc

    if not meta:
        raise SystemExit(f"Archive.org has no item called '{item_id}'.")
    files = meta.get("files", [])
    candidates = [
        f["name"]
        for f in files
        if f.get("name", "").endswith("_djvu.txt") or f.get("format") in ("DjVuTXT", "Text")
    ]
    if not candidates:
        candidates = [f["name"] for f in files if f.get("name", "").lower().endswith(".txt")]
    if not candidates:
        raise SystemExit(f"No OCR .txt file found in Archive.org item '{item_id}'.")

    # Prefer *_djvu.txt
    candidates.sort(key=lambda n: (0 if n.endswith("_djvu.txt") else 1, len(n)))
    dl_url = f"https://archive.org/download/{item_id}/{urllib.parse.quote(candidates[0])}"
    dl_req = urllib.request.Request(dl_url, headers={"User-Agent": "genealogy-mine-text/1.0"})
    try:
        with urllib.request.urlopen(dl_req, timeout=60) as resp:
            data = resp.read()
    except urllib.error.URLError as exc:
        raise SystemExit(f"Failed to download '{dl_url}': {exc}") from exc

    cached.write_bytes(data)
    return cached


def iter_pages(path: Path) -> list[tuple[str, int, str]]:
    """Return list of (source_label, page_num_1idx, text)."""
    suf = path.suffix.lower()
    if suf == ".pdf":
        out: list[tuple[str, int, str]] = []
        doc = pymupdf.open(str(path))
        try:
            for idx, page in enumerate(doc, start=1):
                txt = page.get_text("text") or ""
                if txt.strip():
                    out.append((str(path), idx, txt))
        finally:
            doc.close()
        return out

    raw = path.read_text(encoding="utf-8", errors="replace")
    # Split on form feeds if present (DjVuTXT often uses \f between pages), else chunk by ~3500 chars
    if "\f" in raw:
        chunks = raw.split("\f")
        return [(str(path), i, c) for i, c in enumerate(chunks, start=1) if c.strip()]
    chunk_size = 3500
    chunks = [raw[i : i + chunk_size] for i in range(0, len(raw), chunk_size)]
    return [(str(path), i, c) for i, c in enumerate(chunks, start=1) if c.strip()]


def find_term_spans(text: str, terms: list[str], fuzzy_cutoff: int) -> list[tuple[int, int, str]]:
    """Find exact (and optional fuzzy) matches for any term in `terms`."""
    spans: list[tuple[int, int, str]] = []
    lower_terms = [t.lower() for t in terms if t.strip()]
    if not lower_terms:
        return spans

    # Fast exact/substring regex first
    exact_pat = re.compile(
        r"\b(?:" + "|".join(re.escape(t) for t in lower_terms) + r")\b",
        flags=re.IGNORECASE,
    )
    seen_pos: set[int] = set()
    for m in exact_pat.finditer(text):
        spans.append((m.start(), m.end(), m.group(0)))
        seen_pos.add(m.start())

    if fuzzy_cutoff <= 0:
        return spans

    # Fuzzy OCR pass over single words (only check words with similar length to a target term)
    single_terms = [t for t in lower_terms if " " not in t and len(t) >= 4]
    if not single_terms:
        return spans
    min_len = min(len(t) for t in single_terms) - 1
    max_len = max(len(t) for t in single_terms) + 1

    for m in WORD_RE.finditer(text):
        if m.start() in seen_pos:
            continue
        w = m.group(0)
        wl = len(w)
        if wl < min_len or wl > max_len:
            continue
        wlow = w.lower()
        for t in single_terms:
            if abs(wl - len(t)) > 1:
                continue
            if wlow[0] != t[0] and len(t) <= 5:
                # Allow common 18th-c initial swaps (C/K, F/S, P/B, D/T)
                pair = {wlow[0], t[0]}
                if pair not in ({"c", "k"}, {"f", "s"}, {"p", "b"}, {"d", "t"}, {"g", "c"}):
                    continue
            if fuzz.ratio(wlow, t) >= fuzzy_cutoff:
                spans.append((m.start(), m.end(), f"{w}~{t}"))
                seen_pos.add(m.start())
                break

    spans.sort(key=lambda s: s[0])
    return spans


def clean_snippet(text: str, start: int, end: int, pad: int = 160) -> str:
    lo = max(0, start - pad)
    hi = min(len(text), end + pad)
    snip = re.sub(r"\s+", " ", text[lo:hi]).strip()
    return ("…" if lo > 0 else "") + snip + ("…" if hi < len(text) else "")


def render_pdf_page(pdf_path: Path, page_num: int, out_dir: Path, dpi: int = 200) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{pdf_path.stem}-p{page_num:04d}.jpg"
    if not out.exists():
        doc = pymupdf.open(str(pdf_path))
        try:
            pix = doc[page_num - 1].get_pixmap(dpi=dpi, alpha=False)
            pix.save(str(out))
        finally:
            doc.close()
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description="Look for names, and names near other names, in long texts.")
    ap.add_argument("targets", nargs="*", type=Path, help="Local PDF/TXT files or directories to search")
    ap.add_argument("--ia", action="append", default=[], help="Archive.org item ID(s) to fetch OCR text and search")
    ap.add_argument("--cache-dir", type=Path, default=Path.home() / ".cache" / "genealogy-text", help="Cache dir for --ia OCR downloads")
    ap.add_argument("--terms", required=True, help="Comma-separated primary terms/variants (e.g. 'Example,Exampel')")
    ap.add_argument("--near", default="", help="Optional comma-separated co-occurring FAN-club/cluster terms")
    ap.add_argument("--window", type=int, default=500, help="Max char distance between --terms and --near (default: 500)")
    ap.add_argument("--fuzzy", type=int, default=88, help="Fuzzy OCR threshold 0-100 (0=exact only, default: 88)")
    ap.add_argument("--max-hits", type=int, default=30, help="Max hits to display (default: 30)")
    ap.add_argument("--render-dir", type=Path, default=None, help="If set, render hit PDF pages here as JPGs")
    ap.add_argument("--max-render", type=int, default=6, help="Max PDF pages to render (default: 6)")
    args = ap.parse_args()

    terms = [t.strip() for t in args.terms.split(",") if t.strip()]
    near_terms = [t.strip() for t in args.near.split(",") if t.strip()]

    files: list[Path] = []
    for t in args.targets:
        if t.is_dir():
            for ext in ("*.pdf", "*.txt", "*.md"):
                files.extend(sorted(t.rglob(ext)))
        elif t.exists():
            files.append(t)
        else:
            print(f"[warn] skipping missing path: {t}")

    for item_id in args.ia:
        files.append(fetch_ia_text(item_id, args.cache_dir))

    if not files:
        raise SystemExit("Provide at least one local file/dir or --ia <archive-org-item-id>.")

    hits = []
    pages_scanned = 0
    for fpath in files:
        for src_label, page_num, text in iter_pages(fpath):
            pages_scanned += 1
            t_spans = find_term_spans(text, terms, args.fuzzy)
            if not t_spans:
                continue

            if near_terms:
                n_spans = find_term_spans(text, near_terms, args.fuzzy)
                if not n_spans:
                    continue
                best_pair = None
                best_dist = args.window + 1
                for ts in t_spans:
                    for ns in n_spans:
                        dist = max(0, max(ts[0] - ns[1], ns[0] - ts[1]))
                        if dist < best_dist:
                            best_dist = dist
                            best_pair = (ts, ns)
                if best_pair is None:
                    continue
                ts, ns = best_pair
                lo, hi = min(ts[0], ns[0]), max(ts[1], ns[1])
                hits.append(
                    (
                        best_dist,
                        src_label,
                        page_num,
                        f"{ts[2]} <-> {ns[2]} ({best_dist}ch)",
                        clean_snippet(text, lo, hi, pad=140),
                    )
                )
            else:
                ts = t_spans[0]
                matched = ", ".join(dict.fromkeys(s[2] for s in t_spans[:5]))
                hits.append((0, src_label, page_num, matched, clean_snippet(text, ts[0], ts[1], pad=160)))

    hits.sort(key=lambda h: (h[0], h[1], h[2]))
    print(f"Scanned {pages_scanned} pages across {len(files)} file(s) -> {len(hits)} matching page(s).")
    rendered = 0
    for dist, src_label, page_num, label, snip in hits[: args.max_hits]:
        print(f"\n[{Path(src_label).name} | p.{page_num}] {label}")
        print(f"  {snip}")
        if args.render_dir and src_label.lower().endswith(".pdf") and rendered < args.max_render:
            out_img = render_pdf_page(Path(src_label), page_num, args.render_dir)
            print(f"  -> rendered: {out_img}")
            rendered += 1


if __name__ == "__main__":
    main()
