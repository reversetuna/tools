# Tools

Small web tools, published at https://tools.reversetuna.com.

Everything here is a static page that runs in the browser. There is no server and no build step. GitHub Pages serves the repo as it is.

The one exception is `cad-viewer/`. Its TypeScript source is kept elsewhere and only the finished build is copied here, so don't edit those files by hand.

## Layout

- `index.html` is the homepage. It lists every entry in `registry.js`.
- `registry.js` holds the site title and the list of tools.
- `assets/` holds the shared styles, the homepage script, and the font.
- `template/` is a starting page to copy.
- Every other folder is one tool.

## Adding a Tool

1. Copy `template/` to a new folder with a short lowercase name, for example `qr-maker/`.
2. Build the tool inside that folder. It must work as a standalone static page. Keep its files inside its own folder and load them with relative paths.
3. Keep the "Back to all" link at the top of the page.
4. Add one entry to `ENTRIES` in `registry.js` so the tool shows up on the homepage.

## Rules

- No server component, no accounts, no tracking.
- Relative links only, so the site works on the custom domain and on the github.io address.
- Third party libraries are copied into the tool's folder or loaded from a pinned CDN URL.
