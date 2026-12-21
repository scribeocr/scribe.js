import { titleOf } from './libraryStore.js';
/**
 * @param {?{dims: {width: number, height: number}, rects: Array<{left: number, top: number, right: number, bottom: number}>, per: number}} m
 *   The first `per` of `rects` belong to the first occurrence.
 * @returns {string}
 */
const markOverlayHTML = (m) => {
  if (!m || !m.rects.length) return '';
  let html = '';
  for (let i = 0; i < m.rects.length; i++) {
    const r = m.rects[i];
    const act = i < m.per ? ' act' : '';
    html += `<span class="scribe-mark${act}" style="left:${(r.left / m.dims.width) * 100}%;top:${(r.top / m.dims.height) * 100}%;`
      + `width:${((r.right - r.left) / m.dims.width) * 100}%;height:${((r.bottom - r.top) / m.dims.height) * 100}%;"></span>`;
  }
  return html;
};

/** How many documents, pages within each, and file rows in a run the list shows before a "more" button. */
const RESULT_DOC_LIMIT = 20;
const RESULT_PAGES_PER_DOC = 4;
const RESULT_PAGES_PER_CLICK = 10;
const RESULT_FILE_LIMIT = 100;
/** Longest the warm lane waits for an idle moment once the rows have painted. */
const IDLE_CALLBACK_TIMEOUT_MS = 100;

/**
 * Whether every word of `query` begins a word of `path`.
 * @param {string} path
 * @param {string} query
 */
const startsWords = (path, query) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  const tokens = path.toLowerCase().split(/[^\p{L}\p{N}§]+/u).filter(Boolean);
  return words.every((w) => tokens.some((t) => t.startsWith(w)));
};

/**
 * Append `text` to `host` with its first occurrence of `query`, case ignored, in a `b`.
 * @param {HTMLElement} host
 * @param {string} text
 * @param {string} query
 * @param {boolean} [wbr] - Let the text wrap after its separators before it breaks inside a word.
 */
const appendMarked = (host, text, query, wbr = false) => {
  const q = query.toLowerCase();
  const at = q ? text.toLowerCase().indexOf(q) : -1;
  /** @type {Array<[string, boolean]>} */
  const pieces = at < 0 ? [[text, false]] : [[text.slice(0, at), false], [text.slice(at, at + q.length), true], [text.slice(at + q.length), false]];
  for (const [piece, hit] of pieces) {
    if (!piece) continue;
    const target = hit ? document.createElement('b') : host;
    if (wbr) {
      piece.split(/([_\-.])/).forEach((part, k) => {
        target.append(part);
        if (k % 2) target.appendChild(document.createElement('wbr'));
      });
    } else target.append(piece);
    if (hit) host.appendChild(target);
  }
};

/** @param {string} relPath */
const dirOf = (relPath) => relPath.slice(0, Math.max(0, relPath.lastIndexOf('/')));

/**
 * The content answer the list shows.
 * @typedef {Object} SearchContent
 * @property {string} query - The query string these results match, which trails the search field while previous results are held.
 * @property {?import('./search/searchClient.js').SearchResponse} response
 * @property {?import('./search/searchClient.js').SearchResponse|undefined} tiers - Undefined while the ranked pass runs, null when no ranked pass will run.
 * @property {?string} error
 * @property {boolean} settled - Whether this is the final answer for the current query, so an empty list means no matches.
 */
/**
 * Everything the list is built from.
 * @typedef {Object} SearchAnswer
 * @property {string} key - Changes whenever anything the list shows changes, so the view knows a rebuild from a reattach.
 * @property {string} query - The field's trimmed text.
 * @property {'all'|'names'|'contents'} tab
 * @property {{dirs: string[], docs: Array<[string, import('./libraryStore.js').LibraryDocEntry]>, others: string[]}} listed - The name matches, in browse order.
 * @property {?SearchContent} content - Null while the content search waits for Enter.
 */

/**
 * Create the document library's search results view controller.
 * @param {Object} deps
 * @param {() => HTMLElement} deps.host
 * @param {import('./docSession.js').DocSessions} deps.sessions
 * @param {ReturnType<typeof import('./libraryDocLoads.js').createDocLoads>} deps.loads
 * @param {() => ?import('./libraryStore.js').LibraryStore} deps.getStore
 * @param {() => ?import('./libraryStore.js').LibraryManifest} deps.getManifest
 * @param {() => ?SearchAnswer} deps.getAnswer
 * @param {() => ?Set<string>} deps.getAllowed - The documents the search reaches, or null when it reaches every document.
 * @param {() => string} deps.getCurrentDir
 * @param {() => string} deps.rootName - The root folder's name, shown as the location of a document at the root.
 * @param {string} deps.folderGlyph - The folder icon's markup for a folder row.
 * @param {(relPath: string, entry: import('./libraryStore.js').LibraryDocEntry,
 *   target: {pageN?: number, query: string, near: import('./libraryDocLoads.js').NearMatches, group?: number}, keep: boolean) => Promise<void>} deps.openEntry
 *   Open the document, on the matched page when `pageN` is given, as a replaceable preview, or keep the tab open when `keep` is true.
 *   `target.group` is the editor group to open in.
 *   When omitted, the page opens where a click would open it.
 * @param {(dirPath: string) => void} deps.openDir - Leave the search for a folder.
 * @param {(row: HTMLElement, relPath: string, entry: import('./libraryStore.js').LibraryDocEntry) => void} deps.ring - Draw a document's searchability ring on its row.
 * @param {(clientX: number, clientY: number, relPath: string, anchor: HTMLElement, openHit?: (group: number) => void) => void} deps.openCardMenu
 *   Open a search result's context menu at the pointer.
 * @param {() => void} deps.focusField
 * @param {() => void} deps.syncBar - The counts the bar shows may have changed.
 * @param {() => ReturnType<typeof import('./search/searchClient.js').createSearchClient>} deps.getEngine
 * @param {() => boolean} deps.indexing - Whether documents are still being indexed.
 * @param {() => number} deps.pausedUnindexed - Unindexed documents the search reaches while bulk indexing is paused, or 0 otherwise.
 * @param {() => void} deps.resumeIndexing
 * @param {() => {paths: string[], noText: number, lowQuality: number, running: boolean}} deps.unsearchable
 *   Reached documents needing recognition and whether recognition is running.
 *   `noText` counts pages in documents with missing or incomplete text (all pages scheduled for recognition under a trusted layer).
 *   `lowQuality` counts pages in documents with incomplete or untrusted searchable text.
 * @param {(paths: string[]) => void} deps.recognize - Queue documents for recognition.
 */
export function createResultsView({
  host, sessions, loads, getStore, getManifest, getAnswer, getAllowed, getCurrentDir, rootName, folderGlyph, openEntry, openDir, ring, openCardMenu, focusField, syncBar,
  getEngine, indexing, pausedUnindexed, resumeIndexing, unsearchable, recognize,
}) {
  /**
   * One hit row's thumbnail work item.
   * `warmed` records that the background warmer already spent its one render attempt on this page.
   * @typedef {{relPath: string, entry: import('./libraryStore.js').LibraryDocEntry, hash: string, pageN: number, img: HTMLElement, marks?: string, warmed?: boolean}} ThumbItem
   */
  /**
   * A retained search-results view with its built DOM and interaction state.
   * @typedef {Object} ResultsBuild
   * @property {string} key
   * @property {string} query
   * @property {'all'|'names'|'contents'} tab
   * @property {HTMLElement} wrap
   * @property {() => void} snapshot
   * @property {() => number} scrollTopKept
   * @property {() => ?string} activeKey
   * @property {() => Map<string, ThumbItem>} thumbs
   * @property {() => void} attach
   * @property {() => void} repump
   * @property {() => void} empty
   * @property {() => ?{total: number, bounded: boolean, bound: number, settled: boolean}} counts
   * @property {() => boolean} focus
   * @property {() => void} dispose
   */
  /** @type {?ResultsBuild} */
  let view = null;
  /** Generation counter used to abandon in-flight result-row work when a fresh build replaces the old one. */
  let resultsGen = 0;
  /**
   * Per-query list expansion state preserved across rebuilds for the same query.
   * @type {{query: string, pagesShown: Map<string, number>, moreDocs: boolean, moreFiles: boolean}}
   */
  const kept = {
    query: '', pagesShown: new Map(), moreDocs: false, moreFiles: false,
  };

  const renderResults = () => {
    const answer = getAnswer();
    if (!answer) return;
    const manifest = getManifest();
    const hostEl = host();
    if (view && view.key === answer.key) {
      hostEl.appendChild(view.wrap);
      view.attach();
      // Rasters stored while the view was away fill blank rows on this retry.
      view.repump();
      return;
    }
    let scrollTop = 0;
    /** @type {?string} */
    let activeKey = null;
    /**
     * Thumbnails carried over from the previous build.
     * @type {Map<string, ThumbItem>}
     */
    const prevThumbs = new Map();
    if (view) {
      if (view.query === answer.query) {
        if (view.tab === answer.tab) scrollTop = view.scrollTopKept();
        activeKey = view.activeKey();
      }
      for (const [k, t] of view.thumbs()) prevThumbs.set(k, t);
      view.dispose();
      view = null;
    }
    if (kept.query !== answer.query) {
      kept.query = answer.query;
      kept.pagesShown.clear();
      kept.moreDocs = false;
      kept.moreFiles = false;
    }
    const {
      query, tab, listed, content,
    } = answer;
    const response = content?.response ?? null;
    const myGen = ++resultsGen;
    const engine = getEngine();
    const wrap = document.createElement('div');
    wrap.className = 'scribe-library-rwrap';
    wrap.tabIndex = 0;
    wrap.setAttribute('aria-label', 'Search results');
    // Tests read data-settled to know when the list shows the final results for the current query.
    wrap.dataset.settled = !content || content.settled ? '1' : '0';
    hostEl.appendChild(wrap);
    const scroller = () => wrap.parentElement ?? wrap;

    const allowed = getAllowed();
    const listedDocs = new Map(listed.docs);
    /**
     * The manifest entry each content hit is listed under.
     * @type {Map<string, {relPath: string, entry: import('./libraryStore.js').LibraryDocEntry, rank: number}>}
     */
    const byHash = new Map();
    if (manifest) {
      for (const [relPath, e] of Object.entries(manifest.docs)) {
        if (!e.hash || (allowed && !allowed.has(relPath))) continue;
        const rank = listedDocs.has(relPath) ? (startsWords(relPath, query) ? 0 : 1) : 2;
        const have = byHash.get(e.hash);
        if (!have || rank <= have.rank) byHash.set(e.hash, { relPath, entry: e, rank });
      }
    }
    /**
     * Find where a listed document is now.
     * @param {{relPath: string, entry: ?import('./libraryStore.js').LibraryDocEntry, hash?: string}} listedRef
     * @returns {{relPath: string, entry: ?import('./libraryStore.js').LibraryDocEntry}}
     */
    const whereNow = (listedRef) => {
      const manifestNow = getManifest();
      if (!manifestNow || !listedRef.hash) return listedRef;
      const { docs } = manifestNow;
      // The listed path is tried first, because two identical files share a hash.
      const relPath = docs[listedRef.relPath] ? listedRef.relPath : Object.keys(docs).find((p) => docs[p].hash === listedRef.hash) ?? listedRef.relPath;
      return { relPath, entry: docs[relPath] ?? listedRef.entry };
    };

    /**
     * One keyboard-selectable row in the search results list.
     * @typedef {{kind: 'folder'|'file'|'page', relPath: string, entry: ?import('./libraryStore.js').LibraryDocEntry, hash?: string, pageN?: number, count?: number, row: HTMLElement,
     *   lowerTier?: boolean, tier?: number, marks?: Array<[number, number]>}} ListRow
     */
    /** @type {ListRow[]} */
    const rows = [];
    let active = -1;
    let opening = false;
    /**
     * The request made while an open was in flight, run once it lands: the double-click's keep behind its click's preview, or the last of a run of arrow presses.
     * @type {?[boolean, (number|undefined)]}
     */
    let queued = null;
    /** @param {ListRow} r */
    const keyOf = (r) => (r.kind === 'page' ? `${r.hash}:${r.pageN}` : `${r.kind}:${r.relPath}`);
    /**
     * @param {boolean} keep
     * @param {number} [group] - The editor group to open in, by default the one a click opens in.
     */
    const openActive = async (keep, group) => {
      if (active < 0) return;
      if (opening) {
        queued = [keep, group];
        return;
      }
      const r = rows[active];
      if (r.kind === 'folder') {
        if (keep) openDir(r.relPath);
        return;
      }
      const now = whereNow(r);
      if (!now.entry) return;
      opening = true;
      try {
        await openEntry(now.relPath, now.entry, r.kind === 'page' ? {
          pageN: r.pageN,
          query: /** @type {SearchContent} */ (content).query,
          near: r.lowerTier && r.marks ? [{
            page: /** @type {number} */ (r.pageN), tier: /** @type {number} */ (r.tier), count: /** @type {number} */ (r.count), marks: r.marks,
          }] : [],
          group,
        } : { query, near: [], group }, keep);
      } finally {
        opening = false;
        if (queued !== null) {
          const next = queued;
          queued = null;
          openActive(...next);
        }
      }
    };

    /** @param {number} i */
    const selectRow = (i) => {
      active = i;
      rows.forEach((r, j) => r.row.classList.toggle('on', j === i));
      rows[i].row.scrollIntoView({ block: 'nearest' });
      openActive(false);
    };

    /**
     * Select a row and open its document in a non-preview tab.
     * @param {ListRow} r
     * @param {number} [group]
     */
    const keepRow = (r, group) => {
      active = rows.indexOf(r);
      rows.forEach((x, j) => x.row.classList.toggle('on', j === active));
      openActive(true, group);
    };

    /**
     * Select a row and focus the results list.
     * @param {number} i
     */
    const pickRow = (i) => {
      // Clear any text selection in the list so Ctrl/Cmd+C copies this row's title instead of the old selection.
      const selection = window.getSelection();
      if (selection && wrap.contains(selection.anchorNode)) selection.removeAllRanges();
      selectRow(i);
      wrap.focus({ preventScroll: true });
    };

    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (active < rows.length - 1) selectRow(active + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (active > 0) selectRow(active - 1);
        else focusField();
      } else if (e.key === 'Escape' && !wrap.querySelector('.context')) {
        // With a result's menu open, the key closes the menu and nothing more.
        e.preventDefault();
        focusField();
      } else if (e.key === 'Enter' && e.target === wrap) {
        openActive(true);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c' && active >= 0 && window.getSelection()?.isCollapsed !== false) {
        e.preventDefault();
        navigator.clipboard?.writeText(titleOf(whereNow(rows[active]).relPath)).catch(() => { });
      } else if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && active >= 0) {
        e.preventDefault();
        const r = rows[active];
        const rect = r.row.getBoundingClientRect();
        if (r.kind === 'folder') openCardMenu(rect.left + 40, rect.top + 20, `${r.relPath}/`, r.row);
        else openCardMenu(rect.left + 40, rect.top + 20, whereNow(r).relPath, r.row, (group) => keepRow(r, group));
      }
    });
    wrap.addEventListener('copy', (e) => {
      // A triple click selects a name through the end of its line, so the browser's own copy would end in a line break.
      const text = window.getSelection()?.toString().trim();
      if (!text || !e.clipboardData) return;
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
    });
    wrap.addEventListener('focus', () => {
      // The list shows keyboard focus as an outline on its selected row, so focus arriving by keyboard with none selected would be invisible.
      if (active < 0 && rows.length && wrap.matches(':focus-visible')) selectRow(0);
    });

    /**
     * Resolve once no query is in flight and an idle callback has run.
     * @returns {Promise<boolean>} Whether this build is still the one showing.
     */
    const quiet = async () => {
      do {
        await engine.queriesSettled();
        await new Promise((resolve) => { requestIdleCallback(() => resolve(undefined), { timeout: IDLE_CALLBACK_TIMEOUT_MS }); });
      } while (engine.querying() && myGen === resultsGen);
      return myGen === resultsGen;
    };
    /** @type {Map<string, ThumbItem>} Every page row's thumbnail, by document hash and page, for the build that replaces this one. */
    const thumbs = new Map();
    /** @type {Array<ThumbItem>} */
    const thumbQueue = [];
    let thumbsRunning = false;
    /** @type {Array<ThumbItem>} */
    const rasterless = [];
    let warmRunning = false;
    /** Whether a quiet wait is already on its way to starting the warm lane. */
    let quietPending = false;
    /** Whether the warm lane starts as soon as the pump drains. */
    let warmOnDrain = false;
    const pumpThumbs = async () => {
      if (thumbsRunning) return;
      thumbsRunning = true;
      while (thumbQueue.length) {
        if (myGen !== resultsGen) break;
        const t = /** @type {ThumbItem} */ (thumbQueue.shift());
        try {
          const url = await sessions.pageImage(t.hash, t.pageN, { hash: t.hash, relPath: t.relPath, entry: t.entry });
          if (myGen !== resultsGen) break;
          if (url || t.marks) t.img.innerHTML = `${url ? `<img alt="" src="${url}">` : ''}${t.marks || ''}`;
          if (!url && !rasterless.includes(t)) rasterless.push(t);
        } catch { /* A failed read leaves the placeholder page blank. */ }
      }
      thumbsRunning = false;
      if (myGen !== resultsGen) return;
      const now = warmOnDrain;
      warmOnDrain = false;
      if (!rasterless.some((r) => !r.warmed)) return;
      if (now) warmHits();
      else if (!quietPending && !warmRunning) {
        quietPending = true;
        quiet().then((current) => {
          quietPending = false;
          if (current) warmHits();
        });
      }
    };
    /** @param {boolean} [now] - Start the warm lane as soon as the pump drains. */
    const pump = (now = false) => {
      if (now) warmOnDrain = true;
      requestAnimationFrame(() => { window.setTimeout(pumpThumbs, 0); });
    };
    /** @param {string} hash @param {number} n */
    const onRaster = (hash, n) => {
      const idx = rasterless.findIndex((r) => r.hash === hash && r.pageN === n);
      if (idx < 0) return;
      thumbQueue.push(/** @type {ThumbItem} */ (rasterless.splice(idx, 1)[0]));
      pump();
    };
    sessions.rasterListeners.add(onRaster);

    const resumeWarm = () => {
      if (myGen === resultsGen) warmHits();
    };
    const warmHits = async () => {
      if (warmRunning) return;
      warmRunning = true;
      while (myGen === resultsGen && getStore()) {
        if (document.visibilityState !== 'visible') {
          const resume = () => {
            document.removeEventListener('visibilitychange', resume);
            warmHits();
          };
          document.addEventListener('visibilitychange', resume);
          break;
        }
        if (loads.userLoadActive()) {
          loads.userLoadIdle().then(resumeWarm);
          break;
        }
        const listRect = scroller().getBoundingClientRect();
        let idx = rasterless.findIndex((r) => {
          if (r.warmed) return false;
          const rect = r.img.getBoundingClientRect();
          return rect.bottom > listRect.top && rect.top < listRect.bottom && rect.height > 0;
        });
        if (idx < 0) idx = rasterless.findIndex((r) => !r.warmed);
        if (idx < 0) break;
        const t = /** @type {ThumbItem} */ (rasterless.splice(idx, 1)[0]);
        if (engine.querying() && !(await quiet())) break;
        if (myGen !== resultsGen) break;
        t.warmed = true;
        let url = null;
        try {
          url = await sessions.raster({ hash: t.hash, relPath: t.relPath, entry: t.entry }, t.pageN, false);
        } catch { /* A page that fails to render leaves its row blank. */ }
        if (myGen !== resultsGen) break;
        if (url) t.img.innerHTML = `<img alt="" src="${url}">${t.marks || ''}`;
        // A raster that lands later, from a tab that shows the page, still fills the row.
        else rasterless.push(t);
      }
      warmRunning = false;
    };

    /**
     * Sort by name each run of documents the engine ranked equal.
     * @template T
     * @param {T[]} docs - In the engine's order.
     * @param {(d: T) => {tier?: number, count: number, score?: number}} best - A document's best page.
     * @param {(d: T) => string} relPath
     * @returns {T[]}
     */
    const tiesByName = (docs, best, relPath) => {
      const key = (/** @type {T} */ d) => { const p = best(d); return `${p.tier ?? 1}|${p.count}|${p.score ?? 0}`; };
      const out = [];
      for (let i = 0; i < docs.length;) {
        let j = i + 1;
        while (j < docs.length && key(docs[j]) === key(docs[i])) j++;
        const run = docs.slice(i, j);
        if (run.length > 1) run.sort((a, b) => titleOf(relPath(a)).localeCompare(titleOf(relPath(b)), undefined, { numeric: true }));
        out.push(...run);
        i = j;
      }
      return out;
    };

    /** @param {import('./search/searchClient.js').Snippet} snippet */
    const snippetFragment = (snippet) => {
      const frag = document.createDocumentFragment();
      if (snippet.before) frag.append('…');
      let pos = 0;
      for (const [start, end] of snippet.marks) {
        if (start < pos) continue;
        frag.append(snippet.text.slice(pos, start));
        const bold = document.createElement('b');
        bold.textContent = snippet.text.slice(start, end);
        frag.appendChild(bold);
        pos = end;
      }
      frag.append(snippet.text.slice(pos));
      if (snippet.after) frag.append('…');
      return frag;
    };

    /**
     * @param {{rects?: ?Array<Array<import('./search/searchClient.js').Box>>, dims?: ?{width: number, height: number}}} info
     */
    const marksOf = (info) => (info.rects && info.dims && info.rects.length
      ? markOverlayHTML({ dims: info.dims, rects: info.rects.flat(), per: info.rects[0].length }) : undefined);

    /**
     * The index in `rows` right after the last row at or before `el` in the list.
     * @param {Element} el
     */
    const rowIndexAfter = (el) => {
      /** @type {?Element} */
      let prev = el;
      while (prev && !(prev instanceof HTMLElement && prev.dataset.row)) prev = prev.previousElementSibling;
      return prev ? rows.findIndex((r) => r.row === prev) + 1 : 0;
    };

    /**
     * Attach click, double-click, and context-menu handlers to a result row.
     * @param {ListRow} r
     */
    const wireRow = (r) => {
      r.row.addEventListener('click', () => pickRow(rows.indexOf(r)));
      r.row.addEventListener('dblclick', (e) => {
        if (e.shiftKey || e.ctrlKey || e.metaKey) return;
        keepRow(r);
      });
      r.row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (r.kind === 'folder') openCardMenu(e.clientX, e.clientY, `${r.relPath}/`, r.row);
        else openCardMenu(e.clientX, e.clientY, whereNow(r).relPath, r.row, (group) => keepRow(r, group));
      });
    };

    /**
     * @param {{relPath: string, entry: import('./libraryStore.js').LibraryDocEntry, hash: string}} docRef
     * @param {number} pageN
     * @param {{count: number, snippet: ?DocumentFragment, tier?: number, marks?: Array<[number, number]>, sn?: HTMLElement, rects?: ?Array<Array<import('./search/searchClient.js').Box>>,
     *   dims?: ?{width: number, height: number}, thumb?: ThumbItem}} info
     *   A null `snippet` leaves the snippet span empty and hands it back in `sn` to fill later.
     *   The row's thumbnail item is handed back in `thumb`, for marks that arrive later.
     * @param {number} insertAt - Position in `rows`, so expanded rows keep list order for stepping.
     * @param {boolean} [lowerTier]
     * @returns {HTMLElement}
     */
    const buildHitRow = (docRef, pageN, info, insertAt, lowerTier = false) => {
      const row = document.createElement('div');
      row.className = 'scribe-library-hit';
      row.dataset.row = 'page';
      const slot = document.createElement('span');
      slot.className = 'phs';
      const ph = document.createElement('span');
      ph.className = 'ph';
      slot.appendChild(ph);
      row.appendChild(slot);
      const hm = document.createElement('span');
      hm.className = 'hm';
      const ht = document.createElement('span');
      ht.className = 'ht';
      ht.append(`Page ${pageN + 1} `);
      // A page that merely holds the words anywhere has no occurrence count to show.
      if (info.tier !== 5) {
        const htMeta = document.createElement('span');
        htMeta.className = 'm';
        htMeta.textContent = `· ${info.count} match${info.count === 1 ? '' : 'es'}`;
        ht.appendChild(htMeta);
      }
      hm.appendChild(ht);
      const sn = document.createElement('span');
      sn.className = 'sn';
      if (info.snippet) sn.appendChild(info.snippet);
      else info.sn = sn;
      hm.appendChild(sn);
      row.appendChild(hm);
      /** @type {ListRow} */
      const r = {
        kind: 'page', relPath: docRef.relPath, entry: docRef.entry, hash: docRef.hash, pageN, count: info.count, row, lowerTier, tier: info.tier, marks: info.marks,
      };
      rows.splice(insertAt, 0, r);
      wireRow(r);
      /** @type {ThumbItem} */
      const thumb = {
        relPath: docRef.relPath, entry: docRef.entry, hash: docRef.hash, pageN, img: ph, marks: marksOf(info),
      };
      const key = `${docRef.hash}:${pageN}`;
      const prev = prevThumbs.get(key);
      const painted = prev ? prev.img.querySelector('img') : null;
      if (painted) ph.appendChild(painted);
      if (thumb.marks) ph.insertAdjacentHTML('beforeend', thumb.marks);
      if (prev) thumb.warmed = prev.warmed;
      info.thumb = thumb;
      thumbs.set(key, thumb);
      if (!painted) thumbQueue.push(thumb);
      return row;
    };

    /**
     * @typedef {{pageN: number, count: number, tier: number, score: number, marks: Array<[number, number]>, snippet: ?DocumentFragment, sn?: HTMLElement,
     *   rects?: ?Array<Array<import('./search/searchClient.js').Box>>, dims?: ?{width: number, height: number}, thumb?: ThumbItem}} ListedPage
     */
    /**
     * @typedef {{docRef: {relPath: string, entry: import('./libraryStore.js').LibraryDocEntry, hash: string}, head: HTMLElement, meta: HTMLElement,
     *   pages: ListedPage[], shown: number, more: ?HTMLButtonElement, lastRow: ?HTMLElement}} DocGroup
     */
    /** @type {Map<string, DocGroup>} */
    const groups = new Map();
    /** @type {Array<{docRef: DocGroup['docRef'], perPage: ListedPage[]}>} */
    const restDocs = [];
    /** @type {?HTMLButtonElement} */
    let moreDocs = null;

    /** @param {import('./search/searchClient.js').ResponsePage} p @returns {ListedPage} */
    const listedPage = (p) => ({
      pageN: p.page, count: p.count, tier: p.tier, score: p.score, marks: p.marks, snippet: p.snippet ? snippetFragment(p.snippet) : null, rects: p.rects, dims: p.dims,
    });
    /** @param {{hash: string, pages: Array<import('./search/searchClient.js').ResponsePage>}} d */
    const docInfo = (d) => {
      const docRef = byHash.get(d.hash);
      return docRef ? { docRef: { relPath: docRef.relPath, entry: docRef.entry, hash: d.hash }, perPage: d.pages.map(listedPage) } : null;
    };
    /** @param {Array<{tier: number, count: number}>} pages */
    const matchesOn = (pages) => pages.reduce((sum, p) => sum + (p.tier === 5 ? 1 : p.count), 0);

    /**
     * @param {string} hash
     * @param {Array<{pageN: number, marks?: Array<[number, number]>, sn?: HTMLElement, thumb?: ThumbItem}>} pps
     */
    const fillSnippets = (hash, pps) => {
      const want = pps.filter((pp) => pp.sn);
      if (!want.length) return;
      engine.snippets(hash, want.map((pp) => ({ page: pp.pageN, marks: pp.marks || [] }))).then((list) => {
        if (myGen !== resultsGen) return;
        for (const item of list) {
          const pp = want.find((w) => w.pageN === item.page);
          if (!pp) continue;
          if (pp.sn && item.snippet) {
            pp.sn.replaceChildren(snippetFragment(item.snippet));
            pp.sn = undefined;
          }
          const marks = marksOf(item);
          if (marks && pp.thumb && !pp.thumb.marks) {
            pp.thumb.marks = marks;
            const img = pp.thumb.img.querySelector('img');
            pp.thumb.img.innerHTML = `${img ? img.outerHTML : ''}${marks}`;
          }
        }
      }).catch(() => {});
    };

    /**
     * @param {DocGroup} g @param {number} upTo
     */
    const showPages = (g, upTo) => {
      /** @type {ListedPage[]} */
      const batch = [];
      while (g.shown < Math.min(upTo, g.pages.length)) {
        const pp = g.pages[g.shown++];
        const after = g.lastRow ?? g.head;
        const row = buildHitRow(g.docRef, pp.pageN, pp, rowIndexAfter(after), pp.tier >= 3);
        after.after(row);
        g.lastRow = row;
        batch.push(pp);
      }
      fillSnippets(g.docRef.hash, batch);
      const rest = g.pages.length - g.shown;
      if (rest && !g.more) {
        const more = document.createElement('button');
        more.className = 'scribe-library-rmore';
        more.type = 'button';
        more.addEventListener('click', () => {
          kept.pagesShown.set(g.docRef.hash, g.shown + RESULT_PAGES_PER_CLICK);
          showPages(g, g.shown + RESULT_PAGES_PER_CLICK);
          pump(true);
        });
        /** @type {HTMLElement} */ (g.lastRow ?? g.head).after(more);
        g.more = more;
      }
      if (rest) /** @type {HTMLButtonElement} */ (g.more).textContent = `+ ${rest} more page${rest === 1 ? '' : 's'}`;
      else if (g.more) {
        g.more.remove();
        g.more = null;
      }
      const total = matchesOn(g.pages);
      g.meta.textContent = `${total} match${total === 1 ? '' : 'es'} on ${g.pages.length} page${g.pages.length === 1 ? '' : 's'}`;
    };

    /**
     * @param {{docRef: DocGroup['docRef'], perPage: ListedPage[]}} info @param {?Element} before
     */
    const appendGroup = (info, before) => {
      const d = info.docRef;
      const head = document.createElement('div');
      head.className = 'scribe-library-rdoc';
      const name = document.createElement('span');
      name.className = 't';
      appendMarked(name, titleOf(d.relPath), query, true);
      const meta = document.createElement('span');
      meta.className = 'm';
      head.append(name, ' ', meta);
      const dir = dirOf(d.relPath);
      if (dir !== getCurrentDir()) {
        const path = document.createElement('span');
        path.className = 'path';
        path.textContent = dir || rootName();
        head.appendChild(path);
      }
      // macOS selects the word under a right-click before `contextmenu` fires, so whether the user had selected text is read at the press.
      let hadSelection = false;
      head.addEventListener('pointerdown', () => { hadSelection = window.getSelection()?.isCollapsed === false; });
      head.addEventListener('contextmenu', (e) => {
        if (hadSelection) return;
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        const top = rows.find((r) => r.kind === 'page' && r.hash === d.hash);
        if (top) openCardMenu(e.clientX, e.clientY, whereNow(d).relPath, head, (group) => keepRow(top, group));
      });
      wrap.insertBefore(head, before);
      /** @type {DocGroup} */
      const g = {
        docRef: d, head, meta, pages: info.perPage, shown: 0, more: null, lastRow: null,
      };
      groups.set(d.hash, g);
      showPages(g, kept.pagesShown.get(d.hash) ?? RESULT_PAGES_PER_DOC);
    };

    const syncMoreDocs = () => {
      if (!restDocs.length) {
        if (moreDocs) moreDocs.remove();
        moreDocs = null;
        return;
      }
      if (!moreDocs) {
        const button = document.createElement('button');
        button.className = 'scribe-library-rmore';
        button.type = 'button';
        button.style.paddingLeft = '16px';
        button.addEventListener('click', () => {
          kept.moreDocs = true;
          for (const info of restDocs.splice(0)) appendGroup(info, button);
          syncMoreDocs();
          pump(true);
        });
        wrap.appendChild(button);
        moreDocs = button;
      }
      moreDocs.textContent = `+ ${restDocs.length} more document${restDocs.length === 1 ? '' : 's'}`;
    };

    /**
     * Append a row for a matching subfolder.
     * @param {string} dir
     */
    const appendFolderRow = (dir) => {
      const row = document.createElement('div');
      row.className = 'scribe-library-row folder';
      row.dataset.row = 'folder';
      row.dataset.path = `${dir}/`;
      const nm = document.createElement('span');
      nm.className = 'nm';
      const icon = document.createElement('span');
      icon.className = 'fi';
      icon.innerHTML = folderGlyph;
      const title = document.createElement('span');
      title.className = 't';
      appendMarked(title, dir.split('/').pop() || dir, query);
      title.title = dir;
      nm.append(icon, title);
      row.appendChild(nm);
      /** @type {ListRow} */
      const r = {
        kind: 'folder', relPath: dir, entry: null, row,
      };
      wrap.appendChild(row);
      rows.splice(row.previousElementSibling ? rowIndexAfter(row.previousElementSibling) : 0, 0, r);
      wireRow(r);
    };

    /**
     * Insert a row for a document matched only by name.
     * @param {string} relPath
     * @param {import('./libraryStore.js').LibraryDocEntry} entry
     * @param {?Element} before
     */
    const appendFileRow = (relPath, entry, before) => {
      const row = document.createElement('div');
      row.className = 'scribe-library-row';
      row.dataset.row = 'file';
      row.dataset.path = relPath;
      const nm = document.createElement('span');
      nm.className = 'nm';
      const title = document.createElement('span');
      title.className = 't';
      appendMarked(title, titleOf(relPath), query);
      title.title = relPath;
      nm.appendChild(title);
      row.appendChild(nm);
      const where = document.createElement('span');
      where.className = 'where';
      where.textContent = dirOf(relPath) || rootName();
      row.appendChild(where);
      ring(row, relPath, entry);
      /** @type {ListRow} */
      const r = {
        kind: 'file', relPath, entry, hash: entry.hash, row,
      };
      wrap.insertBefore(row, before);
      rows.splice(row.previousElementSibling ? rowIndexAfter(row.previousElementSibling) : 0, 0, r);
      wireRow(r);
    };

    /**
     * Append rows for documents matched only by name.
     * @param {Array<[string, import('./libraryStore.js').LibraryDocEntry]>} items
     */
    const appendFileRun = (items) => {
      const shownNow = kept.moreFiles ? items : items.slice(0, RESULT_FILE_LIMIT);
      for (const [relPath, entry] of shownNow) appendFileRow(relPath, entry, null);
      const rest = items.slice(shownNow.length);
      if (!rest.length) return;
      const button = document.createElement('button');
      button.className = 'scribe-library-rmore';
      button.type = 'button';
      button.style.paddingLeft = '16px';
      button.textContent = `+ ${rest.length} more file${rest.length === 1 ? '' : 's'}`;
      button.addEventListener('click', () => {
        kept.moreFiles = true;
        for (const [relPath, entry] of rest) appendFileRow(relPath, entry, button);
        button.remove();
      });
      wrap.appendChild(button);
    };

    /**
     * Append a non-interactive row for a non-PDF file.
     * @param {string} relPath
     */
    const appendOtherRow = (relPath) => {
      const row = document.createElement('div');
      row.className = 'scribe-library-row other';
      row.title = 'Not a PDF — Scribe can’t open it';
      const nm = document.createElement('span');
      nm.className = 'nm';
      const title = document.createElement('span');
      title.className = 't';
      appendMarked(title, titleOf(relPath), query);
      nm.appendChild(title);
      row.appendChild(nm);
      wrap.appendChild(row);
    };

    /**
     * Documents with matching pages from the exact and ranked content passes.
     * @type {Array<{docRef: DocGroup['docRef'], perPage: ListedPage[]}>}
     */
    const contentDocs = [];
    let tierPages = 0;
    if (getStore() && response) {
      const seen = new Map();
      for (const info of tiesByName(
        /** @type {Array<NonNullable<ReturnType<typeof docInfo>>>} */ (response.docs.map(docInfo).filter(Boolean)),
        (d) => d.perPage[0],
        (d) => d.docRef.relPath,
      )) {
        contentDocs.push(info);
        seen.set(info.docRef.hash, info);
      }
      if (content?.tiers) {
        for (const info of tiesByName(
          /** @type {Array<NonNullable<ReturnType<typeof docInfo>>>} */ (content.tiers.docs.map(docInfo).filter(Boolean)),
          (d) => d.perPage[0],
          (d) => d.docRef.relPath,
        )) {
          tierPages += info.perPage.length;
          const have = seen.get(info.docRef.hash);
          if (have) have.perPage.push(...info.perPage);
          else {
            contentDocs.push(info);
            seen.set(info.docRef.hash, info);
          }
        }
      }
    }
    /**
     * Append document groups up to the shared visible limit.
     * @param {Array<{docRef: DocGroup['docRef'], perPage: ListedPage[]}>} docs
     */
    const appendGroups = (docs) => {
      const shownNow = kept.moreDocs ? docs : docs.slice(0, Math.max(0, RESULT_DOC_LIMIT - groups.size));
      for (const info of shownNow) appendGroup(info, moreDocs);
      restDocs.push(...docs.slice(shownNow.length));
      syncMoreDocs();
    };

    if (tab === 'names') {
      for (const dir of listed.dirs) appendFolderRow(dir);
      appendFileRun(listed.docs);
      for (const relPath of listed.others) appendOtherRow(relPath);
    } else if (tab === 'contents') {
      appendGroups(contentDocs);
    } else {
      const contentPaths = new Set(contentDocs.map((d) => d.docRef.relPath));
      const wordStart = (/** @type {string} */ p) => startsWords(p, query);
      for (const dir of listed.dirs) if (wordStart(dir)) appendFolderRow(dir);
      const dual = contentDocs.filter((d) => listedDocs.has(d.docRef.relPath) && wordStart(d.docRef.relPath));
      const dualSet = new Set(dual);
      appendGroups(dual);
      appendFileRun(listed.docs.filter(([p]) => !contentPaths.has(p) && wordStart(p)));
      appendGroups(contentDocs.filter((d) => !dualSet.has(d)));
      for (const dir of listed.dirs) if (!wordStart(dir)) appendFolderRow(dir);
      appendFileRun(listed.docs.filter(([p]) => !contentPaths.has(p) && !wordStart(p)));
    }
    // Timing tools outside the app read `paintedAt` as the moment the answer painted, and `tierPages` and `tiersAt` once the ranked pass is in.
    wrap.dataset.paintedAt = String(performance.now());
    if (content && content.tiers !== undefined) {
      wrap.dataset.tierPages = String(tierPages);
      wrap.dataset.tiersAt = String(performance.now());
    }
    pump();

    /** @type {?HTMLElement} */
    let emptyEl = null;
    /** Render or clear the empty-state message for the results list. */
    const fillEmpty = () => {
      const settledHere = tab === 'names' || !content || content.settled;
      if (rows.length || !settledHere) {
        emptyEl?.remove();
        emptyEl = null;
        return;
      }
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.className = 'scribe-library-empty miss';
        wrap.appendChild(emptyEl);
      }
      const line = document.createElement('div');
      line.className = 't';
      const queryShown = /["“”„‟＂]/.test(query) ? query : `“${query}”`;
      if (tab !== 'names' && content?.error) {
        line.textContent = `Search failed for ${queryShown}, so no matches are shown: ${content.error}`;
        emptyEl.replaceChildren(line);
        return;
      }
      if (tab === 'contents' && !content) {
        const key = document.createElement('kbd');
        key.textContent = '↵';
        line.append('Press ', key, ' to search document contents.');
        emptyEl.replaceChildren(line);
        return;
      }
      const what = tab === 'names' ? 'No files or folders match' : tab === 'contents' ? 'No pages contain' : 'No files or pages match';
      line.textContent = `${what} ${queryShown}${tab !== 'names' && indexing() ? ' yet · indexing…' : ''}`;
      if (tab !== 'names') {
        const unindexed = pausedUnindexed();
        if (unindexed) {
          const resume = document.createElement('button');
          resume.type = 'button';
          resume.className = 'scribe-library-retry';
          resume.textContent = 'Resume';
          resume.addEventListener('click', (e) => {
            e.stopPropagation();
            resumeIndexing();
          });
          line.append(` · ${unindexed} document${unindexed === 1 ? '' : 's'} not indexed `, resume);
        }
        const {
          paths, noText, lowQuality, running,
        } = unsearchable();
        if (running) line.append(' · recognizing…');
        else if (noText + lowQuality) {
          const pages = noText + lowQuality;
          const go = document.createElement('button');
          go.type = 'button';
          go.className = 'scribe-library-retry';
          go.textContent = 'Recognize';
          go.addEventListener('click', (e) => {
            e.stopPropagation();
            recognize(paths);
          });
          const kind = noText && lowQuality ? 'missing or low-quality text' : noText ? 'missing or incomplete text' : 'incomplete or low-quality text';
          line.append(` · ${pages} page${pages === 1 ? '' : 's'} with ${kind} `, go);
        }
      }
      emptyEl.replaceChildren(line);
    };
    fillEmpty();

    if (activeKey !== null) {
      const at = rows.findIndex((r) => keyOf(r) === activeKey || (activeKey.startsWith('file:') && r.kind === 'page' && `file:${r.relPath}` === activeKey));
      if (at >= 0) {
        active = at;
        rows[at].row.classList.add('on');
      }
    }
    if (scrollTop) scroller().scrollTop = scrollTop;

    let listScrollTop = scrollTop;
    view = {
      key: answer.key,
      query,
      tab,
      wrap,
      snapshot: () => {
        listScrollTop = scroller().scrollTop;
      },
      scrollTopKept: () => listScrollTop,
      activeKey: () => (active >= 0 ? keyOf(rows[active]) : null),
      thumbs: () => thumbs,
      attach: () => {
        scroller().scrollTop = listScrollTop;
      },
      repump: () => {
        if (myGen !== resultsGen || !rasterless.length) return;
        thumbQueue.push(...rasterless.splice(0));
        pump();
      },
      empty: fillEmpty,
      counts: () => {
        if (!content) return null;
        if (content.error) {
          return {
            total: 0, bounded: false, bound: 0, settled: true,
          };
        }
        if (!response) return null;
        return {
          total: response.matches + (content.tiers ? content.tiers.docs.reduce((sum, d) => sum + matchesOn(d.pages), 0) : 0),
          bounded: response.bounded,
          bound: response.bound,
          settled: content.settled,
        };
      },
      focus: () => {
        if (!rows.length) return false;
        pickRow(Math.max(0, active));
        return true;
      },
      dispose: () => {
        resultsGen++;
        sessions.rasterListeners.delete(onRaster);
      },
    };
    syncBar();
  };

  return {
    render: renderResults,

    /** Capture scroll state before the host clears the surface, so a reattach can restore it. */
    snapshot: () => {
      if (view && view.wrap.isConnected) view.snapshot();
    },

    /** Drop the retained view and abandon its in-flight row work. */
    dispose: () => {
      if (!view) return;
      view.dispose();
      view = null;
    },

    /** Retry the rows left blank at pump time, after rasters landed elsewhere. */
    repump: () => view?.repump(),

    /** Refresh the empty-state message in the results list. */
    syncEmpty: () => view?.empty(),

    /**
     * Return match counts for the displayed content results.
     * Returns null when no content result is shown.
     */
    counts: () => view?.counts() ?? null,

    /**
     * Move keyboard focus to the results list.
     * Selects the active row, or the first row when none is active.
     * @returns {boolean} Whether the results list is visible and has a row to focus.
     */
    focusList: () => !!view && view.wrap.isConnected && view.focus(),
  };
}
