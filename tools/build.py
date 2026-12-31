#!/usr/bin/env python3
"""Build dist/ for the AvalonyxiA Worker (run by wrangler: build.command).

  index.html                      -> dist/index.html
  assets/cd_artwork.b64/*.json    -> dist/assets/cd_artwork/*.jpg
      Each chunk file maps jacket filename -> base64 string. Tolerant of
      shape variants: {"name.jpg": "<b64>"}, {"files": {...}},
      [["name.jpg", "<b64>"], ...], [{"name": ..., "data": "<b64>"}],
      and values wrapped as {"data": "<b64>"} / {"base64": "<b64>"}.
      Data-URL prefixes and whitespace in the base64 are stripped.
  assets/seed/chunk-*.json        -> dist/data/seed.json
      Plain-text chunks of one JSON document, concatenated in filename
      order (see tools_make_seed.py / worker self-seed).
  admin/index.html                -> dist/admin/index.html

dist/ is recreated from scratch on every build.
"""
import base64
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"


def jacket_entries(obj):
    """Yield (filename, base64_string) from any tolerated chunk shape."""
    if isinstance(obj, dict):
        if isinstance(obj.get("files"), dict):
            obj = obj["files"]
        for name, value in obj.items():
            if isinstance(value, dict):
                value = value.get("data") or value.get("base64") or value.get("content")
            if isinstance(value, str):
                yield name, value
    elif isinstance(obj, list):
        for item in obj:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                yield item[0], item[1]
            elif isinstance(item, dict):
                name = item.get("name") or item.get("filename") or item.get("file")
                value = item.get("data") or item.get("base64") or item.get("content")
                if name and isinstance(value, str):
                    yield name, value


def decode_b64(text):
    text = text.strip()
    if text.startswith("data:") and "," in text:
        text = text.split(",", 1)[1]
    text = "".join(text.split())
    # Tolerate missing padding.
    text += "=" * (-len(text) % 4)
    return base64.b64decode(text, validate=False)


def build_jackets():
    src_dir = ROOT / "assets" / "cd_artwork.b64"
    out_dir = DIST / "assets" / "cd_artwork"
    out_dir.mkdir(parents=True, exist_ok=True)
    count = 0
    if not src_dir.is_dir():
        print(f"WARN: {src_dir} not found, no jackets decoded")
        return count
    for chunk in sorted(src_dir.glob("*.json")):
        obj = json.loads(chunk.read_text(encoding="utf-8"))
        for name, b64 in jacket_entries(obj):
            filename = Path(str(name)).name  # never allow path traversal
            if not filename:
                continue
            if "." not in filename:
                filename += ".jpg"
            (out_dir / filename).write_bytes(decode_b64(b64))
            count += 1
    print(f"jackets: {count} files -> dist/assets/cd_artwork/")
    return count


def build_seed():
    src_dir = ROOT / "assets" / "seed"
    chunks = sorted(src_dir.glob("chunk-*.json")) if src_dir.is_dir() else []
    if not chunks:
        print("WARN: no assets/seed/chunk-*.json, dist/data/seed.json not written")
        return
    text = "".join(c.read_text(encoding="utf-8") for c in chunks)
    data = json.loads(text)  # fail the build rather than ship a broken seed
    reviews = data.get("reviews") if isinstance(data, dict) else data
    out = DIST / "data" / "seed.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print(f"seed: {len(chunks)} chunks, {len(reviews)} reviews -> dist/data/seed.json")


def main():
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir(parents=True)

    index = ROOT / "index.html"
    if not index.is_file():
        print("ERROR: index.html not found at repo root", file=sys.stderr)
        return 1
    shutil.copyfile(index, DIST / "index.html")
    print("index.html -> dist/index.html")

    for name in ["favicon.ico","favicon-16.png","favicon-32.png","apple-touch-icon.png"]:
        src = ROOT / name
        if src.is_file():
            shutil.copyfile(src, DIST / name)
            print(name + " -> dist/" + name)
    mural = ROOT / "assets" / "hero-paradise-lost-mural.webp"
    if mural.is_file():
        (DIST / "assets").mkdir(parents=True, exist_ok=True)
        shutil.copyfile(mural, DIST / "assets" / mural.name)
        print("hero mural -> dist/assets/" + mural.name)
    for name in ["hero-20261231.webp", "hero-brynhildr-wide-20261231.webp", "hero-lucifer-armageddon-20261231.webp"]:
        src = ROOT / "assets" / name
        if src.is_file():
            (DIST / "assets").mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, DIST / "assets" / name)
            print(name + " -> dist/assets/" + name)
        else:
            print(f"WARN: assets/{name} not found, hero image missing")
    (DIST / "_headers").write_text(
        "/assets/hero-20261231.webp\n"
        "  Cache-Control: public, max-age=31536000, immutable\n"
        "/assets/hero-brynhildr-wide-20261231.webp\n"
        "  Cache-Control: public, max-age=31536000, immutable\n"
        "/assets/hero-lucifer-armageddon-20261231.webp\n"
        "  Cache-Control: public, max-age=31536000, immutable\n",
        encoding="utf-8",
    )
    print("_headers -> dist/_headers (hero cache)")
    build_jackets()
    build_seed()

    admin = ROOT / "admin" / "index.html"
    if admin.is_file():
        (DIST / "admin").mkdir(parents=True, exist_ok=True)
        shutil.copyfile(admin, DIST / "admin" / "index.html")
        print("admin/index.html -> dist/admin/index.html")
    else:
        print("WARN: admin/index.html not found, admin UI not built")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
