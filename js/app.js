import { Book } from './epub.js';
import { Reader, resolveTheme } from './reader.js';
import * as db from './db.js';

const $ = (id) => document.getElementById(id);

const SETTINGS_VERSION = 2;
const DEFAULT_SETTINGS = {
  version: SETTINGS_VERSION,
  theme: 'grey',
  fontSize: 100,
  fontFamily: 'publisher',
  lineHeight: 'publisher',
  margins: 'normal',
  flow: 'paginated',
  spread: 'auto',
  pageWidth: 'normal',
  justify: false,
};
// Phones: bottom sheets, and reading controls that hide while you read.
const phone = matchMedia('(max-width: 699px)');

let settings = loadSettings();
let current = null; // { id, meta, book, reader, cumulative, tocFlat, bookmarks }
const coverUrls = new Map(); // book id -> object URL
let saveTimer = null;
let warnedNotPersistent = false;

// ---------- Settings ----------

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('folio-settings') || '{}');
    // v2 made Grey the default theme: books with white or pale text were
    // unreadable on the old white default, so move Auto/Light users over once.
    if ((saved.version || 1) < 2 && (saved.theme === 'auto' || saved.theme === 'light')) saved.theme = 'grey';
    return { ...DEFAULT_SETTINGS, ...saved, version: SETTINGS_VERSION };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try { localStorage.setItem('folio-settings', JSON.stringify(settings)); } catch { /* storage unavailable */ }
}

function applyAppTheme() {
  document.documentElement.dataset.theme = resolveTheme(settings.theme);
  syncThemeColor();
}

// The browser's own bars take the colour of whatever is next to them.
function syncThemeColor() {
  const reader = $('reader-view');
  const pageOnly = phone.matches && !reader.hidden && !reader.classList.contains('controls');
  const color = getComputedStyle(document.documentElement).getPropertyValue(pageOnly ? '--bg' : '--canvas').trim();
  document.querySelector('meta[name="theme-color"]').setAttribute('content', color);
}

const SETTING_GROUPS = '.segmented[data-setting], .swatches[data-setting]';

function syncSettingsUI() {
  for (const group of document.querySelectorAll(SETTING_GROUPS)) {
    for (const btn of group.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.value === settings[group.dataset.setting]));
    }
  }
  for (const select of document.querySelectorAll('select[data-setting]')) {
    select.value = settings[select.dataset.setting];
  }
  for (const box of document.querySelectorAll('input[type="checkbox"][data-setting]')) {
    box.checked = !!settings[box.dataset.setting];
  }
  $('font-size-value').textContent = `${settings.fontSize}%`;
}

function updateSetting(key, value) {
  settings = { ...settings, [key]: value };
  saveSettings();
  syncSettingsUI();
  applyAppTheme();
  if (current) current.reader.applySettings(settings);
}

function bindSettings() {
  for (const group of document.querySelectorAll(SETTING_GROUPS)) {
    group.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-value]');
      if (btn) updateSetting(group.dataset.setting, btn.dataset.value);
    });
  }
  for (const select of document.querySelectorAll('select[data-setting]')) {
    select.addEventListener('change', () => updateSetting(select.dataset.setting, select.value));
  }
  for (const box of document.querySelectorAll('input[type="checkbox"][data-setting]')) {
    box.addEventListener('change', () => updateSetting(box.dataset.setting, box.checked));
  }
  $('font-smaller').addEventListener('click', () => updateSetting('fontSize', Math.max(60, settings.fontSize - 10)));
  $('font-larger').addEventListener('click', () => updateSetting('fontSize', Math.min(250, settings.fontSize + 10)));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (settings.theme !== 'auto') return;
    applyAppTheme();
    if (current) current.reader.applySettings(settings);
  });
}

// ---------- Toasts ----------

function toast(message, { error = false, timeout = 3500 } = {}) {
  const el = document.createElement('div');
  el.className = `toast${error ? ' error' : ''}`;
  el.textContent = message;
  $('toast-region').appendChild(el);
  setTimeout(() => el.remove(), timeout);
}

// ---------- Library ----------

// Generated covers, for books that come without one.
const COVER_COLORS = [
  ['#385c8c', '#1c2a4d'], ['#8c3b4a', '#4a1c2a'], ['#2e6e73', '#123a40'], ['#4b4b4b', '#1e1e22'],
  ['#a0672b', '#5a3313'], ['#5b4e8c', '#2b2350'], ['#4c7a3b', '#203d18'],
];

function coverColors(text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)) % 9973;
  return COVER_COLORS[h % COVER_COLORS.length];
}

const FINISHED = 0.995; // shown as 100%
let library = [];
let libraryView = 'recent'; // recent | title | author (order), unread | finished (filter)

const byText = (key) => (a, b) => {
  if (!a[key] !== !b[key]) return a[key] ? -1 : 1; // unknown goes last
  return (a[key] || '').localeCompare(b[key] || '', undefined, { numeric: true, sensitivity: 'base' });
};

function coverUrl(meta) {
  if (!coverUrls.has(meta.id)) coverUrls.set(meta.id, URL.createObjectURL(meta.cover));
  return coverUrls.get(meta.id);
}

function makeCover(meta) {
  const cover = document.createElement('div');
  cover.className = 'cover';
  if (meta.cover) {
    const img = document.createElement('img');
    img.src = coverUrl(meta);
    img.alt = '';
    cover.appendChild(img);
  } else {
    const [from, to] = coverColors(meta.title);
    const fb = document.createElement('div');
    fb.className = 'cover-fallback';
    fb.style.background = `linear-gradient(to bottom right, ${from}, ${to} 83%)`;
    const t = document.createElement('div');
    t.className = 'cf-title';
    t.textContent = meta.title;
    const a = document.createElement('div');
    a.className = 'cf-author';
    a.textContent = meta.author;
    fb.append(t, a);
    cover.appendChild(fb);
  }
  return cover;
}

function makeCard(meta) {
  const li = document.createElement('li');
  li.className = 'card';

  const open = document.createElement('button');
  open.className = 'card-open';
  open.setAttribute('aria-label', `Open ${meta.title}`);
  open.addEventListener('click', () => { location.hash = `#/book/${meta.id}`; });
  open.appendChild(makeCover(meta));

  const info = document.createElement('div');
  info.className = 'card-meta';
  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = meta.title;
  const author = document.createElement('div');
  author.className = 'card-author';
  author.textContent = meta.author || 'Unknown author';
  info.append(title, author);

  const pct = Math.round((meta.progress || 0) * 100);
  const progress = document.createElement('div');
  progress.className = 'card-progress';
  if (meta.lastOpened) {
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('span');
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    const label = document.createElement('span');
    label.textContent = `${pct}%`;
    progress.append(bar, label);
  } else {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = 'New';
    progress.appendChild(badge);
  }
  info.appendChild(progress);
  open.appendChild(info);

  const del = document.createElement('button');
  del.className = 'card-delete';
  del.title = 'Remove from library';
  del.setAttribute('aria-label', `Remove ${meta.title}`);
  del.innerHTML = '<svg class="icon"><use href="#i-trash"/></svg>';
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm(`Remove “${meta.title}” from this device?`)) return;
    await db.deleteBook(meta.id);
    renderLibrary();
  });

  li.append(open, del);
  return li;
}

// "about 1 h 40 min left", from the book's length at a typical reading speed.
function timeLeftText(meta) {
  if (!meta.textLength) return '';
  const minutes = ((1 - (meta.progress || 0)) * meta.textLength) / 1300; // ~230 words a minute
  if (minutes < 5) return 'a few minutes left';
  const total = Math.round(minutes / 5) * 5;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `about ${[h && `${h} h`, m && `${m} min`].filter(Boolean).join(' ')} left`;
}

function renderContinue(searching) {
  const meta = searching ? null : library
    .filter((b) => b.lastOpened && (b.progress || 0) < FINISHED)
    .sort((a, b) => b.lastOpened - a.lastOpened)[0];
  $('continue').hidden = !meta;
  if (!meta) return;
  const pct = Math.round((meta.progress || 0) * 100);
  $('continue-cover').replaceChildren(makeCover(meta));
  $('continue-title').textContent = meta.title;
  $('continue-author').textContent = meta.author || 'Unknown author';
  const page = meta.page ? `page ${meta.page} of ${meta.pages}` : '';
  $('continue-chapter').textContent = meta.chapter || '';
  $('continue-page').textContent = page && meta.chapter ? `${phone.matches ? ' · ' : ' — '}${page}` : page;
  $('continue-bar').style.width = `${pct}%`;
  $('continue-left').textContent = [`${pct}%`, phone.matches ? '' : timeLeftText(meta)].filter(Boolean).join(' · ');
  $('continue').onclick = () => { location.hash = `#/book/${meta.id}`; }; // includes the Resume button
}

function renderBooks() {
  const view = libraryView;
  const query = $('search').value.trim().toLowerCase();
  for (const chip of document.querySelectorAll('[data-library-view]')) {
    chip.setAttribute('aria-pressed', String(chip.dataset.libraryView === view));
  }

  const books = library
    .filter((b) => `${b.title}\n${b.author || ''}`.toLowerCase().includes(query))
    .filter((b) => view !== 'unread' || !b.lastOpened)
    .filter((b) => view !== 'finished' || (b.progress || 0) >= FINISHED)
    .sort((a, b) => (b.lastOpened || b.addedAt) - (a.lastOpened || a.addedAt));
  if (view === 'title' || view === 'author') books.sort(byText(view));

  const total = library.length;
  const noun = total === 1 ? 'book' : 'books';
  $('book-count').textContent = books.length === total ? `${total} ${noun}` : `${books.length} of ${total} ${noun}`;
  $('book-grid').replaceChildren(...books.map(makeCard));
  $('no-match').hidden = !total || books.length > 0;
  $('no-match').textContent = query
    ? `No books match “${$('search').value.trim()}”${view === 'unread' || view === 'finished' ? ` in ${view} books` : ''}.`
    : (view === 'unread' ? 'No unread books.' : 'No finished books yet.');
  renderContinue(!!query);
}

// Phones: the search field takes over the app bar.
function toggleSearch(open) {
  document.querySelector('.lib-header').classList.toggle('searching', open);
  $('btn-search').setAttribute('aria-expanded', String(open));
  $('btn-search').setAttribute('aria-label', open ? 'Close search' : 'Search library');
  if (open) {
    $('search').focus();
  } else if ($('search').value) {
    $('search').value = '';
    renderBooks();
  }
}

async function renderLibrary() {
  library = await db.listBooks();
  for (const url of coverUrls.values()) URL.revokeObjectURL(url);
  coverUrls.clear();
  $('empty-state').hidden = library.length > 0;
  $('lib-actions').hidden = $('library-heading').hidden = !library.length;
  if (!library.length) toggleSearch(false);
  renderBooks();
}

async function bookId(buffer, file) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    // crypto.subtle needs a secure context; fall back to file attributes.
    return `f-${file.size}-${file.lastModified}-${file.name}`.replace(/[^\w.-]/g, '_');
  }
}

async function importFiles(fileList) {
  const files = [...fileList].filter((f) => /\.epub$/i.test(f.name) || f.type === 'application/epub+zip');
  if (!files.length) {
    toast('Please choose .epub files.', { error: true });
    return [];
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  const added = [];
  for (const file of files) {
    try {
      const buffer = await file.arrayBuffer();
      const id = await bookId(buffer, file);
      if (await db.getBook(id)) {
        toast(`Already in your library: ${file.name}`);
        added.push(id);
        continue;
      }
      const book = await Book.open(buffer);
      const cover = await book.getCoverBlob().catch(() => null);
      await db.addBook({
        id,
        title: book.metadata.title || file.name.replace(/\.epub$/i, ''),
        author: book.metadata.creator,
        cover,
        fileName: file.name,
        size: file.size,
        addedAt: Date.now(),
        lastOpened: 0,
        location: null,
        progress: 0,
      }, new Blob([buffer], { type: 'application/epub+zip' }));
      book.destroy();
      added.push(id);
      toast(`Added “${book.metadata.title}”`);
    } catch (err) {
      console.error(err);
      toast(`Couldn't open ${file.name}: ${err.message}`, { error: true, timeout: 6000 });
    }
  }
  if (added.length && !warnedNotPersistent && !(await db.isPersistent())) {
    warnedNotPersistent = true;
    toast('This browser won’t let Folio save books here, so they’ll be gone when you close the tab. Host Folio on a website to keep a library.', { timeout: 9000 });
  }
  await renderLibrary();
  return added;
}

// ---------- Reader ----------

function flattenToc(items, book, depth = 0, out = []) {
  for (const item of items) {
    out.push({ ...item, depth, spineIndex: item.path ? book.spineIndexOf(item.path) : -1 });
    flattenToc(item.children, book, depth + 1, out);
  }
  return out;
}

// Where chapters start in each spine item, for "pages left in chapter". Entries
// nested below the first one in the same file are sections of that chapter.
function chapterStarts(tocFlat, book) {
  const starts = book.spine.map(() => []);
  const depths = [];
  for (const { spineIndex, fragment, depth } of tocFlat) {
    if (spineIndex < 0) continue;
    if (depths[spineIndex] == null) depths[spineIndex] = depth;
    if (depth <= depths[spineIndex]) starts[spineIndex].push(fragment || '');
  }
  // No usable table of contents: treat every file as a chapter.
  return starts.some((s) => s.length) ? starts : book.spine.map(() => ['']);
}

// Fragments the contents link to in each spine item, for their page numbers.
function tocAnchors(tocFlat, book) {
  const anchors = book.spine.map(() => []);
  for (const { spineIndex, fragment } of tocFlat) {
    if (spineIndex >= 0 && fragment) anchors[spineIndex].push(fragment);
  }
  return anchors;
}

function renderToc() {
  const { book } = current;
  const list = $('toc-list');
  list.replaceChildren();
  let n = 0;
  const build = (items, depth = 0) => {
    const ul = document.createElement('ul');
    for (const item of items) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.className = 'toc-item';
      btn.style.setProperty('--depth', String(Math.min(depth, 5)));
      const label = document.createElement('span');
      label.className = 'toc-label';
      label.textContent = item.label;
      const page = document.createElement('span');
      page.className = 'toc-page';
      btn.append(label, page);
      btn.dataset.tocIndex = String(n++);
      if (!item.path || book.spineIndexOf(item.path) < 0) btn.disabled = true;
      btn.addEventListener('click', () => {
        closePanels();
        setControls(false);
        current.reader.goToHref(item.path, item.fragment).catch(showError);
      });
      li.appendChild(btn);
      if (item.children.length) li.appendChild(build(item.children, depth + 1));
      ul.appendChild(li);
    }
    return ul;
  };
  list.appendChild(build(book.toc));
}

// Page numbers in the contents panel. They depend on the text size and window,
// and arrive once the chapters before them have been counted.
function syncPanelPages() {
  if (!current || !current.reader || $('toc-panel').hidden) return;
  for (const btn of $('toc-list').querySelectorAll('.toc-item')) {
    const { spineIndex, fragment } = current.tocFlat[btn.dataset.tocIndex];
    btn.querySelector('.toc-page').textContent = current.reader.bookPageOf({ index: spineIndex, fragment }) ?? '';
  }
  $('bookmark-list').querySelectorAll('.bm-place').forEach((el, i) => {
    const page = current.reader.bookPageOf(current.bookmarks[i]);
    el.textContent = [page && `Page ${page}`, el.dataset.percent].filter(Boolean).join(' · ');
  });
}

// The TOC entry for a location is the last one that starts at or before it.
function currentTocIndex(index) {
  let best = -1;
  current.tocFlat.forEach((item, i) => {
    if (item.spineIndex < 0 || item.spineIndex > index) return;
    if (item.spineIndex === index && item.fragment && !current.reader.fragmentReached(item.fragment)) return;
    if (best < 0 || item.spineIndex >= current.tocFlat[best].spineIndex) best = i;
  });
  return best;
}

// ---------- Bookmarks ----------

function visibleBookmarks() {
  return current.bookmarks.filter((b) => current.reader.showsBookmark(b));
}

function syncBookmarkButton() {
  const on = visibleBookmarks().length > 0;
  const btn = $('btn-bookmark');
  btn.setAttribute('aria-pressed', String(on));
  btn.title = on ? 'Remove bookmark (B)' : 'Bookmark this page (B)';
}

function setBookmarks(bookmarks) {
  current.bookmarks = bookmarks.sort((a, b) => a.index - b.index || a.fraction - b.fraction);
  db.updateBook(current.id, { bookmarks: current.bookmarks }).catch(showError);
  syncBookmarkButton();
  renderBookmarks();
}

function toggleBookmark() {
  if (!current || !current.reader) return;
  const here = visibleBookmarks();
  if (here.length) {
    setBookmarks(current.bookmarks.filter((b) => !here.includes(b)));
    return;
  }
  const mark = current.reader.captureBookmark();
  if (mark) setBookmarks([...current.bookmarks, { ...mark, label: $('chapter-title').textContent, addedAt: Date.now() }]);
}

function renderBookmarks() {
  const { book, cumulative, bookmarks } = current;
  const list = $('bookmark-list');
  list.replaceChildren();
  if (!bookmarks.length) {
    const empty = document.createElement('p');
    empty.className = 'bm-empty';
    empty.textContent = 'No bookmarks yet. Use the bookmark button at the top of the page to save your place.';
    list.appendChild(empty);
    return;
  }
  const ul = document.createElement('ul');
  for (const mark of bookmarks) {
    const li = document.createElement('li');
    li.className = 'bm-item';
    const pct = Math.round(((cumulative[mark.index] + mark.fraction * book.spine[mark.index].size) / book.totalSize) * 100);

    const go = document.createElement('button');
    go.className = 'bm-go';
    go.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-bookmark"/></svg>';
    const body = document.createElement('span');
    body.className = 'bm-body';
    const label = document.createElement('span');
    label.className = 'bm-label';
    label.textContent = mark.label || 'Bookmark';
    const text = document.createElement('span');
    text.className = 'bm-text';
    text.textContent = mark.text;
    const where = document.createElement('span');
    where.className = 'bm-place';
    where.dataset.percent = `${pct}%`;
    body.append(label, text, where);
    go.appendChild(body);
    go.addEventListener('click', () => {
      closePanels();
      setControls(false);
      current.reader.display(mark).catch(showError);
    });

    const del = document.createElement('button');
    del.className = 'icon-btn';
    del.title = 'Remove bookmark';
    del.setAttribute('aria-label', `Remove bookmark: ${mark.label || mark.text || `${pct}%`}`);
    del.innerHTML = '<svg class="icon"><use href="#i-trash"/></svg>';
    del.addEventListener('click', () => {
      setBookmarks(current.bookmarks.filter((b) => b !== mark));
      ($('bookmark-list').querySelector('button') || document.querySelector('[data-toc-tab="bookmarks"]')).focus();
    });
    li.append(go, del);
    ul.appendChild(li);
  }
  list.appendChild(ul);
  syncPanelPages();
}

function showTocTab(name) {
  for (const btn of document.querySelectorAll('[data-toc-tab]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.tocTab === name));
  }
  $('toc-list').hidden = name !== 'chapters';
  $('bookmark-list').hidden = name !== 'bookmarks';
}

// ---------- Position ----------

function setProgress(progress) {
  $('progress').style.setProperty('--progress', String(progress));
  $('progress-text').textContent = `${Math.round(progress * 100)}%`;
}

function pagesLeftText(left) {
  if (left == null) return '';
  if (left === 0) return 'Last page of chapter';
  return `${left} ${left === 1 ? 'page' : 'pages'} left in chapter`;
}

function onRelocate(loc) {
  if (!current) return;
  const { book, cumulative } = current;
  const progress = loc.atEnd
    ? 1
    : Math.min(1, (cumulative[loc.index] + loc.fraction * book.spine[loc.index].size) / book.totalSize);
  $('progress').value = String(Math.round(progress * 1000));
  setProgress(progress);
  $('chapter-left').textContent = $('foot-left').textContent = pagesLeftText(loc.pagesLeft);
  syncBookmarkButton();

  const tocIndex = currentTocIndex(loc.index);
  $('chapter-title').textContent = tocIndex >= 0 ? current.tocFlat[tocIndex].label : '';
  for (const btn of $('toc-list').querySelectorAll('button.active')) btn.classList.remove('active');
  const activeBtn = $('toc-list').querySelector(`button[data-toc-index="${tocIndex}"]`);
  if (activeBtn) activeBtn.classList.add('active');

  const info = $('page-info');
  if (settings.flow === 'scrolled') {
    info.textContent = `Section ${loc.index + 1} of ${book.spine.length}`;
    info.title = '';
    $('foot-page').textContent = `${Math.round(progress * 100)}%`;
  } else if (loc.bookPages) {
    info.textContent = `Page ${loc.bookPage} of ${loc.bookPages}`;
    info.title = `Page ${loc.page} of ${loc.pages} in this section`;
    $('foot-page').textContent = loc.bookPage;
  } else {
    // Whole-book numbers appear once every chapter has been laid out.
    info.textContent = phone.matches
      ? `p. ${loc.page}/${loc.pages}…`
      : `Page ${loc.page} of ${loc.pages} · counting…`;
    info.title = 'Counting pages in the whole book';
    $('foot-page').textContent = '';
  }
  syncPanelPages();
  $('btn-prev').disabled = $('foot-prev').disabled = !!loc.atStart;
  $('btn-next').disabled = $('foot-next').disabled = !!loc.atEnd;

  const place = {
    location: { index: loc.index, fraction: loc.fraction },
    progress,
    chapter: $('chapter-title').textContent,
  };
  if (loc.textLength) place.textLength = loc.textLength;
  // While pages are still being counted, the saved number stays right only if
  // the reader has not moved.
  if (loc.bookPages) Object.assign(place, { page: loc.bookPage, pages: loc.bookPages });
  else if (progress !== current.place.progress) Object.assign(place, { page: null, pages: null });
  current.place = { ...current.place, ...place };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(savePlace, 400);
}

function savePlace() {
  if (current && current.place.location) db.updateBook(current.id, { ...current.place, lastOpened: Date.now() });
}

function showError(err) {
  console.error(err);
  toast(err && err.message ? err.message : String(err), { error: true, timeout: 6000 });
}

async function openBook(id) {
  closeBook();
  setControls(false);
  showView('reader');
  $('viewer-loading').hidden = false;
  $('book-title').textContent = '';
  $('chapter-title').textContent = '';
  $('page-info').textContent = '';
  $('chapter-left').textContent = $('foot-left').textContent = $('foot-page').textContent = '';
  $('btn-bookmark').setAttribute('aria-pressed', 'false');
  try {
    const meta = await db.getBook(id);
    const blob = meta && await db.getFile(id);
    if (!blob) throw new Error('That book is no longer in your library.');
    const book = await Book.open(await blob.arrayBuffer());

    const cumulative = [];
    book.spine.reduce((sum, s, i) => { cumulative[i] = sum; return sum + s.size; }, 0);
    current = { id, meta, book, cumulative, tocFlat: flattenToc(book.toc, book), bookmarks: meta.bookmarks || [], place: { progress: meta.progress } };
    document.title = `${meta.title} — Folio`;
    $('book-title').textContent = meta.title;
    renderToc();
    renderBookmarks();

    current.reader = new Reader($('viewer'), book, {
      settings,
      chapterStarts: chapterStarts(current.tocFlat, book),
      anchors: tocAnchors(current.tocFlat, book),
      bookmarks: () => (current ? current.bookmarks : []),
      onRelocate,
      onTap: toggleControls,
      onError: showError,
    });
    current.reader.setKeyHandler(onKey);
    const start = meta.location || { index: Math.max(0, book.spine.findIndex((s) => s.linear)) };
    await current.reader.display(start);
    db.updateBook(id, { lastOpened: Date.now() });
  } catch (err) {
    showError(err);
    location.hash = '';
  } finally {
    $('viewer-loading').hidden = true;
  }
}

function closeBook() {
  closePanels();
  if (!current) return;
  clearTimeout(saveTimer);
  if (current.reader) {
    savePlace();
    current.reader.destroy();
  }
  current.book.destroy();
  current = null;
  document.title = 'Folio — EPUB Reader';
}

function seek(overall) {
  if (!current) return;
  const { book, cumulative } = current;
  const target = overall * book.totalSize;
  let index = 0;
  while (index < book.spine.length - 1 && cumulative[index + 1] <= target) index++;
  const fraction = Math.min(0.999, Math.max(0, (target - cumulative[index]) / book.spine[index].size));
  current.reader.display({ index, fraction }).catch(showError);
}

// ---------- Panels ----------

// Phones only: the bars above and below the page. Wide windows always show them.
function setControls(on) {
  $('reader-view').classList.toggle('controls', on);
  syncThemeColor();
}

function toggleControls() {
  if (phone.matches && !panelsOpen()) setControls(!$('reader-view').classList.contains('controls'));
}

// name: toc | bookmarks | settings
function openPanel(name) {
  const contents = name !== 'settings';
  const panel = $(contents ? 'toc-panel' : 'settings-panel');
  const wasOpen = !panel.hidden;
  closePanels();
  if (wasOpen) return;
  panel.hidden = false;
  $('scrim').hidden = false;
  $('reader-view').classList.add('panel-open');
  $(contents ? 'btn-toc' : 'btn-settings').setAttribute('aria-expanded', 'true');
  if (contents) {
    showTocTab(name === 'bookmarks' ? 'bookmarks' : 'chapters');
    syncPanelPages();
    const active = name === 'toc' && panel.querySelector('button.active');
    if (active) active.scrollIntoView({ block: 'center' });
    (active || panel.querySelector('[data-toc-tab][aria-pressed="true"]')).focus({ preventScroll: true });
  } else {
    panel.querySelector('button')?.focus({ preventScroll: true });
  }
}

function closePanels() {
  $('toc-panel').hidden = true;
  $('settings-panel').hidden = true;
  $('scrim').hidden = true;
  $('reader-view').classList.remove('panel-open');
  $('btn-toc').setAttribute('aria-expanded', 'false');
  $('btn-settings').setAttribute('aria-expanded', 'false');
}

function panelsOpen() {
  return !$('toc-panel').hidden || !$('settings-panel').hidden;
}

// Phones: drag a sheet down by its header to close it.
function bindSheetDrag(panel) {
  const head = panel.querySelector('.panel-head');
  let from = null;
  const moved = (e) => Math.max(0, e.clientY - from);
  head.addEventListener('pointerdown', (e) => {
    if (!phone.matches || e.target.closest('button')) return;
    from = e.clientY;
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (from != null) panel.style.transform = `translateY(${moved(e)}px)`;
  });
  const end = (e) => {
    if (from == null) return;
    const close = e.type === 'pointerup' && moved(e) > 80;
    from = null;
    panel.style.transform = '';
    if (close) closePanels();
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
}

// ---------- Keyboard ----------

function onKey(e) {
  if (!current || $('reader-view').hidden) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') {
    if (e.key === 'Escape') closePanels();
    return;
  }
  if (e.key === 'Escape') {
    if (panelsOpen()) { closePanels(); e.preventDefault(); } else toggleControls();
    return;
  }
  if (panelsOpen()) return;
  const paginated = settings.flow !== 'scrolled';
  switch (e.key) {
    case 'ArrowRight':
    case 'PageDown':
      e.preventDefault(); current.reader.next(); break;
    case 'ArrowLeft':
    case 'PageUp':
      e.preventDefault(); current.reader.prev(); break;
    case ' ':
      e.preventDefault();
      if (e.shiftKey) current.reader.prev(); else current.reader.next();
      break;
    case 'ArrowDown':
      if (paginated) { e.preventDefault(); current.reader.next(); }
      break;
    case 'ArrowUp':
      if (paginated) { e.preventDefault(); current.reader.prev(); }
      break;
    case 't':
    case 'T':
      openPanel('toc'); break;
    case 'b':
    case 'B':
      toggleBookmark(); break;
    default:
  }
}

// ---------- Routing & views ----------

function showView(name) {
  $('library-view').hidden = name !== 'library';
  $('reader-view').hidden = name !== 'reader';
  syncThemeColor();
}

async function route() {
  const match = location.hash.match(/^#\/book\/(.+)$/);
  if (match) {
    const id = decodeURIComponent(match[1]);
    if (!current || current.id !== id) await openBook(id);
  } else {
    closeBook();
    showView('library');
    await renderLibrary();
  }
}

// ---------- Drag & drop, file handling ----------

function bindDragDrop() {
  let depth = 0;
  const overlay = $('drop-overlay');
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    overlay.hidden = false;
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) overlay.hidden = true;
  });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    const ids = await importFiles(e.dataTransfer.files);
    if (ids.length === 1 && $('library-view').hidden === false) location.hash = `#/book/${ids[0]}`;
  });

  // Installed app on desktop: "Open with Folio" from the file manager.
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      if (!params.files || !params.files.length) return;
      const files = await Promise.all(params.files.map((h) => h.getFile()));
      const ids = await importFiles(files);
      if (ids.length) location.hash = `#/book/${ids[0]}`;
    });
  }
}

// ---------- Offline support ----------

function registerServiceWorker() {
  // Opened straight from disk (single-file build): nothing to cache, already offline.
  if (location.protocol === 'file:' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      worker && worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          toast('An update is ready — it will be used next time you open Folio.', { timeout: 6000 });
        }
      });
    });
  }).catch((err) => console.warn('Service worker registration failed', err));
}

// ---------- Init ----------

function init() {
  applyAppTheme();
  syncSettingsUI();
  bindSettings();
  bindDragDrop();

  for (const btn of document.querySelectorAll('[data-add-books]')) {
    btn.addEventListener('click', () => $('file-input').click());
  }
  $('file-input').addEventListener('change', async (e) => {
    const ids = await importFiles(e.target.files);
    e.target.value = '';
    if (ids.length === 1) location.hash = `#/book/${ids[0]}`;
  });
  $('search').addEventListener('input', renderBooks);
  $('search').addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleSearch(false); });
  $('btn-search').addEventListener('click', () => toggleSearch($('btn-search').getAttribute('aria-expanded') !== 'true'));
  $('sort').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-library-view]');
    if (!chip) return;
    libraryView = chip.dataset.libraryView;
    renderBooks();
  });
  phone.addEventListener('change', () => { renderBooks(); syncThemeColor(); });
  $('btn-library').addEventListener('click', () => { location.hash = ''; });
  $('btn-toc').addEventListener('click', () => openPanel('toc'));
  $('btn-settings').addEventListener('click', () => openPanel('settings'));
  for (const btn of document.querySelectorAll('[data-open-panel]')) {
    btn.addEventListener('click', () => openPanel(btn.dataset.openPanel));
  }
  $('page-foot').addEventListener('click', toggleControls);
  bindSheetDrag($('toc-panel'));
  bindSheetDrag($('settings-panel'));
  $('btn-bookmark').addEventListener('click', toggleBookmark);
  for (const btn of document.querySelectorAll('[data-toc-tab]')) {
    btn.addEventListener('click', () => showTocTab(btn.dataset.tocTab));
  }
  $('scrim').addEventListener('click', closePanels);
  for (const btn of document.querySelectorAll('[data-close]')) btn.addEventListener('click', closePanels);
  $('btn-prev').addEventListener('click', () => current && current.reader.prev());
  $('btn-next').addEventListener('click', () => current && current.reader.next());
  $('foot-prev').addEventListener('click', () => current && current.reader.prev());
  $('foot-next').addEventListener('click', () => current && current.reader.next());
  $('progress').addEventListener('input', (e) => setProgress(Number(e.target.value) / 1000));
  $('progress').addEventListener('change', (e) => seek(Number(e.target.value) / 1000));
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', route);
  window.addEventListener('pagehide', savePlace);

  registerServiceWorker();
  route();
}

init();
