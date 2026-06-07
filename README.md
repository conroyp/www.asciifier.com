# www.asciifier.com

**ASCIIfier** — convert images, GIFs and MP4 videos into ASCII art, **100% client-side** (files never leave the browser). Static site hosted on Cloudflare Pages.

## Structure
- `index.html` — markup + inline CSS (no external stylesheet).
- `app.js` — the app, an ES module.
- `vendor/` — self-hosted JS dependencies (see below).
- `favicon.svg`, `icon-192.png`, `icon-512.png`, `og-image.png`, `manifest.json` — icons / PWA / social card.

## Dependencies — self-hosted (no CDN)

`app.js` uses three small ES modules, **vendored locally** in `vendor/` instead of loaded from a CDN. This keeps the app fully first-party — no runtime requests to esm.sh/unpkg, which reinforces the "your files never leave your device" promise — and removes any dependency on CDN uptime or version drift:

- `vendor/gifuct-js.js` — GIF decoding (gifuct-js 2.1.2)
- `vendor/gifenc.js` — GIF encoding (gifenc 1.0.3)
- `vendor/webm-muxer.js` — WebM video output (webm-muxer 5.1.4)

To update one, refetch the bundled module and replace the file, keeping the named exports `app.js` imports. The esm.sh ones come from `https://esm.sh/<pkg>@<ver>/es2022/<pkg>.bundle.mjs` (deps inlined); gifenc is `https://unpkg.com/gifenc@<ver>/dist/gifenc.esm.js`.

## Deployment

Hosted on **Cloudflare Pages**, connected to this GitHub repo: **every push to `main` auto-deploys** — no manual step. The site is fully static (no build), so the Pages project is configured with **build command: none** and **output directory: `/`** (repo root).

Custom domain: **asciifier.com**. Migrated here from S3 static hosting.
