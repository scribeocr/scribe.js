import scribeLib from '../../scribe.js';
import { writeSavedDoc } from '../../js/export/writeSavedDoc.js';
import { selectOcrPages } from '../../js/pdf/ocrPageSelection.js';
import { TEXT_MARKUP_ANNOT_TYPES } from '../../js/addHighlights.js';
import { detectImageFormat } from '../../js/utils/imageUtils.js';

/**
 * @typedef {Object} LiveDoc
 * @property {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @property {(recognized: boolean) => Promise<void>} [checkpoint] - Sidecar save hook present when a viewer tab owns the document.
 *   Records completed OCR when `recognized` is true.
 */
import { openDocumentFromFile, filesNamedForPdf } from '../js/controls/tools.js';
import { poolRoom } from '../../js/pdfWorkerPool.js';
import { hashBytes, pageEditKeyOf, previewKeysOf } from './libraryStore.js';
import { openLibraryDoc } from './libraryDocLoads.js';

/** Byte budget past which no additional source file starts while another is in flight. */
const IN_FLIGHT_BYTES = 256 * 1024 * 1024;

const THUMB_WIDTH = 300;
/** Stored page rasters stand in for the live preview, so they need its pane width rather than thumbnail width. */
export const PAGE_RASTER_WIDTH = 900;
/** WebP quality for pages routed lossy. In Chromium, quality 1.0 switches the encoder to lossless, so 0.9 is the top lossy setting. */
export const RASTER_LOSSY_QUALITY = 0.9;
/**
 * Byte cap for a lossless page raster. A page past it re-encodes lossy.
 * Catches gradient-heavy synthetic pages, which the geometry rule cannot see, and every photograph when a page comes without statistics.
 */
export const RASTER_LOSSLESS_CAP = 250 * 1024;
/** Page-area fraction covered by a single image at or above which a page's raster encodes lossy. */
const RASTER_LOSSY_IMAGE_FRAC = 0.2;

/**
 * Render one page's stored raster, a 900px WebP.
 * Synthetic pages (text, vector art) encode lossless, photographic ones lossy.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @param {number} n
 * @returns {Promise<?Blob>} The encoded raster, or null when the page cannot be rendered.
 */
export const renderPageRaster = async (doc, n) => {
  const stats = doc.inputData.pageStats?.[n];
  // Image-coverage geometry rather than readable-text detection, because what makes lossless win is a synthetic render.
  // A Type3 or outline-text page has no readable characters yet encodes like a text page.
  // Without the geometry, as for a document with no records file yet, a page encodes lossless and the byte cap below catches the photographs.
  const lossy = !!stats && stats.largestImageFrac >= RASTER_LOSSY_IMAGE_FRAC;
  const blob = await doc.images.renderThumbnail(n, PAGE_RASTER_WIDTH, lossy ? RASTER_LOSSY_QUALITY : 1.0, true, 'webp');
  if (blob && !lossy && blob.size > RASTER_LOSSLESS_CAP) {
    return (await doc.images.renderThumbnail(n, PAGE_RASTER_WIDTH, RASTER_LOSSY_QUALITY, true, 'webp')) ?? blob;
  }
  return blob;
};

/** The description of a cover that pictures the file's own first page, neither rotated nor edited. */
export const PRISTINE_COVER = ':0:0:';

/**
 * Describe what a cover of the document pictures, as a string that changes only when the cover would.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @returns {Promise<string>}
 */
export const coverOf = async (doc) => {
  const pm = doc.pageMetrics[0];
  if (!pm) return 'blank';
  const editKey = await pageEditKeyOf(doc, 0);
  const markup = (doc.annotations?.pages?.[0] || []).filter((a) => a.type == null || TEXT_MARKUP_ANNOT_TYPES.has(a.type));
  const markupHash = markup.length ? await hashBytes(new TextEncoder().encode(JSON.stringify(markup)).buffer) : '';
  const ownPage = (pm?.sourceId ?? doc.images.primarySourceId) === doc.images.primarySourceId;
  if (ownPage) return `:${pm?.sourcePageN ?? 0}:${pm?.rotation || 0}:${editKey}${markupHash ? `:m${markupHash}` : ''}`;
  const origin = doc._savedOrigins.get(/** @type {number} */ (pm.sourceId));
  return `${origin?.key ?? 'unsaved'}:${origin?.pages.indexOf(pm.sourcePageN ?? 0) ?? 0}:${pm?.rotation || 0}:${editKey}${markupHash ? `:m${markupHash}` : ''}`;
};

/**
 * Render the document's first page as its cover, turned as the page is rotated.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @returns {Promise<?Blob>} The cover, or null when the page cannot be rendered.
 */
export const renderCover = async (doc) => {
  const pm = doc.pageMetrics[0];
  if (!pm) {
    // Return a blank white image so deleting all pages overwrites any previous cover on the card.
    const sheet = new OffscreenCanvas(THUMB_WIDTH, Math.round(THUMB_WIDTH * 11 / 8.5));
    const sheetCtx = /** @type {OffscreenCanvasRenderingContext2D} */ (sheet.getContext('2d'));
    sheetCtx.fillStyle = '#fff';
    sheetCtx.fillRect(0, 0, sheet.width, sheet.height);
    return sheet.convertToBlob({ type: 'image/jpeg', quality: 0.6 });
  }
  const rotation = pm?.rotation || 0;
  const sideways = rotation % 180 !== 0;
  const width = sideways ? Math.round(THUMB_WIDTH * (pm.dims.width / pm.dims.height)) : THUMB_WIDTH;
  const width300 = doc.images.pdfDims300[0]?.width;
  // `renderThumbnail` omits text markup, so PDF covers render via `renderPageImage`.
  /** @param {'jpeg'|'webp'} format @param {number} quality @returns {Promise<?Blob>} */
  const render = async (format, quality) => {
    if (!width300) return doc.images.renderThumbnail(0, width, quality, true, format);
    const result = await doc.images.renderPageImage(0, { dpi: 300 * (width / width300), format, quality });
    return result.ok && result.bytes ? new Blob([result.bytes], { type: `image/${detectImageFormat(result.bytes)}` }) : null;
  };
  if (!rotation) return render('jpeg', 0.6);
  // A turned page is rendered lossless, so the JPEG encoding after the turn is its only lossy one.
  const page = await render('webp', 1.0);
  if (!page) return null;
  const bitmap = await createImageBitmap(page);
  const canvas = new OffscreenCanvas(sideways ? bitmap.height : bitmap.width, sideways ? bitmap.width : bitmap.height);
  const ctx = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d'));
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(rotation * Math.PI / 180);
  ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
  bitmap.close();
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.6 });
};

/**
 * Record the import's text verdict and per-mode OCR page counts on a manifest entry.
 * @param {import('./libraryStore.js').LibraryDocEntry} entry
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 */
const recordTextSignals = (entry, doc) => {
  const stats = doc.inputData.pageStats;
  const pdfType = doc.inputData.pdfType ?? null;
  entry.pdfType = pdfType;
  entry.ocrShallow = stats ? selectOcrPages(stats, pdfType, 'autoShallow').filter(Boolean).length : 0;
  entry.ocrDeep = stats ? selectOcrPages(stats, pdfType, 'autoDeep').filter(Boolean).length : 0;
};

/**
 * A task on the index lanes.
 * @typedef {{relPath: string, kind: 'ingest'|'verify', resetSidecar?: boolean, added?: boolean, ocrName?: string}} IndexTask
 *   `ocrName` names the text file the app copied in beside the document, which the directory's listing may predate.
 */

export class LibraryIngest {
  /**
   * Maximum idle time (ms) without per-page import progress before ingest aborts the document.
   */
  static stallTimeoutMs = 240 * 1000;

  /** The most index and verify tasks running at once, excluding closed documents waiting on the search worker. */
  static maxInFlight = 4;

  /** The count of closed documents waiting on the search worker at which no new task starts. */
  static maxIndexing = 4;

  /**
   * @param {import('./libraryStore.js').LibraryStore} store
   * @param {import('./libraryStore.js').LibraryManifest} manifest - Shared with the caller and mutated in place.
   * @param {Object} callbacks
   * @param {ReturnType<typeof import('./search/searchClient.js').createSearchClient>} callbacks.engine
   * @param {(state: {done: number, total: number, current: string, kind?: string, pageDone?: number, pageTotal?: number}) => void} [callbacks.onProgress]
   *    `kind` names the running task; recognition tasks also report page progress.
   *    `done` and `total` count index and verify tasks together, and recognition tasks separately.
   *    An empty `current` marks the end of a run and reports the index lanes' counts.
   * @param {(relPath: string) => void} [callbacks.onDocDone] - Fires after a document reaches a terminal status.
   * @param {(explicit: boolean) => boolean} [callbacks.recognizeGate] - Permission check before each recognition task.
   *    `explicit` is true for a request made this session, false for one resumed from the manifest.
   *    Omitting it disables recognition entirely.
   * @param {() => string[]} [callbacks.langs] - Recognition languages.
   * @param {() => ('speed'|'quality')} [callbacks.recognizeMode] - Recognition speed, passed to `recognize()` as `mode`.
   * @param {(hash: string) => (LiveDoc | null | Promise<LiveDoc | null>)} [callbacks.liveDoc] - The copy of a document already open, so recognition runs on it rather than a second copy.
   *    A tab-owned copy comes with `checkpoint`, which persists it through that tab.
   *    A copy without one is handed over until `releaseLiveDoc`.
   * @param {(hash: string, doc: import('../../js/containers/scribeDoc.js').ScribeDoc) => void} [callbacks.releaseLiveDoc] - Hands a copy taken through `liveDoc` back once recognition is over.
   * @param {(doc: import('../../js/containers/scribeDoc.js').ScribeDoc) => void} [callbacks.redrawLive] - Redraws any viewer tab showing `doc` after an aborted or failed run rolls back.
   * @param {import('./docSession.js').DocSessions} [callbacks.sessions] - The registry whose stored page thumbnails a copy opened for recognition is given, since a tab can adopt that copy.
   * @param {(walking: boolean) => void} [callbacks.onWalk] - Fires with true as each walk starts, and with false once none is running or waiting.
   */
  constructor(store, manifest, {
    engine, onProgress, onDocDone, recognizeGate, langs, recognizeMode, liveDoc, releaseLiveDoc, redrawLive, sessions, onWalk,
  }) {
    this.store = store;
    this.manifest = manifest;
    this.engine = engine;
    this.onProgress = onProgress;
    this.onDocDone = onDocDone;
    this.onWalk = onWalk;
    /** @type {?Promise<void>} The walk currently under way. */
    this.walking = null;
    /** @type {?Promise<void>} The walk that runs after the one under way, for the calls made during it. */
    this.walkAfter = null;
    /** Whether a walk has listed the whole root folder since this queue was made. */
    this.walked = false;
    /**
     * Subfolders the last finished walk could not list, by path, each with its error.
     * @type {Map<string, unknown>}
     */
    this.unreadable = new Map();
    this.recognizeGate = recognizeGate || null;
    this.langs = langs || null;
    this.recognizeMode = recognizeMode || null;
    this.liveDoc = liveDoc || null;
    this.releaseLiveDoc = releaseLiveDoc || null;
    this.redrawLive = redrawLive || null;
    this.sessions = sessions || null;
    /**
     * The document a recognition task is running on, while one runs.
     * A viewer tab opening that document mid-run adopts this copy through `adoptRecognizing`, so the run and the tab never hold two copies.
     * @type {?{hash: string, doc: ?import('../../js/containers/scribeDoc.js').ScribeDoc, inTab: boolean, adopted: boolean, abort: () => void}}
     */
    this.recognizing = null;
    /**
     * How the last recognition task ended, for the view to read at `onDocDone`.
     * @type {?{relPath: string, outcome: 'done'|'stopped'|'failed'}}
     */
    this.recognized = null;
    /**
     * Explicit per-document index requests.
     * Each path appears at most once across `userLane` and `discoveryLane`.
     * @type {IndexTask[]}
     */
    this.userLane = [];
    /** @type {IndexTask[]} Bulk index tasks from scans, index rebuilds, and added files. */
    this.discoveryLane = [];
    /** @type {Array<{relPath: string, kind: 'recognize', explicit: boolean}>} Text recognition, drained after the index lanes and gated separately. */
    this.recognizeLane = [];
    this.running = false;
    /** Index and verify tasks started since the index lanes last drained. */
    this.done = 0;
    /** Recognition tasks started since `recognizeLane` last drained. */
    this.recognizeDone = 0;
    /** Whether bulk indexing (`discoveryLane`) is paused by the user. */
    this.bulkPaused = false;
    /** When set, start() stops draining after the in-flight task, so a folder operation can run against a quiet queue. */
    this.paused = false;
    /**
     * When set, start() stops draining after the in-flight task, as with `paused`.
     * A rebuild of the index sets it, since folder operations clear `paused` when they end.
     */
    this.held = false;
    /** @type {?Promise<void>} Settles once the running loop has ended and written what it had pending. */
    this.settling = null;
    /** Whether `close` has ended this queue. */
    this.closed = false;
    /**
     * The tasks in flight, in the order they started.
     * `bulk` is true when the task came from `discoveryLane`.
     * `size` is the source file's size as the manifest records it.
     * `workers` is how many PDF workers the document opens with.
     * `leasing` stays true until the document has taken them from the pool.
     * `indexing` is true once the document is closed and only the search worker's add is awaited.
     * @type {Array<{relPath: string, kind: 'ingest'|'verify'|'recognize', bulk: boolean, size: number, workers: number, leasing: boolean, indexing: boolean, ocrName?: string}>}
     */
    this.inFlight = [];
    /** @type {?(() => void)} Wakes the running loop when new work is queued while tasks are in flight. */
    this.wake = null;
    /**
     * Cached directory handle and lowercase-sorted `[lower, name]` entries per relative directory path.
     * @type {Map<string, Promise<{dir: FileSystemDirectoryHandle, names: Array<[string, string]>}>>}
     */
    this.dirNames = new Map();
    /**
     * Lazy lookup of `'missing'` manifest entries by hash, cleared to `null` when entries move or go missing.
     * @type {?Map<string, Array<[string, import('./libraryStore.js').LibraryDocEntry]>>}
     */
    this.missing = null;
    /**
     * Content hashes of documents currently being saved by a viewer tab.
     * @type {Set<string>}
     */
    this.savesInFlight = new Set();
    // The manifest on disk never calls a document indexed while the search index still holds it unwritten.
    store.beforeManifestWrite = () => engine.flush();
    engine.onLost = (hashes) => {
      const lost = new Set(hashes);
      const queued = new Set([...this.userLane, ...this.discoveryLane].map((t) => t.relPath));
      for (const [relPath, entry] of Object.entries(this.manifest.docs)) {
        if (entry.status !== 'indexed' || !lost.has(entry.hash)) continue;
        entry.status = 'pending';
        if (!queued.has(relPath)) this.discoveryLane.push({ relPath, kind: 'ingest' });
      }
      this.start();
    };
  }

  /** The task that started last among those in flight. */
  get current() {
    return this.inFlight[this.inFlight.length - 1] ?? null;
  }

  /**
   * Diff the folder against the manifest, queueing the work that new, vanished, and changed files imply.
   * An entry left `pending` by an interrupted ingest re-enqueues here, which is what makes the queue resumable across reloads.
   * One walk runs at a time, and a call made during a walk is answered by a walk that starts after it.
   * @returns {Promise<void>}
   * @throws {DOMException} When the root folder cannot be listed, in which case nothing is applied.
   */
  scan() {
    if (this.walking) {
      // The walk under way may already have passed folders that changed since the call.
      this.walkAfter ??= this.walking.catch(() => {}).then(() => {
        this.walkAfter = null;
        return this.scan();
      });
      return this.walkAfter;
    }
    const walking = this._walk().finally(() => {
      this.walking = null;
      if (!this.walkAfter) this.onWalk?.(false);
    });
    this.walking = walking;
    this.onWalk?.(true);
    return walking;
  }

  /** List the whole root folder, then apply what it holds to the manifest and the queue in one turn. */
  async _walk() {
    await this.store.details?.refresh().catch(() => {});
    /** @type {Map<string, {relPath: string, size: number, mtime: number}>} */
    const files = new Map();
    /** @type {Set<string>} */
    const dirs = new Set();
    /** @type {Set<string>} */
    const others = new Set();
    /** @type {Map<string, unknown>} */
    const unreadable = new Map();
    /** @type {Set<string>} */
    const unreadFiles = new Set();
    for await (const f of this.store.listFiles()) {
      if (f.kind === 'dir') dirs.add(f.relPath);
      else if (f.kind === 'other') others.add(f.relPath);
      else if (f.kind === 'file') files.set(f.relPath, f);
      else if (f.kind === 'unread') {
        if (dirs.has(f.relPath)) unreadable.set(f.relPath, f.error);
        else unreadFiles.add(f.relPath);
      } else {
        const inside = `${f.relPath}/`;
        for (const found of [files, dirs, others, unreadable, unreadFiles]) {
          for (const p of found.keys()) if (p === f.relPath || p.startsWith(inside)) found.delete(p);
        }
      }
    }
    const queued = new Set([...this.userLane, ...this.discoveryLane].map((t) => t.relPath));
    for (const t of this.inFlight) if (t.kind !== 'recognize') queued.add(t.relPath);
    /** Hash by path for indexed documents confirmed unchanged on disk. @type {Map<string, string>} */
    const current = new Map();
    for (const f of files.values()) {
      const entry = this.manifest.docs[f.relPath];
      if (!entry) {
        this.manifest.docs[f.relPath] = {
          hash: '',
          size: f.size,
          mtime: f.mtime,
          pageCount: 0,
          added: Date.now(),
          lastOpened: 0,
          status: 'pending',
        };
        this.discoveryLane.push({ relPath: f.relPath, kind: 'ingest' });
      } else if (entry.status === 'pending') {
        if (!queued.has(f.relPath)) this.discoveryLane.push({ relPath: f.relPath, kind: 'ingest' });
      } else if (entry.status === 'missing') {
        // The file is back at its old path.
        entry.status = entry.hash ? 'indexed' : 'pending';
        if (!queued.has(f.relPath)) this.discoveryLane.push({ relPath: f.relPath, kind: entry.hash ? 'verify' : 'ingest' });
      } else if (entry.status === 'error' && entry.errorKind === 'interrupted' && !entry.retried) {
        // A crash or timeout is worth one automatic retry.
        // A deterministic parse failure would just fail again.
        entry.retried = true;
        entry.status = 'pending';
        if (!queued.has(f.relPath)) this.discoveryLane.push({ relPath: f.relPath, kind: 'ingest' });
      } else if (entry.size !== f.size || entry.mtime !== f.mtime) {
        if (!queued.has(f.relPath)) this.discoveryLane.push({ relPath: f.relPath, kind: 'verify' });
      } else if (entry.status === 'indexed' && entry.hash) {
        current.set(f.relPath, entry.hash);
      }
      // A recognition request survives a reload, so it resumes here as non-explicit work that waits for an idle machine.
      if (entry?.ocrQueued && !this.recognizeLane.some((r) => r.relPath === f.relPath)) {
        this.recognizeLane.push({ relPath: f.relPath, kind: 'recognize', explicit: false });
      }
    }
    // A new PDF that cannot be read is listed and queued, so its ingest records the failure.
    for (const relPath of unreadFiles) {
      // A known one keeps its record, since a verify would mark it missing.
      if (this.manifest.docs[relPath]) continue;
      this.manifest.docs[relPath] = {
        hash: '', size: 0, mtime: 0, pageCount: 0, added: Date.now(), lastOpened: 0, status: 'pending',
      };
      this.discoveryLane.push({ relPath, kind: 'ingest' });
    }
    const unreadInside = [...unreadable.keys()].map((d) => `${d}/`);
    /** @type {Set<string>} */
    const gone = new Set();
    for (const [relPath, entry] of Object.entries(this.manifest.docs)) {
      if (files.has(relPath) || unreadFiles.has(relPath) || entry.status === 'missing' || unreadInside.some((d) => relPath.startsWith(d))) continue;
      entry.status = 'missing';
      gone.add(relPath);
    }
    // Prune vanished paths except `t.added`, since a file added mid-walk is not in `files` until the next walk.
    if (gone.size) {
      this.discoveryLane = this.discoveryLane.filter((t) => t.added || !gone.has(t.relPath));
      this._releaseIdlePause();
    }
    for (const p of this.manifest.dirs ?? []) if (unreadInside.some((d) => p.startsWith(d))) dirs.add(p);
    for (const p of this.manifest.others ?? []) if (unreadInside.some((d) => p.startsWith(d))) others.add(p);
    this.manifest.dirs = [...dirs].sort();
    this.manifest.others = [...others].sort();
    this.unreadable = unreadable;
    this.walked = true;
    this.dirNames.clear();
    this.missing = null;
    await this.store.details?.fillHashes(current).catch(() => {});
    // Callers treat a rejected scan as an unreadable root folder.
    await this.store.writeManifest(this.manifest).catch(() => {});
    this.store.trimDue = true;
  }

  /**
   * Queue one document for (re-)ingest, creating or resetting its manifest entry.
   * A plain ingest leaves any existing sidecar in place and reads the entry's edit and recognition marks back from it.
   * `resetSidecar` is the revert path, which removes the sidecar.
   * @param {string} relPath
   * @param {{size?: number, mtime?: number}} [info]
   * @param {{resetSidecar?: boolean, writeManifest?: boolean, bulk?: boolean, ocrName?: string}} [opts] - `bulk` queues on `discoveryLane` so `bulkPaused` holds it.
   *   `ocrName` names the text file the caller has just copied in beside the document.
   */
  async enqueue(relPath, info = {}, {
    resetSidecar = false, writeManifest = true, bulk = false, ocrName = undefined,
  } = {}) {
    const existing = this.manifest.docs[relPath];
    /** @type {import('./libraryStore.js').LibraryDocEntry} */
    const entry = {
      hash: existing?.hash || '',
      size: info.size ?? existing?.size ?? 0,
      mtime: info.mtime ?? existing?.mtime ?? 0,
      pageCount: existing?.pageCount ?? 0,
      added: existing?.added ?? Date.now(),
      lastOpened: existing?.lastOpened ?? 0,
      status: 'pending',
    };
    if (existing?.order !== undefined) entry.order = existing.order;
    // A recognition queued for the document survives its re-index, as the queue itself does.
    if (existing?.ocrQueued) entry.ocrQueued = true;
    this.manifest.docs[relPath] = entry;
    // An explicit request lists the directory again, so a text file put beside the document since the last listing is found.
    if (!bulk) this.dirNames.delete(relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '');
    if (writeManifest) await this.store.writeManifest(this.manifest);
    this.store.trimDue = true;
    const asked = this.userLane.find((t) => t.relPath === relPath);
    const found = this.discoveryLane.findIndex((t) => t.relPath === relPath);
    if (bulk) {
      if (asked || found >= 0) return;
      const at = this.discoveryLane.findIndex((t) => !t.added);
      this.discoveryLane.splice(at < 0 ? this.discoveryLane.length : at, 0, {
        relPath, kind: 'ingest', added: true, ocrName,
      });
      return;
    }
    if (found >= 0) this.discoveryLane.splice(found, 1);
    if (asked) asked.resetSidecar = asked.resetSidecar || resetSidecar;
    else this.userLane.push({ relPath, kind: 'ingest', resetSidecar });
  }

  /**
   * Queue a document for text recognition. Its manifest flag makes the request survive a reload.
   * @param {string} relPath
   * @param {{writeManifest?: boolean}} [opts]
   */
  async enqueueRecognize(relPath, { writeManifest = true } = {}) {
    const entry = this.manifest.docs[relPath];
    if (!entry || !entry.hash) return;
    entry.ocrQueued = true;
    delete entry.ocrError;
    if (writeManifest) await this.store.writeManifest(this.manifest);
    if (!this.recognizeLane.some((r) => r.relPath === relPath)) this.recognizeLane.push({ relPath, kind: 'recognize', explicit: true });
  }

  /** Queue every indexed, waiting and failed document for a rebuild of the index. */
  enqueueRebuild() {
    this.bulkPaused = false;
    this.done = 0;
    const asked = new Set(this.userLane.map((t) => t.relPath));
    /** @type {typeof this.discoveryLane} */
    const tasks = [];
    for (const [relPath, entry] of Object.entries(this.manifest.docs)) {
      if (asked.has(relPath) || (entry.status !== 'indexed' && entry.status !== 'pending' && entry.status !== 'error')) continue;
      if (entry.status !== 'error' && entry.hash) entry.checkHash = true;
      entry.status = 'pending';
      delete entry.retried;
      tasks.push({ relPath, kind: 'ingest' });
      asked.add(relPath);
    }
    this.discoveryLane = [...this.discoveryLane.filter((t) => !asked.has(t.relPath)), ...tasks];
    this.store.trimDue = true;
  }

  /**
   * End the queue of a root folder that is closing.
   * Nothing further starts, and a document being indexed is left pending.
   */
  close() {
    this.closed = true;
    this.cancel();
  }

  /**
   * Discard every queued lane and abort the recognition in flight.
   * An index or verify in flight still finishes.
   */
  cancel() {
    this.userLane.length = 0;
    this.discoveryLane.length = 0;
    this.cancelRecognize();
  }

  /** Drop every queued recognition and abort the one in flight. */
  cancelRecognize() {
    for (const r of this.recognizeLane) {
      const entry = this.manifest.docs[r.relPath];
      if (entry) delete entry.ocrQueued;
    }
    this.recognizeLane.length = 0;
    this.recognizing?.abort();
  }

  /**
   * Take one document out of the recognition queue, and abort its run if it is the one in flight.
   * @param {string} relPath
   * @returns {boolean} Whether a run was aborted.
   */
  dropRecognize(relPath) {
    this.recognizeLane = this.recognizeLane.filter((r) => r.relPath !== relPath);
    const entry = this.manifest.docs[relPath];
    if (entry) delete entry.ocrQueued;
    if (this.recognizing && this.inFlight.some((t) => t.kind === 'recognize' && t.relPath === relPath)) {
      this.recognizing.abort();
      return true;
    }
    return false;
  }

  /**
   * Remove waiting tasks for `relPath` from every lane.
   * @param {string} relPath
   */
  dropQueued(relPath) {
    this.userLane = this.userLane.filter((t) => t.relPath !== relPath);
    this.discoveryLane = this.discoveryLane.filter((t) => t.relPath !== relPath);
    this.recognizeLane = this.recognizeLane.filter((r) => r.relPath !== relPath);
    this._releaseIdlePause();
  }

  /** Clear `bulkPaused` once no bulk task is queued or in flight. */
  _releaseIdlePause() {
    if (this.bulkPaused && !this.discoveryLane.length && !this.inFlight.some((t) => t.bulk)) this.bulkPaused = false;
  }

  /**
   * Re-key queued work after an in-app directory rename, so pending tasks follow their files.
   * @param {string} oldDir
   * @param {string} newDir
   */
  renameDirPrefix(oldDir, newDir) {
    const oldPrefix = `${oldDir}/`;
    this._rekeyTasks((p) => (p.startsWith(oldPrefix) ? newDir + p.slice(oldDir.length) : p));
  }

  /**
   * Re-key queued work after one document moved in the app, so its pending task follows it.
   * @param {string} oldPath
   * @param {string} newPath
   */
  rekeyPath(oldPath, newPath) {
    this._rekeyTasks((p) => (p === oldPath ? newPath : p));
  }

  /**
   * Apply a path mapping to every lane.
   * @param {(p: string) => string} rekey
   */
  _rekeyTasks(rekey) {
    for (const t of this.userLane) t.relPath = rekey(t.relPath);
    for (const t of this.discoveryLane) t.relPath = rekey(t.relPath);
    for (const t of this.recognizeLane) t.relPath = rekey(t.relPath);
    // A task in flight raced the disk move, so it is requeued at its new path in case its read failed.
    for (const { relPath: oldPath, kind, bulk } of this.inFlight) {
      const relPath = rekey(oldPath);
      if (relPath === oldPath) continue;
      if (kind === 'recognize') this.recognizeLane.unshift({ relPath, kind, explicit: true });
      else (bulk ? this.discoveryLane : this.userLane).unshift({ relPath, kind });
    }
    this.dirNames.clear();
    this.missing = null;
  }

  /**
   * Process the lanes: user, then discovery, then recognition (when its gate allows).
   * Up to `maxInFlight` index and verify tasks run at once, and a recognition runs alone.
   * Safe to call when already running.
   */
  async start() {
    if (this.running) {
      this.wake?.();
      return;
    }
    if (this.paused || this.held || this.closed) return;
    this.running = true;
    /** @type {() => void} */
    let settle = () => {};
    const settling = new Promise((resolve) => { settle = () => resolve(undefined); });
    this.settling = settling;
    let manifestPending = false;
    let manifestWrittenAt = 0;
    /** @type {?Promise<void>} The manifest write under way. */
    let manifestWrite = null;
    /** @type {Set<Promise<void>>} */
    const runs = new Set();
    try {
      let idle = false;
      while (!idle) {
        let fits = true;
        while (fits && !this.paused && !this.held) {
          const lane = this.userLane.length ? this.userLane : (!this.bulkPaused && this.discoveryLane.length ? this.discoveryLane : null);
          /** @type {IndexTask | {relPath: string, kind: 'recognize', explicit: boolean} | undefined} */
          let task;
          let size = 0;
          if (this.inFlight.some((t) => t.kind === 'recognize')) fits = false;
          else if (lane) {
            size = this.manifest.docs[lane[0].relPath]?.size ?? 0;
            const open = this.inFlight.filter((t) => !t.indexing);
            // Always admit a lone task so files larger than IN_FLIGHT_BYTES still run.
            fits = !this.inFlight.length || (open.length < LibraryIngest.maxInFlight
              && this.inFlight.length - open.length < LibraryIngest.maxIndexing
              && this.inFlight.reduce((n, t) => n + (t.leasing ? t.workers : 0), 0) < poolRoom()
              && open.reduce((n, t) => n + t.size, 0) + size <= IN_FLIGHT_BYTES);
            if (fits) task = lane.shift();
          } else if (!this.inFlight.length && this.recognizeLane.length && this.recognizeGate?.(this.recognizeLane[0].explicit)) {
            task = this.recognizeLane.shift();
          } else fits = false;
          if (!task) continue;
          const started = task;
          const recognize = started.kind === 'recognize';
          const alone = !this.inFlight.length && !this.userLane.length && (this.bulkPaused || !this.discoveryLane.length);
          const record = {
            relPath: started.relPath,
            kind: started.kind,
            bulk: lane === this.discoveryLane,
            size,
            workers: alone ? Math.min(3, Math.max(1, poolRoom())) : 1,
            leasing: started.kind === 'ingest',
            indexing: false,
            ocrName: started.kind === 'ingest' ? started.ocrName : undefined,
          };
          this.inFlight.push(record);
          if (recognize) this.recognizeDone++;
          else this.done++;
          this.onProgress?.({
            done: recognize ? this.recognizeDone : this.done,
            total: recognize ? this.recognizeDone + this.recognizeLane.length : this.done + this.pendingCount(),
            current: started.relPath,
            kind: started.kind,
          });
          const run = (async () => {
            try {
              if (started.kind === 'verify') await this._verify(started.relPath);
              else if (started.kind === 'recognize') await this._recognize(started.relPath);
              else await this._ingest(started.relPath, !!started.resetSidecar);
            } catch (err) {
              // Each task records its own outcome on the entry; a throw past that point is a close that failed after the fact.
              console.error(err);
            }
            manifestPending = true;
            try {
              this.onDocDone?.(started.relPath);
            } finally {
              this.inFlight.splice(this.inFlight.indexOf(record), 1);
            }
          })();
          runs.add(run);
          run.then(() => runs.delete(run), () => runs.delete(run));
        }
        if (runs.size) {
          await Promise.race([...runs, new Promise((resolve) => { this.wake = () => resolve(undefined); })]);
          this.wake = null;
          // The manifest is rewritten whole, so writing it per document would cost O(n^2) over a large folder.
          if (manifestPending && !manifestWrite && Date.now() - manifestWrittenAt > 1000) {
            manifestWrittenAt = Date.now();
            manifestPending = false;
            const write = this.store.writeManifest(this.manifest).catch(() => { manifestPending = true; }).then(() => {
              if (manifestWrite === write) manifestWrite = null;
            });
            manifestWrite = write;
          }
          continue;
        }
        if (this.paused || this.held) break;
        await manifestWrite;
        if (manifestPending && Date.now() - manifestWrittenAt > 1000) {
          manifestWrittenAt = Date.now();
          manifestPending = false;
          await this.store.writeManifest(this.manifest);
        }
        if (this.store.trimDue || this.store.rasterBytes === null) {
          this.store.trimDue = false;
          await this.store.trimCaches(this.manifest).catch(() => { this.store.trimDue = true; });
        }
        // A start() call returns at once while this loop runs, so work queued during the writes above is taken up here.
        // Only work the next pass would take counts, or a recognition held back by its gate or a paused discovery lane would spin the loop.
        if (this.userLane.length || (!this.bulkPaused && this.discoveryLane.length) || (this.recognizeLane.length && this.recognizeGate?.(this.recognizeLane[0].explicit))) continue;
        idle = true;
      }
    } finally {
      await Promise.allSettled(runs);
      await manifestWrite;
      this.running = false;
      try {
        if (manifestPending) await this.store.writeManifest(this.manifest).catch(() => {});
        else await this.engine.flush().catch(() => {});
        // The write above yields after `this.running = false`, so a concurrent `start()` may already own the queue and counts.
        if (!this.running) {
          this._releaseIdlePause();
          this.onProgress?.({ done: this.done, total: this.done + this.pendingCount(), current: '' });
        }
      } finally {
        // Keep the running tally while tasks remain held by a pause or `recognizeGate`.
        if (!this.running) {
          if (!this.pendingCount()) this.done = 0;
          if (!this.recognizeLane.length) this.recognizeDone = 0;
        }
        if (this.settling === settling) this.settling = null;
        settle();
      }
    }
  }

  /** Index and verify tasks waiting in `userLane` and `discoveryLane`. */
  pendingCount() {
    return this.userLane.length + this.discoveryLane.length;
  }

  /**
   * Re-hash a document whose size or mtime drifted.
   * New content is badged `changed` rather than re-ingested, so the sidecar's user edits survive until the user asks for a re-index.
   * @param {string} relPath
   */
  async _verify(relPath) {
    const entry = this.manifest.docs[relPath];
    if (!entry) return;
    try {
      const file = await this.store.readFile(relPath);
      const hash = await hashBytes(await file.arrayBuffer());
      entry.size = file.size;
      entry.mtime = file.lastModified;
      entry.status = hash === entry.hash ? 'indexed' : 'changed';
    } catch {
      entry.status = 'missing';
      this.missing = null;
      return;
    }
    // An index rebuilt while the file was missing or changed does not hold it, so the file is imported again.
    if (entry.status === 'indexed' && !(await this.engine.hasDoc(entry.hash).catch(() => true))) await this._ingest(relPath);
  }

  /**
   * Import a document and rebuild its records file, index entry, and cover.
   * @param {string} relPath
   * @param {boolean} [resetSidecar]
   */
  async _ingest(relPath, resetSidecar = false) {
    const entry = this.manifest.docs[relPath];
    if (!entry) return;
    const task = this.inFlight.find((t) => t.relPath === relPath && t.kind !== 'recognize');
    // A verify task that re-imports its document takes a worker too.
    if (task) task.leasing = true;
    /** @type {?import('../../js/containers/scribeDoc.js').ScribeDoc} */
    let doc = null;
    /** @type {?number} */
    let timer = null;
    let hash = '';
    let timedOut = false;
    let outcome = /** @type {'indexed'|'changed'|'pending'} */ ('indexed');
    let lastProgress = performance.now();
    /** @type {?Promise<unknown>} The add posted to the search index, awaited once the document is closed. */
    let added = null;
    const work = (async () => {
      const file = await this.store.readFile(relPath);
      const buf = await file.arrayBuffer();
      hash = await hashBytes(buf);
      lastProgress = performance.now();
      entry.size = file.size;
      entry.mtime = file.lastModified;
      if (entry.checkHash && entry.hash && entry.hash !== hash) {
        outcome = 'changed';
        return;
      }
      if (resetSidecar) {
        await this.store.deleteSidecar(hash);
        delete entry.editedAt;
        delete entry.recognizedAt;
      }

      if (!this.missing) {
        this.missing = new Map();
        for (const [p, e] of Object.entries(this.manifest.docs)) {
          if (e.status !== 'missing' || !e.hash) continue;
          const held = this.missing.get(e.hash);
          if (held) held.push([p, e]);
          else this.missing.set(e.hash, [[p, e]]);
        }
      }
      const sameHash = this.missing.get(hash);
      const at = sameHash
        ? sameHash.findIndex(([oldPath, oldEntry]) => oldPath !== relPath && this.manifest.docs[oldPath] === oldEntry && oldEntry.hash === hash && oldEntry.status === 'missing')
        : -1;
      // The entry leaves the map at once, so a second copy of the file in flight does not adopt it too.
      const moved = sameHash && at >= 0 ? sameHash.splice(at, 1)[0] : null;
      if (moved) {
        const [oldPath, oldEntry] = moved;
        const indexed = await this.engine.hasDoc(hash);
        delete this.manifest.docs[oldPath];
        await this.store.details?.noteScan(relPath, { hash, movedFrom: oldPath }).catch(() => {});
        if (indexed) {
          /** @type {import('./libraryStore.js').LibraryDocEntry} */
          const adopted = {
            ...oldEntry, size: file.size, mtime: file.lastModified, status: 'indexed',
          };
          delete adopted.checkHash;
          this.manifest.docs[relPath] = adopted;
          return;
        }
        Object.assign(entry, oldEntry, { size: file.size, mtime: file.lastModified, status: 'pending' });
      }

      // Read before the sidecar, so a save that lands at any point after it shows as a newer edit mark on the entry.
      const editedAtRead = entry.editedAt;
      const sidecar = resetSidecar ? null : await this.store.sidecarBlob(hash);
      const cut = relPath.lastIndexOf('/');
      const dirPath = cut < 0 ? '' : relPath.slice(0, cut);
      let ocrName = task?.ocrName;
      /** @type {FileSystemDirectoryHandle} */
      let dir;
      if (ocrName) dir = await this.store.dirAt(dirPath);
      else {
        let listing = this.dirNames.get(dirPath);
        if (!listing) {
          const listed = this.store.dirAt(dirPath).then(async (handle) => {
            /** @type {Array<[string, string]>} */
            const names = [];
            for await (const name of handle.keys()) names.push([name.toLowerCase(), name]);
            names.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
            return { dir: handle, names };
          });
          listing = listed;
          this.dirNames.set(dirPath, listed);
          listed.catch(() => {
            if (this.dirNames.get(dirPath) === listed) this.dirNames.delete(dirPath);
          });
        }
        const { names } = await listing;
        ({ dir } = await listing);
        const stem = relPath.slice(cut + 1).replace(/\.pdf$/i, '').toLowerCase();
        let from = 0;
        let to = names.length;
        while (from < to) {
          const mid = (from + to) >> 1;
          if (names[mid][0] < stem) from = mid + 1;
          else to = mid;
        }
        const beside = [];
        for (let i = from; i < names.length && names[i][0].startsWith(stem); i++) beside.push(names[i][1]);
        [ocrName] = filesNamedForPdf(relPath.slice(cut + 1), beside).ocrFiles;
      }
      const ocrFile = ocrName ? await (await dir.getFileHandle(ocrName)).getFile() : null;
      delete entry.ocrFile;
      delete entry.ocrFileNote;
      delete entry.ocrFileError;
      /** @param {number} n */
      const pages = (n) => `${n} page${n === 1 ? '' : 's'}`;
      // The hashed buffer doubles as the import input, so the file's bytes are read and held once.
      doc = await openDocumentFromFile(buf, {
        pdfWorkerN: task?.workers,
        // The pool takes workers back from idle documents, and an indexing document is briefly idle between parse, layout and cover render.
        pinned: true,
        // Fit font metrics when importing an OCR file because viewer tabs open from the records file without re-running font optimization.
        skipFontOpt: !ocrFile,
        ocrFiles: ocrFile ? [ocrFile] : [],
        onOcrFileRejected: (err) => {
          entry.ocrFileError = err.name === 'OcrPageMismatchError'
            ? `Text data not used — PDF has ${pages(err.pageCount ?? 0)}, text data (${ocrName}) has ${pages(err.ocrPages ?? 0)}. Text data could not be aligned with PDF.`
            : `Text data not used — ${ocrName} could not be read as text data.`;
        },
        onProgress: () => {
          lastProgress = performance.now();
          // The first page parsed shows the document holds its workers, so the queue stops reserving room for them.
          if (task?.leasing) {
            task.leasing = false;
            this.wake?.();
          }
        },
      });
      if (task) task.leasing = false;
      if (ocrFile && !entry.ocrFileError) {
        entry.ocrFile = ocrName;
        const match = doc.inputData.ocrPageMatch;
        if (match) entry.ocrFileNote = `Text misalignment repaired — PDF has ${pages(doc.inputData.pageCount)}, text data (${ocrName}) has ${pages(match.ocrPages)}. Text data auto-aligned with PDF.`;
      }
      if (entry.editedAt !== editedAtRead || this.savesInFlight.has(hash)) {
        outcome = 'pending';
        return;
      }
      const superseded = entry.hash && entry.hash !== hash && !Object.values(this.manifest.docs).some((e) => e !== entry && e.hash === entry.hash) ? entry.hash : '';
      if (entry.hash !== hash) this.store.trimDue = true;
      entry.hash = hash;
      await this.store.details?.noteScan(relPath, { hash }).catch(() => {});
      if (superseded) await this.engine.removeDoc(superseded).catch(() => {});
      const records = new Blob((await writeSavedDoc(doc)).parts);
      await this.store.writeRecords(hash, records);
      lastProgress = performance.now();
      if (entry.editedAt !== editedAtRead || this.savesInFlight.has(hash)) {
        outcome = 'pending';
        return;
      }
      /** @type {Awaited<ReturnType<typeof previewKeysOf>>} */
      let keys = {};
      if (sidecar) {
        const sourceDims = doc.pageMetrics.map((pm) => pm.dims);
        if (task) {
          task.workers = 1;
          task.leasing = true;
        }
        await doc.close();
        doc = await scribeLib.openDocument({ pdfFiles: [new File([buf], relPath.split('/').pop() || relPath)] }, {
          pdfWorkerN: 1,
          pinned: true,
          saved: {
            records, work: sidecar, text: false, origin: (key) => this.store.originBlob(hash, key),
          },
        });
        if (task) task.leasing = false;
        // Restore any OCR-file page dimensions, since opening with `saved` sizes pages from the PDF alone.
        for (const [i, pm] of doc.pageMetrics.entries()) if (pm.sourceId == null) pm.dims = sourceDims[pm.sourcePageN ?? i] ?? pm.dims;
        keys = await previewKeysOf(doc);
        // No await sits between this check and addDoc below, so any save starting afterwards queues behind addDoc in the search client.
        if (entry.editedAt !== editedAtRead || this.savesInFlight.has(hash)) {
          outcome = 'pending';
          return;
        }
      }
      entry.pageCount = doc.inputData.pageCount;
      if (doc.attachments.collection) entry.portfolio = true;
      else delete entry.portfolio;
      entry.pageDims = doc.pageMetrics.map((pm) => [
        Math.round(pm.dims.width * 100) / 100, Math.round(pm.dims.height * 100) / 100, pm.rotation || 0,
      ]);
      if (keys.pageSources) entry.pageSources = keys.pageSources;
      else delete entry.pageSources;
      if (JSON.stringify(entry.pageEdits ?? null) !== JSON.stringify(keys.pageEdits ?? null)) this.store.trimDue = true;
      if (keys.pageEdits) entry.pageEdits = keys.pageEdits;
      else delete entry.pageEdits;
      recordTextSignals(entry, doc);
      if (sidecar && doc.sessionMarks.editedAt != null) entry.editedAt = doc.sessionMarks.editedAt;
      else delete entry.editedAt;
      if (sidecar && doc.sessionMarks.recognizedAt != null) entry.recognizedAt = doc.sessionMarks.recognizedAt;
      else delete entry.recognizedAt;

      if (this.closed) {
        outcome = 'pending';
        return;
      }
      const editedAtWritten = entry.editedAt;
      added = this.engine.addDoc(hash, records, sidecar);
      // A step that fails before the add is awaited must not leave the add's own failure unhandled.
      added.catch(() => {});
      lastProgress = performance.now();
      try {
        const cover = await renderCover(doc);
        const pictured = await coverOf(doc);
        if (cover && entry.editedAt === editedAtWritten && !this.savesInFlight.has(hash)) {
          await this.store.writeThumb(hash, cover);
          entry.coverOf = pictured;
          this.sessions?.setCover(hash, cover);
        }
      } catch { /* A failed cover leaves the card with the cover it had, or blank. */ }
      // Close before awaiting `added` so the document's PDF workers and memory are released while the search worker indexes it.
      await doc.close().catch((err) => console.error(err));
      doc = null;
      if (task) {
        task.indexing = true;
        this.wake?.();
      }
    })();
    try {
      await Promise.race([
        work,
        new Promise((resolve, reject) => {
          timer = setInterval(() => {
            // The wait for the search worker's add reports no progress and has a timeout of its own.
            if (task?.indexing || performance.now() - lastProgress < LibraryIngest.stallTimeoutMs) return;
            timedOut = true;
            const err = new Error(`No page finished in ${Math.round(LibraryIngest.stallTimeoutMs / 1000)}s.`);
            err.name = 'IngestTimeoutError';
            reject(err);
          }, Math.min(1000, LibraryIngest.stallTimeoutMs));
        }),
      ]);
      if (added) await added;
      if (outcome === 'pending') {
        if (!this.closed) {
          (task?.bulk ? this.discoveryLane : this.userLane).unshift({
            relPath, kind: 'ingest', resetSidecar, ocrName: task?.ocrName,
          });
        }
      } else {
        entry.status = outcome;
        delete entry.checkHash;
        delete entry.error;
        delete entry.errorKind;
        delete entry.retried;
      }
    } catch (err) {
      if (!this.closed) {
        entry.status = 'error';
        entry.error = err instanceof Error ? err.message : String(err);
        const name = err instanceof Error ? err.name : '';
        entry.errorKind = (name === 'WorkerCrashError' || name === 'IngestTimeoutError') ? 'interrupted' : 'parse';
        // A new document whose open fails keeps its hash, so the notes another machine saved for it stay referenced.
        if (!entry.hash && hash) entry.hash = hash;
      }
    } finally {
      if (timer !== null) clearInterval(timer);
      // Work abandoned at the timeout can still open its document, which nothing else would close.
      if (timedOut) work.catch(() => {}).then(() => doc?.close()).catch(() => {});
      else await doc?.close();
    }
  }

  /**
   * Recognize text for one queued document and persist the result the way a viewer edit is persisted.
   * Page selection is the deep one the viewer's own Recognize uses, so plausible image-borne text is sent to the engine too.
   * A copy owned by a viewer tab is persisted through that tab's checkpoint instead.
   * @param {string} relPath
   */
  async _recognize(relPath) {
    const entry = this.manifest.docs[relPath];
    if (!entry) return;
    delete entry.ocrQueued;
    if (!entry.hash || entry.status !== 'indexed') return;
    const hash = entry.hash;
    // Whatever copy is already open is the one recognized, so a tab's next checkpoint cannot overwrite the result with a copy that lacks it.
    // A copy opened here is adoptable by a tab for the same reason.
    const live = (await this.liveDoc?.(hash)) ?? null;
    /** @type {?import('../../js/containers/scribeDoc.js').ScribeDoc} */
    let doc = live?.doc ?? null;
    const controller = new AbortController();
    this.recognizing = {
      hash, doc, inTab: !!live?.checkpoint, adopted: false, abort: () => controller.abort(),
    };
    try {
      if (!doc) {
        // One PDF worker, like the other background copies, because recognition is bound by the OCR engine rather than by page rendering.
        doc = await openLibraryDoc(this.store, relPath, entry, { skipFontOpt: true, pdfWorkerN: 1, sessions: this.sessions });
        this.recognizing.doc = doc;
      }
      const stats = doc.inputData.pageStats;
      const pageTotal = stats ? selectOcrPages(stats, doc.inputData.pdfType, 'autoDeep').filter(Boolean).length : 0;
      const seen = new Set();
      const prevProgress = doc.progressHandler;
      doc.progressHandler = (msg) => {
        prevProgress?.(msg);
        if (msg && msg.type === 'convert' && typeof msg.n === 'number') seen.add(msg.n);
        this.onProgress?.({
          done: this.recognizeDone, total: this.recognizeDone + this.recognizeLane.length, current: relPath, kind: 'recognize', pageDone: seen.size, pageTotal,
        });
      };
      try {
        await doc.recognize({
          langs: this.langs?.() ?? ['eng'], mode: this.recognizeMode?.(), ocrPages: 'autoDeep', signal: controller.signal,
        });
      } finally {
        doc.progressHandler = prevProgress;
      }
      if (live?.checkpoint) {
        await live.checkpoint(true);
      } else {
        doc.sessionMarks.recognizedAt = Date.now();
        const saved = await writeSavedDoc(doc);
        const sidecar = new Blob(saved.parts);
        await this.store.writeSidecar(hash, sidecar, saved.origins);
        await this.engine.addDoc(hash, /** @type {Blob} */ (await this.store.recordsBlob(hash)), sidecar);
        entry.recognizedAt = doc.sessionMarks.recognizedAt;
      }
      delete entry.ocrError;
      this.recognized = { relPath, outcome: 'done' };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        this.recognized = { relPath, outcome: 'stopped' };
      } else {
        entry.ocrError = err instanceof Error ? err.message : String(err);
        this.recognized = { relPath, outcome: 'failed' };
      }
      // doc.recognize writes completed pages to doc.pageStore mid-run and rolls them back on throw, leaving stale text on any page a tab rendered meanwhile.
      if (doc && (live?.checkpoint || this.recognizing?.adopted)) this.redrawLive?.(doc);
    } finally {
      const { adopted } = this.recognizing;
      this.recognizing = null;
      if (doc && !live?.checkpoint && !adopted) {
        if (live) this.releaseLiveDoc?.(hash, doc);
        // A crashed worker can make close() itself throw; the entry already carries the outcome.
        else await doc.close().catch(() => {});
      }
    }
  }

  /**
   * Hand the copy being recognized to a viewer tab that is opening the same document mid-run.
   * The tab owns the copy from here, so recognition finishes on it and this lane does not close it.
   * @param {string} hash
   * @returns {?import('../../js/containers/scribeDoc.js').ScribeDoc}
   */
  adoptRecognizing(hash) {
    const r = this.recognizing;
    if (!r || r.hash !== hash || !r.doc || r.inTab || r.adopted) return null;
    r.adopted = true;
    return r.doc;
  }
}
