# ASCIIfier

Convert images, GIFs and MP4 videos into ASCII art — **100% client-side** (your files never leave the browser).

**Live:** https://www.asciifier.com

## Structure
- `index.html` — markup + inline CSS (no external stylesheet).
- `app.js` — the app, an ES module.
- `vendor/` — self-hosted JS dependencies (see below).
- `favicon.svg`, `icon-192.png`, `icon-512.png`, `og-image.png`, `manifest.json` — icons / PWA / social card.

## Dependencies — self-hosted (no CDN)
`app.js` uses three small ES modules, **vendored locally** in `vendor/` instead of loaded from a CDN. This keeps the app fully first-party (no runtime requests to esm.sh/unpkg — reinforcing the "your files never leave your device" promise) and removes any dependency on CDN uptime or version drift:

- `vendor/gifuct-js.js` — GIF decoding ([gifuct-js](https://github.com/matt-way/gifuct-js) 2.1.2, MIT)
- `vendor/gifenc.js` — GIF encoding ([gifenc](https://github.com/mattdesl/gifenc) 1.0.3, MIT)
- `vendor/webm-muxer.js` — WebM video output ([webm-muxer](https://github.com/Vanilagy/webm-muxer) 5.1.4, MIT)

WebM export also uses the browser's native WebCodecs `VideoEncoder` (the libraries above only handle the GIF/container side), which browsers expose **only in a secure context** — so WebM works over HTTPS or `http://localhost`, but not over a plain-HTTP LAN address.

To update a library, refetch the bundled module and replace the file (esm.sh: `https://esm.sh/<pkg>@<ver>/es2022/<pkg>.bundle.mjs`; gifenc: `https://unpkg.com/gifenc@<ver>/dist/gifenc.esm.js`), keeping the named exports `app.js` imports.

## Deployment
Hosted on **Cloudflare Pages**, connected to this GitHub repo — **every push to `main` auto-deploys**. The site is fully static (no build step), so the Pages project uses **build command: none** and **output directory: `/`** (repo root). Migrated from S3 static hosting.

## License
The source code is released under the [MIT License](LICENSE) — free to use. The bundled libraries in `vendor/` are MIT-licensed by their respective authors.
