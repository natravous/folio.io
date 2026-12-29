// Renders one spine item at a time inside a sandboxed iframe. Paginated mode
// lays the chapter out in CSS columns and scrolls horizontally page by page;
// scrolled mode lets the chapter flow vertically.

import { isExternal, resolveHref } from './epub.js';

const THEMES = {
  light: { bg: '#ffffff', fg: '#1d1d1f', link: '#0b57d0', force: false },
  sepia: { bg: '#f6efe1', fg: '#4b3b2a', link: '#8a4b14', force: true },
  grey: { bg: '#3a3b3f', fg: '#ecebe7', link: '#a8c7fa', force: true },
  dark: { bg: '#16171a', fg: '#d7d5d0', link: '#8ab4f8', force: true },
};

const FONTS = {
  serif: 'Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, "Times New Roman", serif',
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  dyslexic: '"Comic Sans MS", "Comic Neue", Verdana, sans-serif',
};

// "rgb(1, 2, 3)" / "rgba(1, 2, 3, 0.5)" -> [r, g, b, a]; null for other formats.
function parseColor(value) {
  if (value.startsWith('#')) {
    const n = parseInt(value.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const m = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
  if (!m) return null;
  let a = m[4] == null ? 1 : parseFloat(m[4]);
  if (m[4] && m[4].endsWith('%')) a /= 100;
  return [+m[1], +m[2], +m[3], a];
}

// Composite a (possibly translucent) colour over an opaque one.
function blend([r, g, b, a], [br, bg, bb]) {
  return [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1];
}

// WCAG contrast ratio between two opaque colours.
function contrast(c1, c2) {
  const lum = ([r, g, b]) => {
    const ch = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const [hi, lo] = [lum(c1), lum(c2)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Browsers ignore max-width on tables, so a table wider than the text column
// (common in textbooks) spills onto the neighbouring page or off a phone screen.
// Squeeze those tables to the column width; cell text wraps to fit.
function fitWideTables(doc) {
  const body = doc.body;
  if (!body) return;
  const cs = doc.defaultView.getComputedStyle(body);
  const columns = parseInt(cs.columnCount, 10) || 1;
  const gap = parseFloat(cs.columnGap) || 0;
  const inner = body.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const columnWidth = (inner - gap * (columns - 1)) / columns;
  for (const table of doc.querySelectorAll('table')) {
    if (table.dataset.folioFit) continue;
    // offsetWidth, not getBoundingClientRect: a table split across pages reports
    // a box spanning both columns, which would look "too wide" when it is not.
    // Count the table's side margins too: books often indent tables, and an
    // indented full-width table still sticks out past the page.
    const ts = doc.defaultView.getComputedStyle(table);
    const outer = table.offsetWidth + parseFloat(ts.marginLeft) + parseFloat(ts.marginRight);
    if (outer > columnWidth + 1) {
      table.dataset.folioFit = '1';
      table.style.setProperty('width', '100%', 'important');
      table.style.setProperty('table-layout', 'fixed', 'important');
      table.style.setProperty('margin-left', '0', 'important');
      table.style.setProperty('margin-right', '0', 'important');
    }
  }
}

// Page cards (wide windows): each page is a sheet on a darker canvas.
const SHEET_GAP = 28; // space between two sheets
const SHEET_RATIO = 536 / 736; // width / height

// Text nodes in reading order. Bookmarks point at a character offset into this
// sequence, which stays the same whatever the text size or window size is.
function* textNodes(doc) {
  if (!doc || !doc.body) return;
  const walker = doc.createTreeWalker(doc.body, 4 /* SHOW_TEXT */);
  while (walker.nextNode()) yield walker.currentNode;
}

function charRect(node, i) {
  const range = node.ownerDocument.createRange();
  range.setStart(node, i);
  range.setEnd(node, i + 1);
  return range.getClientRects()[0] || null; // null for collapsed whitespace
}

export function resolveTheme(name) {
  if (name === 'auto') {
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return THEMES[name] ? name : 'light';
}

export class Reader {
  constructor(container, book, { settings, chapterStarts, anchors, bookmarks, onRelocate, onTap, onError }) {
    this.container = container;
    this.book = book;
    this.settings = settings;
    // Per spine item: the fragments at which a chapter starts ('' = top of file).
    this.chapterStarts = chapterStarts || book.spine.map(() => ['']);
    // Per spine item: the fragments the table of contents links to.
    this.anchors = anchors || book.spine.map(() => []);
    this.bookmarks = bookmarks || (() => []);
    this.onRelocate = onRelocate || (() => {});
    this.onTap = onTap || (() => {});
    this.onError = onError || ((e) => console.error(e));
    this.index = -1;
    this.page = 0;
    this.pages = 1; // screens in this chapter (a two-page spread is one screen)
    this.columns = 1; // single pages in this chapter
    this.fraction = 0;
    this._loadToken = 0;
    this._wheelLock = 0;
    this.pageCounts = null; // single pages per spine item for the current layout
    this.chapterMarks = null; // where chapters start within each spine item
    this.anchorPages = null; // per spine item: Map of fragment -> page
    this.markPages = null; // per spine item: Map of bookmark offset -> page
    this.textLengths = []; // characters per spine item, filled in while counting
    this._countKey = null;
    this._countToken = 0;
    this._counter = null;

    // Sheets drawn behind the (transparent) book frame.
    this._sheets = document.createElement('div');
    this._sheets.className = 'sheets';
    this._sheets.setAttribute('aria-hidden', 'true');
    container.appendChild(this._sheets);

    this.iframe = document.createElement('iframe');
    this.iframe.className = 'reader-frame';
    this.iframe.title = 'Book content';
    // No allow-scripts: book scripts never execute. Same origin lets us style the page.
    this.iframe.setAttribute('sandbox', 'allow-same-origin');
    container.appendChild(this.iframe);

    this._onKey = this._onKey.bind(this);
    this._resizeObserver = new ResizeObserver(() => {
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => this._relayout(), 120);
    });
    this._resizeObserver.observe(container);

    // Only clicks in the empty area outside the page turn it: left of the page
    // goes back, right goes forward. Both press and release must land there,
    // so a text selection that ends outside the page never counts.
    this._onGutterDown = (e) => { this._gutterPress = e.target === container; };
    this._onGutterClick = (e) => {
      const pressed = this._gutterPress;
      this._gutterPress = false;
      if (!pressed || e.target !== container || !this.paginated) return;
      const page = this.iframe.getBoundingClientRect();
      if (e.clientX < page.left) this.prev();
      else if (e.clientX > page.right) this.next();
    };
    container.addEventListener('pointerdown', this._onGutterDown);
    container.addEventListener('click', this._onGutterClick);
  }

  get paginated() {
    return this.settings.flow !== 'scrolled';
  }

  get doc() {
    return this.iframe.contentDocument;
  }

  get win() {
    return this.iframe.contentWindow;
  }

  // location: { index, fraction, offset } or { path, fragment }
  async display(location = {}) {
    let { index, fraction = 0, fragment = '', offset = null } = location;
    if (location.path != null) {
      index = this.book.spineIndexOf(location.path);
      if (index < 0) return;
    }
    index = Math.min(Math.max(index || 0, 0), this.book.spine.length - 1);

    if (index === this.index && this.doc && this.doc.body) {
      this._goTo({ fraction, fragment, offset, atEnd: location.atEnd });
      return;
    }
    await this._load(index, { fraction, fragment, offset, atEnd: location.atEnd });
  }

  async _load(index, position) {
    const token = ++this._loadToken;
    this._loading = true;
    try {
      await this._loadInner(index, position, token);
    } finally {
      if (token === this._loadToken) this._loading = false;
    }
  }

  async _loadInner(index, position, token) {
    this.iframe.style.visibility = 'hidden';
    let html;
    try {
      html = await this.book.chapterHtml(index);
    } catch (err) {
      if (token === this._loadToken) this.iframe.style.visibility = 'visible';
      this.onError(err);
      return;
    }
    if (token !== this._loadToken) return;

    await new Promise((resolve) => {
      this.iframe.onload = resolve;
      this.iframe.srcdoc = html;
    });
    if (token !== this._loadToken) return;

    this.index = index;
    this._flow = this.settings.flow;
    this._setupDocument();
    try { await this.doc.fonts.ready; } catch { /* not supported */ }
    if (token !== this._loadToken) return;
    this._layout();
    this._goTo(position);
    this.iframe.style.visibility = 'visible';
  }

  _setupDocument() {
    const doc = this.doc;
    if (!doc || !doc.documentElement) return;
    const head = doc.head || doc.getElementsByTagName('head')[0] || doc.documentElement;
    this._contrastTheme = null;
    this._style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
    head.appendChild(this._style);

    doc.addEventListener('keydown', this._onKey);
    doc.addEventListener('click', (e) => this._onClick(e));
    doc.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });
    doc.addEventListener('touchstart', (e) => {
      const t = e.changedTouches[0];
      this._touch = { x: t.clientX, y: t.clientY, time: Date.now() };
    }, { passive: true });
    doc.addEventListener('touchend', (e) => this._onTouchEnd(e), { passive: true });
    this.win.addEventListener('scroll', () => this._onScroll());
    // Images can finish decoding late; re-measure so the page count stays right.
    for (const img of doc.querySelectorAll('img, image')) {
      img.addEventListener('load', () => this._relayout(), { once: true });
    }
  }

  _css() {
    const s = this.settings;
    const theme = THEMES[resolveTheme(s.theme)];
    const W = this._width;
    const H = this._height;
    const M = this._margin;
    const top = this._padTop;
    const bottom = this._padBottom;
    const fontFamily = FONTS[s.fontFamily];
    const lines = [];

    lines.push(`html { font-size: ${s.fontSize}% !important; -webkit-text-size-adjust: none; text-size-adjust: none; }`);
    lines.push(`html, body { background: ${this._cards ? 'transparent' : theme.bg} !important; color: ${theme.fg} !important; }`);
    // Browsers only let a frame be see-through if its colour scheme matches the
    // frame element's (see .reader-frame).
    lines.push('html { color-scheme: light !important; }');
    lines.push(`a, a * { color: ${theme.link} !important; }`);
    if (theme.force) {
      lines.push('body *:not(a) { color: inherit !important; background-color: transparent !important; }');
    }
    if (fontFamily) {
      lines.push(`body { font-family: ${fontFamily} !important; }`);
      lines.push('body *:not(pre):not(code):not(kbd):not(samp):not(tt) { font-family: inherit !important; }');
    }
    if (s.lineHeight !== 'publisher') {
      lines.push(`body, body p, body div, body li, body blockquote, body dd { line-height: ${s.lineHeight} !important; }`);
    }
    if (s.justify) {
      lines.push('body p { text-align: justify !important; hyphens: auto; -webkit-hyphens: auto; }');
    }
    lines.push('::selection { background: rgba(255, 196, 0, 0.45); }');
    // Nothing may be wider than the page. Wide tables, fixed-width boxes and
    // long words otherwise spill into the neighbouring page in paginated mode
    // (or off-screen on phones).
    lines.push('body { overflow-wrap: break-word; }');
    lines.push('body * { max-width: 100% !important; box-sizing: border-box !important; }');
    lines.push('table { table-layout: auto !important; height: auto !important; }');
    lines.push('td, th { overflow-wrap: anywhere !important; hyphens: auto; -webkit-hyphens: auto; }');
    lines.push('pre { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }');

    if (this.paginated) {
      const cols = this._cols;
      lines.push(`html { width: ${W}px !important; height: ${H}px !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; max-width: none !important; }`);
      lines.push(`body { box-sizing: border-box !important; width: auto !important; max-width: none !important; height: ${H}px !important;
        min-height: 0 !important; margin: 0 ${M}px !important; padding: ${top}px 0 ${bottom}px !important; overflow: visible !important;
        column-count: ${cols} !important; column-gap: ${2 * M}px !important; column-fill: auto !important; column-width: auto !important; }`);
      lines.push(`img, svg, video, image { max-width: 100% !important; max-height: ${H - top - bottom}px !important; object-fit: contain; box-sizing: border-box; break-inside: avoid; }`);
      lines.push('h1, h2, h3, h4, h5, h6 { break-after: avoid; break-inside: avoid; }');
      lines.push('p, li, blockquote { orphans: 2; widows: 2; }');
    } else {
      lines.push('html { overflow-x: hidden !important; overflow-y: auto !important; height: auto !important; }');
      lines.push(`body { box-sizing: border-box !important; max-width: ${s.pageWidth === 'wide' ? 'none' : '46em'} !important; margin: 0 auto !important; padding: ${top}px ${M}px ${Math.max(40, bottom * 2)}px !important; }`);
      lines.push('img, svg, video { max-width: 100% !important; height: auto; }');
    }
    return lines.join('\n');
  }

  _measure() {
    const rect = this.container.getBoundingClientRect();
    const available = Math.max(200, Math.floor(rect.width));
    const H = Math.max(200, Math.floor(rect.height));
    const scale = { narrow: 0.6, normal: 1, wide: 1.6 }[this.settings.margins] || 1;
    const wide = this.settings.pageWidth === 'wide';

    // Card pages need room around them; phones keep the full-bleed page.
    this._cards = this.paginated && H >= 500 && matchMedia('(min-width: 700px)').matches;
    const inset = H >= 640 ? 28 : 14; // canvas above and below a sheet

    if (this._cards) {
      // Each page takes one slot: the sheet plus half a gap on either side.
      this._cols = this.settings.spread !== 'single' && available >= 1000 ? 2 : 1;
      const slot = wide
        ? available / this._cols
        : Math.min(available / this._cols, Math.max(320, (H - 2 * inset) * SHEET_RATIO + SHEET_GAP), 760);
      this._width = Math.floor(slot * this._cols);
      const pad = Math.min(72, Math.max(28, (slot - SHEET_GAP) * 0.0896));
      this._margin = Math.round(SHEET_GAP / 2 + pad * scale);
    } else if (this.paginated) {
      this._cols = this.settings.spread !== 'single' && available >= 1000 ? 2 : 1;
      // Normal: each page keeps a book-like 3:4 shape (capped for line length)
      // and the spread is centred. Wide: pages share all available width.
      const pageW = wide
        ? available / this._cols
        : Math.min(available / this._cols, Math.max(320, H * 0.75), 760);
      this._width = Math.floor(pageW * this._cols);
      this._margin = Math.round((pageW < 500 ? 24 : Math.min(64, Math.max(28, pageW * 0.07))) * scale);
    } else {
      this._cols = 1;
      this._width = available;
      this._margin = Math.round((available < 600 ? 24 : Math.min(72, Math.max(32, available * 0.05))) * scale);
    }
    this._height = H;
    if (this._cards) {
      this._padTop = this._padBottom = inset === 28 ? 76 : 42; // 48 / 28 inside the sheet
    } else if (matchMedia('(max-width: 699px)').matches) {
      // Text starts below where the top bar appears, so showing it hides nothing.
      // The strip under the page provides the space at the bottom.
      this._padTop = H < 500 ? 40 : 80;
      this._padBottom = 0;
    } else {
      this._padTop = this._padBottom = H < 500 ? 20 : 40;
    }
    this._layoutSheets(inset);
    // Lets the page-turn buttons fill the space beside the page.
    this.container.parentElement.style.setProperty('--spread-width', `${this._width}px`);
    this.iframe.style.width = `${this._width}px`;
    this.iframe.style.height = `${H}px`;
  }

  _layoutSheets(inset) {
    this._sheets.hidden = !this._cards;
    if (!this._cards) return;
    this._sheets.style.width = `${this._width}px`;
    this._sheets.style.setProperty('--sheet-inset', `${inset}px`);
    this._sheets.style.setProperty('--sheet-gap', `${SHEET_GAP}px`);
    if (this._sheets.children.length !== this._cols) {
      this._sheets.replaceChildren(...Array.from({ length: this._cols }, () => {
        const sheet = document.createElement('div');
        sheet.className = 'sheet';
        return sheet;
      }));
    }
  }

  _layout() {
    if (!this.doc || !this._style) return;
    this._measure();
    this._style.textContent = this._css();
    fitWideTables(this.doc);
    this._fixContrast();
    this._countPages();
    if (this.paginated) {
      const key = this._layoutKey();
      if (key !== this._countKey) {
        this._countKey = key;
        this.pageCounts = new Array(this.book.spine.length).fill(null);
        this.chapterMarks = new Array(this.book.spine.length).fill(null);
        this.anchorPages = [];
        this.markPages = [];
        this._countAllPages();
      }
      this.pageCounts[this.index] = this.columns;
      this.textLengths[this.index] = this.doc.body ? this.doc.body.textContent.length : 0;
      this.chapterMarks[this.index] = this._findChapterMarks(this.doc, this.index);
      this._recordPages(this.doc, this.index);
    } else {
      // Stop a count in progress: it would measure pages with scroll-mode styles.
      this._countToken++;
      this._countKey = null;
    }
  }

  // Everything that changes how many pages a chapter takes.
  _layoutKey() {
    const s = this.settings;
    return JSON.stringify([this._width, this._height, this._cols, this._margin, this._padTop, this._padBottom,
      s.fontSize, s.fontFamily, s.lineHeight, s.justify]);
  }

  // Lays out every chapter in a hidden frame with the current settings to get
  // whole-book page numbers. Restarts whenever the layout key changes.
  async _countAllPages() {
    const token = ++this._countToken;
    await new Promise((r) => setTimeout(r, 300)); // let the visible chapter render first
    if (token !== this._countToken) return;

    if (!this._counter) {
      this._counter = document.createElement('iframe');
      this._counter.setAttribute('sandbox', 'allow-same-origin');
      this._counter.setAttribute('aria-hidden', 'true');
      this._counter.tabIndex = -1;
      this._counter.style.cssText = 'position:absolute;left:-100000px;top:0;visibility:hidden;pointer-events:none;border:0;';
      this.container.appendChild(this._counter);
    }
    const frame = this._counter;
    const W = this._width;
    const css = this._css();
    frame.style.width = `${W}px`;
    frame.style.height = `${this._height}px`;

    for (let i = 0; i < this.book.spine.length; i++) {
      if (token !== this._countToken) return;
      if (this.pageCounts[i] != null) continue;
      try {
        const html = await this.book.chapterHtml(i);
        if (token !== this._countToken) return;
        await new Promise((resolve) => {
          frame.onload = resolve;
          frame.srcdoc = html;
        });
        const doc = frame.contentDocument;
        const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
        style.textContent = css;
        (doc.head || doc.documentElement).appendChild(style);
        fitWideTables(doc);
        try { await doc.fonts.ready; } catch { /* not supported */ }
        if (token !== this._countToken) return;
        if (this.pageCounts[i] == null) {
          this.pageCounts[i] = this._measurePages(doc).columns;
          this.textLengths[i] = doc.body ? doc.body.textContent.length : 0;
          this.chapterMarks[i] = this._findChapterMarks(doc, i);
          this._recordPages(doc, i);
        }
      } catch (err) {
        console.warn('Could not count pages for chapter', i, err);
        this.pageCounts[i] = 1;
        this.chapterMarks[i] = [];
      }
    }
    frame.removeAttribute('srcdoc');
    if (token === this._countToken && this.index >= 0) this._emit();
  }

  // Themes that keep the publisher's colours (Light) can leave text unreadable,
  // e.g. white text designed for a dark page. Recolour only text whose contrast
  // against what is actually behind it is too low; other colours stay as-is.
  _fixContrast() {
    const themeName = resolveTheme(this.settings.theme);
    if (this._contrastTheme === themeName) return;
    this._contrastTheme = themeName;
    const doc = this.doc;

    for (const el of doc.querySelectorAll('[data-folio-color]')) {
      const [value, priority] = JSON.parse(el.dataset.folioColor);
      if (value) el.style.setProperty('color', value, priority); else el.style.removeProperty('color');
      delete el.dataset.folioColor;
    }
    const theme = THEMES[themeName];
    if (theme.force || !doc.body) return;

    const pageBg = parseColor(theme.bg);
    const bgCache = new Map();
    const backgroundOf = (el) => {
      if (!el || el.nodeType !== 1) return pageBg;
      if (bgCache.has(el)) return bgCache.get(el);
      const own = parseColor(this.win.getComputedStyle(el).backgroundColor);
      const under = backgroundOf(el.parentElement);
      const result = own && own[3] > 0 ? blend(own, under) : under;
      bgCache.set(el, result);
      return result;
    };

    for (const el of [doc.body, ...doc.body.querySelectorAll('*')]) {
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
      if (!hasText) continue;
      const fg = parseColor(this.win.getComputedStyle(el).color);
      if (!fg) continue;
      const bg = backgroundOf(el);
      if (contrast(blend(fg, bg), bg) >= 3) continue;
      const dark = [29, 29, 31, 1];
      const light = [255, 255, 255, 1];
      const replacement = contrast(dark, bg) >= contrast(light, bg) ? dark : light;
      el.dataset.folioColor = JSON.stringify([el.style.getPropertyValue('color'), el.style.getPropertyPriority('color')]);
      el.style.setProperty('color', `rgb(${replacement.slice(0, 3).join(',')})`, 'important');
    }
  }

  // How many screens and single pages a laid-out chapter takes. The two differ
  // in two-page spreads, where the last right-hand page can be empty.
  _measurePages(doc) {
    const el = doc.scrollingElement || doc.documentElement;
    const screens = Math.max(1, Math.ceil((el.scrollWidth - this._margin - 1) / this._width));
    if (this._cols === 1 || !doc.body) return { screens, columns: screens };
    const range = doc.createRange();
    range.selectNodeContents(doc.body);
    const right = range.getBoundingClientRect().right + doc.defaultView.scrollX;
    const used = Math.ceil((right - this._margin - 1) / (this._width / this._cols));
    return { screens, columns: Math.min(screens * this._cols, Math.max((screens - 1) * this._cols + 1, used)) };
  }

  // Pages (0-based) on which chapters start in a laid-out spine item. atTop
  // tells whether the previous chapter's text shares that page.
  _findChapterMarks(doc, index) {
    return this.chapterStarts[index].map((fragment) => {
      const el = fragment && (doc.getElementById(fragment) || doc.getElementsByName(fragment)[0]);
      const rect = el && el.getClientRects()[0];
      if (!rect) return { page: 0, atTop: true };
      return {
        page: this._pageAt(doc, rect),
        atTop: rect.top < this._padTop + this._height * 0.08,
      };
    }).sort((a, b) => a.page - b.page);
  }

  // Single page (0-based) a rectangle is on in a laid-out spine item.
  _pageAt(doc, rect) {
    return Math.max(0, Math.floor((rect.left + doc.defaultView.scrollX + 1) / (this._width / this._cols)));
  }

  // Remembers where contents entries and bookmarks are, for their page numbers.
  _recordPages(doc, index) {
    const anchors = this.anchorPages[index] = new Map();
    for (const fragment of this.anchors[index]) {
      const el = doc.getElementById(fragment) || doc.getElementsByName(fragment)[0];
      const rect = el && el.getClientRects()[0];
      if (rect) anchors.set(fragment, this._pageAt(doc, rect));
    }
    const marks = this.markPages[index] = new Map();
    for (const mark of this.bookmarks()) {
      if (mark.index !== index || mark.offset == null) continue;
      const rect = this._rectAtOffset(mark.offset, doc);
      if (rect) marks.set(mark.offset, this._pageAt(doc, rect));
    }
  }

  // Whole-book page number (from 1) of a contents entry or a bookmark; null
  // until the chapters up to it have been counted.
  bookPageOf({ index, fragment = '', offset = null, fraction = 0 }) {
    if (!this.paginated || !this.pageCounts || index < 0) return null;
    const counts = this.pageCounts.slice(0, index + 1);
    if (counts.some((c) => c == null)) return null;
    const own = counts.pop();
    const known = offset != null ? this.markPages[index]?.get(offset) : this.anchorPages[index]?.get(fragment);
    const page = known ?? Math.floor(fraction * own + 1e-6);
    return counts.reduce((a, b) => a + b, 0) + Math.min(page, own - 1) + 1;
  }

  // Last single page on screen, 0-based within the chapter file.
  _lastVisiblePage() {
    return Math.min(this.columns, (this.page + 1) * this._cols) - 1;
  }

  // Pages after the ones on screen until the next chapter starts. A chapter can
  // span several files or share one, so this follows the table of contents.
  // null while the files it needs have not been counted yet.
  _pagesLeftInChapter() {
    if (!this.paginated || !this.chapterMarks || !this.chapterMarks[this.index]) return null;
    const last = this._lastVisiblePage();
    const next = this.chapterMarks[this.index].find((m) => m.page > last);
    if (next) return next.page - last - (next.atTop ? 1 : 0);
    let left = this.columns - 1 - last;
    for (let i = this.index + 1; i < this.book.spine.length; i++) {
      const starts = this.chapterStarts[i];
      if (starts.includes('')) return left;
      if (this.pageCounts[i] == null) return null;
      const first = starts.length ? this.chapterMarks[i][0] : null;
      if (first) return left + first.page + (first.atTop ? 0 : 1);
      left += this.pageCounts[i];
    }
    return left;
  }

  _countPages() {
    const doc = this.doc;
    if (this._spacer) this._spacer.remove();
    if (!this.paginated) {
      this.pages = this.columns = 1;
      return;
    }
    const { screens, columns } = this._measurePages(doc);
    this.pages = screens;
    this.columns = columns;
    // The content can end up to one margin short of the last page's right edge,
    // and the browser then refuses to scroll all the way to that page, leaving
    // it shifted sideways. A 1px marker at the far edge makes every page fully
    // reachable.
    this._spacer = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
    this._spacer.setAttribute('aria-hidden', 'true');
    this._spacer.style.cssText = `position:absolute !important;top:0 !important;left:${this.pages * this._width - 1}px !important;width:1px !important;height:1px !important;margin:0 !important;padding:0 !important;border:0 !important;`;
    doc.documentElement.appendChild(this._spacer);
  }

  _relayout() {
    if (this.index < 0 || !this.doc || !this._style) return;
    const fraction = this.fraction;
    this._layout();
    this._goTo({ fraction });
  }

  _goTo({ fraction = 0, fragment = '', offset = null, atEnd = false } = {}) {
    const el = this.doc.scrollingElement || this.doc.documentElement;
    const target = fragment ? (this.doc.getElementById(fragment) || this.doc.getElementsByName(fragment)[0]) : null;
    const rect = offset != null ? this._rectAtOffset(offset) : target && target.getBoundingClientRect();

    if (this.paginated) {
      let page;
      if (atEnd) page = this.pages - 1;
      else if (rect) page = Math.floor((rect.left + this.win.scrollX) / this._width);
      else page = Math.floor(fraction * this.pages + 1e-6);
      this._showPage(page);
    } else {
      const max = Math.max(0, el.scrollHeight - this._height);
      let top;
      if (atEnd) top = max;
      else if (rect) top = rect.top + this.win.scrollY - 16;
      else top = fraction * max;
      this.win.scrollTo(0, Math.max(0, top));
      this._reportScroll();
    }
  }

  _showPage(page) {
    this.page = Math.min(Math.max(0, page), this.pages - 1);
    this._expectedScroll = this.page * this._width;
    this.win.scrollTo(this._expectedScroll, 0);
    this.fraction = this.pages > 1 ? this.page / this.pages : 0;
    this._emit();
  }

  _reportScroll() {
    const el = this.doc.scrollingElement || this.doc.documentElement;
    const max = Math.max(1, el.scrollHeight - this._height);
    this.fraction = Math.min(1, this.win.scrollY / max);
    this._emit();
  }

  // ---------- Bookmarks ----------

  _rectAtOffset(offset, doc = this.doc) {
    let start = 0;
    for (const node of textNodes(doc)) {
      if (offset < start + node.length) return charRect(node, offset - start);
      start += node.length;
    }
    return null;
  }

  // Describes the current page so it can be found again in any layout: the
  // position of its first character, plus a snippet to recognise it by.
  // Pages without text (a full-page picture) fall back to the fraction.
  captureBookmark() {
    if (this.index < 0 || this._loading) return null;
    const mark = { index: this.index, fraction: this.fraction, offset: null, text: '' };
    // A line counts once it starts on this page.
    const reached = (r) => (this.paginated ? r.left >= 0 : r.top >= 0);
    let start = 0;
    for (const node of textNodes(this.doc)) {
      const base = start;
      start += node.length;
      if (!node.data.trim()) continue;
      const range = this.doc.createRange();
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      if (!rects.length || !reached(rects[rects.length - 1])) continue;

      // Binary search for the first character on this page.
      let lo = 0;
      let hi = node.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        let i = mid;
        let rect = null;
        while (i <= hi && !(rect = charRect(node, i))) i++;
        if (!rect || reached(rect)) hi = mid; else lo = i + 1;
      }
      while (lo < node.length - 1 && (!node.data[lo].trim() || !charRect(node, lo))) lo++;
      const bookmark = { ...mark, offset: base + lo };
      if (!this.showsBookmark(bookmark)) break; // the text is on a later page
      bookmark.text = this._snippet(node, lo);
      if (this.paginated) this.markPages[this.index].set(bookmark.offset, this._pageAt(this.doc, charRect(node, lo)));
      return bookmark;
    }
    return mark;
  }

  // About a line of text from this position on, with paragraphs kept apart.
  _snippet(node, from) {
    const blockOf = (n) => n.parentElement.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, dt, dd, td, th, pre, div, section, body');
    let text = node.data.slice(from);
    let block = blockOf(node);
    let started = false;
    for (const next of textNodes(this.doc)) {
      if (text.length > 400) break;
      if (started) {
        text += (blockOf(next) === block ? '' : ' ') + next.data;
        block = blockOf(next);
      }
      if (next === node) started = true;
    }
    return text.replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  // True when the bookmarked spot is on screen.
  showsBookmark({ index, fraction, offset }) {
    if (index !== this.index || !this.doc || !this.doc.body) return false;
    const rect = offset != null ? this._rectAtOffset(offset) : null;
    if (this.paginated) {
      if (rect) return rect.left >= 0 && rect.left < this._width;
      return Math.floor(fraction * this.pages + 1e-6) === this.page;
    }
    if (rect) return rect.top >= 0 && rect.top < this._height;
    return Math.abs(fraction - this.fraction) < 0.01;
  }

  _emit() {
    let bookPage = null;
    let bookPages = null;
    let textLength = null;
    const last = this.paginated ? this._lastVisiblePage() : 0;
    if (this.paginated && this.pageCounts && this.pageCounts.every((c) => c != null)) {
      bookPages = this.pageCounts.reduce((a, b) => a + b, 0);
      textLength = this.textLengths.reduce((a, b) => a + b, 0);
      bookPage = this.pageCounts.slice(0, this.index).reduce((a, b) => a + b, 0) + last + 1;
    }
    this.onRelocate({
      index: this.index,
      fraction: this.fraction,
      page: last + 1,
      pages: this.columns,
      pagesLeft: this._pagesLeftInChapter(),
      bookPage,
      bookPages,
      textLength,
      atStart: this.index === 0 && this._atChapterStart(),
      atEnd: this.index === this.book.spine.length - 1 && this._atChapterEnd(),
    });
  }

  _atChapterStart() {
    return this.paginated ? this.page === 0 : this.win.scrollY <= 2;
  }

  _atChapterEnd() {
    if (this.paginated) return this.page >= this.pages - 1;
    const el = this.doc.scrollingElement || this.doc.documentElement;
    return this.win.scrollY + this._height >= el.scrollHeight - 2;
  }

  _onScroll() {
    if (this.paginated) {
      // Keep focus/selection changes from leaving the page half-scrolled.
      if (this._expectedScroll != null && Math.abs(this.win.scrollX - this._expectedScroll) > 1) {
        this.win.scrollTo(this._expectedScroll, 0);
      }
      return;
    }
    clearTimeout(this._scrollTimer);
    this._scrollTimer = setTimeout(() => this._reportScroll(), 100);
  }

  async next() {
    if (this.index < 0 || this._loading) return;
    if (this.paginated) {
      if (this.page < this.pages - 1) return this._showPage(this.page + 1);
    } else if (!this._atChapterEnd()) {
      this.win.scrollBy({ top: this._height - 48, behavior: 'smooth' });
      return;
    }
    if (this.index < this.book.spine.length - 1) await this._load(this.index + 1, { fraction: 0 });
  }

  async prev() {
    if (this.index < 0 || this._loading) return;
    if (this.paginated) {
      if (this.page > 0) return this._showPage(this.page - 1);
    } else if (!this._atChapterStart()) {
      this.win.scrollBy({ top: -(this._height - 48), behavior: 'smooth' });
      return;
    }
    if (this.index > 0) await this._load(this.index - 1, { atEnd: true });
  }

  // True when the element with this id is on the current page or an earlier one.
  fragmentReached(fragment) {
    const el = this.doc && this.doc.getElementById(fragment);
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return this.paginated ? rect.left < this._width : rect.top < this._height / 2;
  }

  goToHref(path, fragment) {
    return this.display({ path, fragment });
  }

  applySettings(settings) {
    this.settings = settings;
    if (this.index < 0) return;
    // Switching flow needs a fresh document so scroll state starts clean.
    if (this._flow !== settings.flow) return this._load(this.index, { fraction: this.fraction });
    this._relayout();
  }

  setKeyHandler(fn) {
    this._externalKey = fn;
  }

  _onKey(e) {
    if (this._externalKey) this._externalKey(e);
  }

  _onClick(e) {
    const link = e.target.closest && e.target.closest('a');
    const href = link && (link.getAttribute('href') || link.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
    if (href) {
      e.preventDefault();
      if (isExternal(href)) {
        if (/^(https?|mailto):/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
        return;
      }
      const target = resolveHref(this.book.spine[this.index].path, href);
      if (target) this.goToHref(target.path, target.fragment).catch(this.onError);
      return;
    }
    // Clicks on the page itself never turn it, so selecting text is always
    // safe. Page turns come from the area outside the page (_onGutterClick).
    const control = e.target.closest && e.target.closest('button, input, select, textarea, label, summary, audio, video');
    if (!control && this.win.getSelection().isCollapsed) this.onTap();
  }

  _onWheel(e) {
    if (!this.paginated) return;
    e.preventDefault();
    const now = Date.now();
    if (now < this._wheelLock) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 4) return;
    this._wheelLock = now + 350;
    if (delta > 0) this.next(); else this.prev();
  }

  _onTouchEnd(e) {
    if (!this.paginated || !this._touch) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - this._touch.x;
    const dy = t.clientY - this._touch.y;
    if (Date.now() - this._touch.time < 800 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (dx < 0) this.next(); else this.prev();
    }
    this._touch = null;
  }

  destroy() {
    this._loadToken++;
    this._countToken++;
    this._resizeObserver.disconnect();
    clearTimeout(this._resizeTimer);
    this.container.removeEventListener('pointerdown', this._onGutterDown);
    this.container.removeEventListener('click', this._onGutterClick);
    this.iframe.remove();
    this._sheets.remove();
    if (this._counter) this._counter.remove();
  }
}
