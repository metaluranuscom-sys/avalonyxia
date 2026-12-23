#!/usr/bin/env python3
"""Build dist/ for Cloudflare Pages.

Decodes assets/cd_artwork.b64/*.json chunks into
dist/assets/cd_artwork/*.jpg and copies index.html to dist/index.html.
index.html references jackets as "assets/cd_artwork/<file>", so the
dist tree mirrors that path.
"""
import base64
import json
import os
import shutil
import sys

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
src = os.path.join(root, "assets", "cd_artwork.b64")
dist = os.path.join(root, "dist")
dst = os.path.join(dist, "assets", "cd_artwork")

if os.path.isdir(dist):
    shutil.rmtree(dist)
os.makedirs(dst)

count = 0
for name in sorted(os.listdir(src)):
    if not name.endswith(".json"):
        continue
    with open(os.path.join(src, name), encoding="utf-8") as f:
        chunk = json.load(f)
    for filename, b64 in chunk.items():
        if os.path.basename(filename) != filename:
            sys.exit(f"unsafe filename in {name}: {filename}")
        with open(os.path.join(dst, filename), "wb") as out:
            out.write(base64.b64decode(b64))
        count += 1

shutil.copyfile(os.path.join(root, "index.html"),
                os.path.join(dist, "index.html"))
print(f"built dist/: index.html + {count} jackets in assets/cd_artwork/")
