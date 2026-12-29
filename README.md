# Folio — offline EPUB reader

Folio is an EPUB reader that runs entirely in the browser. You host it as a plain static website. After the first visit it works with no network connection, and the books people add never leave their device.

**Open Folio:** https://natravous.github.io/folio.io/ (you can also download the single-file version: [folio.html](https://natravous.github.io/folio.io/dist/folio.html)).

## Features

- **Works offline.** A service worker precaches the app, and books are stored in IndexedDB. People can also install it as an app (PWA).
- **No dependencies and no build step.** It's plain HTML, CSS and ES modules. ZIP decompression uses the browser's built-in `DecompressionStream`.
- **Library:** add books by drag-and-drop or the file picker. It shows covers, remembers your reading position and progress, and detects duplicate files. You can pick up your current book from the top of the page, search by title or author, sort, and show only unread or finished books.
- **Reader:**
  - Paginated mode (two columns on wide screens) or continuous scroll mode
  - Table of contents (EPUB 3 nav or EPUB 2 NCX) that highlights the current chapter
  - Bookmarks: save a page with the top-bar button or `B`, and find it again under Contents → Bookmarks, even after changing the text size
  - Page numbers, and how many pages are left in the current chapter (paginated mode); the contents and bookmarks show page numbers too
  - Progress slider for jumping anywhere in the book
  - Internal links and footnotes work; external links open in a new tab
- **Display settings:** Grey (the default), Auto, Light, Sepia or Dark theme; Normal (book-shaped) or Wide page width; text size; font; line spacing; margins; justified text.
- **Navigation:** arrow keys, PageUp/PageDown, Space, mouse wheel, clicking the empty area to the left or right of the page, swiping, `T` to open the contents, or `B` to bookmark the page.
- **Phones:** the page fills the screen. Swipe to turn pages, and tap the page (or the line under it) to show or hide the controls. Contents, bookmarks and display settings open as bottom sheets. Wide tables or boxes are squeezed to fit the screen. Settings that only matter on wide screens are hidden.
- **Safe rendering:** scripts inside books are removed, and each chapter is shown in a sandboxed iframe that cannot run scripts.

## Running locally

### Option A: single file, no server

`dist/folio.html` is the whole app in one file. Double-click it to open it in your browser, or copy it to a USB stick or another computer. Chrome and Edge also save your library and reading position.

After changing the source, rebuild it:

```bash
node tools/build-single.mjs
```

The single file doesn't install as an app and doesn't need a service worker, because a file on disk is already offline. If a browser won't let a page opened from disk store data, Folio still opens books but warns that they'll be gone when you close the tab.

### Option B: serve the folder

The multi-file version uses ES modules and a service worker. Browsers block both for pages opened from disk, so serve the folder over HTTP:

```bash
npx serve .
```

```bash
python -m http.server 8000
```

Then open the URL it prints (for example http://localhost:8000).

## Deploying

Upload the folder to any static host, such as GitHub Pages (see below), Netlify, Cloudflare Pages, or S3. Offline support needs **HTTPS**; `localhost` is the only exception. All paths are relative, so the app works from a subfolder too, for example `https://example.com/reader/`.

When you change any app file, bump `VERSION` in [sw.js](sw.js). Returning visitors then get the new version on their next visit.

### GitHub Pages

This repo deploys straight from the `main` branch, and there's no build step. The `.nojekyll` file tells GitHub to serve the files as they are.

1. On GitHub, go to **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to *Deploy from a branch*, choose `main` and `/ (root)`, then click **Save**.
3. After about a minute the site is live at `https://<user>.github.io/<repo>/`.

GitHub Pages on a free account only publishes public repositories.

## Project layout

| File | Purpose |
| --- | --- |
| `index.html` | App shell (library and reader views) |
| `css/style.css` | UI styles and themes |
| `js/app.js` | Library, routing, settings, panels and keyboard handling |
| `js/reader.js` | Chapter rendering, pagination and scroll mode |
| `js/epub.js` | EPUB parsing (container, OPF, spine, TOC, cover) and resource rewriting |
| `js/zip.js` | Minimal ZIP reader |
| `js/db.js` | IndexedDB storage |
| `fonts/` | Inter (interface) and Literata (generated covers), SIL Open Font License |
| `sw.js` | Service worker for offline use |
| `manifest.webmanifest` | PWA manifest, including the `.epub` file handler |
| `tools/build-single.mjs` | Builds `dist/folio.html`, the single-file version |

## Limitations

- Fixed-layout EPUBs (comics, picture books) and vertical writing modes are shown as reflowable text.
- DRM-protected EPUBs can't be opened.
- Fonts obfuscated with the IDPF scheme fall back to the reader's fonts.
- It needs a modern browser: Chrome/Edge 103+, Firefox 113+ or Safari 16.4+.
