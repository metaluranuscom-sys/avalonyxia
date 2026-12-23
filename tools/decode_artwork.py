#!/usr/bin/env python3
"""Regenerate assets/cd_artwork/*.jpg from assets/cd_artwork.b64/*.json chunks."""
import base64, json, os, sys

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
src = os.path.join(root, "assets", "cd_artwork.b64")
dst = os.path.join(root, "assets", "cd_artwork")
os.makedirs(dst, exist_ok=True)
count = 0
for name in sorted(os.listdir(src)):
    if not name.endswith(".json"):
        continue
    with open(os.path.join(src, name), encoding="utf-8") as f:
        chunk = json.load(f)
    for filename, b64 in chunk.items():
        with open(os.path.join(dst, filename), "wb") as out:
            out.write(base64.b64decode(b64))
        count += 1
print(f"decoded {count} jackets into {dst}")
