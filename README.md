# AvalonyxiA

Slave to the Rapture of Heavy Metal

Hard rock / heavy metal disc review archive (979 reviews), revived from the
original WordPress site at nyx.metaluranus.com.

## Structure

- `index.html` — the whole site (single-file static app; review data embedded)
- `assets/cd_artwork/` — album jackets referenced by `index.html`
- `assets/cd_artwork.b64/` — the same jackets base64-encoded in text chunks,
  because they were uploaded through a text-only channel.
  Run `python3 tools/decode_artwork.py` to regenerate `assets/cd_artwork/`
  from the chunks (not needed if the jpg files are already present).

## Deploy

Cloudflare Pages, Git integration (push to `main` auto-deploys):

- Build command: `python3 tools/build.py`
- Build output directory: `dist`

`tools/build.py` decodes the base64 jacket chunks into
`dist/assets/cd_artwork/` and copies `index.html` to `dist/index.html`.
