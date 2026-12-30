import { SAVED_PREAMBLE, readSavedHead, savedHeadLength } from '../../js/containers/savedDoc.js';
import {
  DETAILS_FILE, DocDetails, canonicalKey, emptyDetails, importRecords, mergeDetails, parseDetails, serializeDetails,
} from '../../js/docDetails.js';

const IDB_NAME = 'scribe-library';
const IDB_STORE = 'handles';
const RECENTS_KEY = 'recent-folders';
const RECENTS_MAX = 8;
const DATA_DIR = '.scribe';
const APP_DATA_DIR = 'libraries';

const MANIFEST_VERSION = 1;
const MANIFEST_FILE = 'index.json';
/** Name of the file in which a data directory records its root folder. */
const FOLDER_FILE = 'folder.json';
/**
 * Filename pattern for a stored origin PDF holding pages added to a document from another source.
 * Captures the document hash and the sidecar's origin key.
 */
const ORIGIN_FILE = /^([0-9a-f]{16})\.([0-9a-f]{16})\.pdf$/;

/** @param {ArrayBuffer} buf @returns {Promise<string>} First 16 hex chars of SHA-256. */
export const hashBytes = async (buf) => {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest, 0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

export const RASTER_BUDGET_BYTES = 1.5 * 1024 * 1024 * 1024;

/**
 * Identifier under which a stored page preview is listed, combining `sourcePageN` and any edit key.
 * @param {number} sourcePageN
 * @param {string} key
 */
export const previewId = (sourcePageN, key) => (key ? `${sourcePageN}-${key}` : `${sourcePageN}`);

/**
 * Preview ids of the edited pages currently referenced by manifest entries for `hash`.
 * @param {LibraryDocEntry[]} entries
 * @param {string} hash
 * @returns {?Set<string>} Null when `hash` has no manifest entry or has a pending ingest.
 */
export const liveEditPreviewIds = (entries, hash) => {
  const owners = entries.filter((e) => e.hash === hash);
  if (!owners.length || owners.some((e) => e.status === 'pending')) return null;
  return new Set(owners.flatMap((e) => Object.entries(e.pageEdits ?? {}).map(([n, key]) => previewId(e.pageSources?.[Number(n)] ?? Number(n), key))));
};

/**
 * The key of display slot `n`'s content edits and stamp annotation overrides, or '' when it has none.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @param {number} n
 * @returns {Promise<string>}
 */
export const pageEditKeyOf = async (doc, n) => {
  const edits = doc.images.renderEdits(n);
  if (!edits || (edits.records.length === 0 && !edits.stamps)) return '';
  return hashBytes(new TextEncoder().encode(JSON.stringify([edits.records, edits.stamps ?? null])).buffer);
};

/**
 * Source page index and edit hash describing display slot `n`'s rendered preview.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @param {number} n
 * @returns {Promise<{sourcePageN: number, key: string}>} `sourcePageN` is -1 for a page from another file, and `key` is `''` when unedited.
 */
export const filedAs = async (doc, n) => {
  const pm = doc.pageMetrics[n];
  const sourcePageN = pm?.sourcePageN ?? n;
  const ownPage = (pm?.sourceId ?? doc.images.primarySourceId) === doc.images.primarySourceId && sourcePageN >= 0;
  if (!ownPage) return { sourcePageN: -1, key: '' };
  return { sourcePageN, key: doc.images.sourcePageAsFiled(n) >= 0 ? '' : await pageEditKeyOf(doc, n) };
};

/**
 * Compute a manifest entry's `pageSources` and `pageEdits` fields for `doc`, omitting `pageSources` when every page is the file's own page at its own index and `pageEdits` when none are edited.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @returns {Promise<{pageSources?: number[], pageEdits?: Object<string, string>}>}
 */
export const previewKeysOf = async (doc) => {
  /** @type {number[]} */
  const pageSources = [];
  /** @type {Object<string, string>} */
  const pageEdits = {};
  let inOrder = true;
  let edited = false;
  for (let n = 0; n < doc.pageMetrics.length; n++) {
    const { sourcePageN, key } = await filedAs(doc, n);
    pageSources.push(sourcePageN);
    if (sourcePageN !== n) inOrder = false;
    if (key) {
      pageEdits[n] = key;
      edited = true;
    }
  }
  return { pageSources: inOrder ? undefined : pageSources, pageEdits: edited ? pageEdits : undefined };
};

// Display names are always the file name, never PDF metadata.
// Info Titles in the wild are word-processor template paths, "untitled", and similar junk.
/** @param {string} relPath */
export const titleOf = (relPath) => relPath.split('/').pop() || relPath;

/**
 * Why `name` can't be used as a folder name, or null when it can.
 * @param {string} name
 * @returns {?string}
 */
export const folderNameProblem = (name) => {
  if (!name) return 'the name is empty';
  if (/[/\\]/.test(name)) return 'folder names can\'t contain slashes';
  // Dot-names are skipped by the folder walk, so the folder and its contents would vanish from the library.
  if (name.startsWith('.')) return 'folder names can\'t start with a period';
  // Windows rejects these even where the current filesystem allows them, and a library folder can move between the two.
  // eslint-disable-next-line no-control-regex
  if (/[<>:"|?*\u0000-\u001f]/.test(name)) return 'folder names can\'t contain < > : " | ? or *';
  if (/[. ]$/.test(name)) return 'folder names can\'t end with a period or space';
  return null;
};

/**
 * One document's record in the library manifest.
 * Entries are keyed by path relative to the library root.
 * @typedef {Object} LibraryDocEntry
 * @property {string} hash - First 16 hex chars of the SHA-256 of the source bytes.
 * @property {number} size
 * @property {number} mtime
 * @property {number} pageCount
 * @property {number} added - Epoch ms when the document entered the library.
 * @property {number} lastOpened - Epoch ms; 0 when never opened.
 * @property {'pending'|'indexed'|'error'|'missing'|'changed'} status
 * @property {?('text'|'ocr'|'image')} [pdfType] - The import's document verdict.
 * @property {boolean} [layerTrusted] - Whether the document's existing OCR layer is kept as its text.
 *    False when the layer quality estimate scores it under 0.85 or finds too little text to score.
 * @property {number} [pagesToRecognize] - Pages a recognition run would send to the engine under the `usePDFText` policy derived from `layerTrusted`.
 *    0 once recognition is saved, and for a document with an attached OCR file or a portfolio.
 * @property {number} [editedAt] - Epoch ms of the last checkpoint save that followed edits, absent while the sidecar is as imported.
 * @property {number} [recognizedAt] - Epoch ms when text recognition last completed for this document.
 * @property {boolean} [ocrQueued] - Whether the document is waiting in the recognition queue or being recognized.
 *    Stored so the queue resumes after a reload.
 * @property {boolean} [ocrAuto] - Whether the queued recognition was started automatically rather than by user request.
 * @property {boolean} [ocrDeclined] - Whether the user declined recognition for this document.
 *    Suppresses automatic runs and prompts until the user requests recognition explicitly.
 * @property {string} [ocrError] - Error message from the last failed recognition attempt.
 *    Cleared by the next recognition request or completed run.
 * @property {string} [ocrFile] - Name of the OCR file beside the source file that the import used.
 * @property {string} [ocrFileNote] - What the import did to align that OCR file, when its page count differed from the PDF's.
 * @property {string} [ocrFileError] - Why the OCR file beside the source file was not used, when there was one.
 * @property {string} [error] - Failure message when status is 'error'.
 * @property {'interrupted'|'parse'} [errorKind] - Failure class when status is 'error'.
 *    Interrupted failures get one automatic retry at the next scan.
 * @property {boolean} [retried] - Set once the automatic retry for an interrupted failure has been spent.
 * @property {number} [order] - Manual position under the Custom sort; absent until the user first drag-reorders.
 * @property {number} [arrived] - Epoch ms when a drag last moved the document into its current folder; absent until then.
 * @property {Array<[number, number, number]>} [pageDims] - Per-page `[width, height, rotation]`, with the size in pixels and the rotation in degrees, written at ingest and at each save.
 *    Recorded only from an open the app performs anyway, never from one run to measure.
 * @property {number[]} [pageSources] - Source PDF page index for each display page, or -1 for a page from another file.
 *    Omitted while every page is the file's own page at its own index.
 * @property {Object<string, string>} [pageEdits] - Content and stamp-annotation edit hash by display page index for edited own pages.
 *    Omitted when no own page is edited.
 * @property {boolean} [portfolio] - The file is a PDF portfolio (a catalog with a collection dictionary), so opening it lists its embedded files rather than showing its cover page.
 * @property {boolean} [checkHash] - The next ingest must find the file's bytes still under `hash`, and badges the entry changed when it does not.
 * @property {string} [coverOf] - What the stored cover pictures: the first page's source page, its rotation and a hash of the edits to its content.
 * @property {boolean} [indexStale] - Whether the search index may be missing the document's last save after teardown.
 *    The next launch re-adds the document from its saved files and clears the flag.
 */

/**
 * @typedef {Object} LibraryManifest
 * @property {number} version
 * @property {Object<string, LibraryDocEntry>} docs
 * @property {string[]} [dirs] - Every subdirectory seen at the last folder scan, empty ones included.
 * @property {string[]} [others] - Every non-PDF file seen at the last folder scan, for the optional "Other files" listing.
 * @property {boolean} [recognizeAuto] - Whether documents added to the document library are recognized on arrival, up to the page cap.
 *    On when absent.
 * @property {boolean} [recognizePaused] - Whether the recognition queue is paused.
 * @property {string[]} [recognizeLangs] - The recognition language last chosen while this document library was open.
 */

/**
 * One item a walk of the root folder found.
 * @typedef {{relPath: string, name: string, kind: 'dir' | 'other' | 'gone'}
 *   | {relPath: string, name: string, kind: 'file', size: number, mtime: number}
 *   | {relPath: string, name: string, kind: 'unread', error: unknown}} WalkEntry
 */

/** @returns {Promise<IDBDatabase>} */
const openIdb = () => new Promise((resolve, reject) => {
  const req = indexedDB.open(IDB_NAME, 1);
  req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

/**
 * @type {Promise<unknown>}
 */
let registryTurn = Promise.resolve();
/**
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
const withRegistry = (fn) => {
  const turn = registryTurn.then(fn, fn);
  registryTurn = turn.catch(() => {});
  return turn;
};

/**
 * @param {IDBTransaction['mode']} mode
 * @param {(store: IDBObjectStore) => IDBRequest} fn
 */
const idbOp = async (mode, fn) => {
  const db = await openIdb();
  try {
    return await new Promise((resolve, reject) => {
      const req = fn(db.transaction(IDB_STORE, mode).objectStore(IDB_STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
};

/**
 * Whether two directory handles name the same directory.
 * Two handles to the same directory can be distinct objects.
 * @param {FileSystemDirectoryHandle} a
 * @param {FileSystemDirectoryHandle} b
 */
export const sameEntry = async (a, b) => a === b
  // @ts-ignore - isSameEntry is Chromium-only.
  || (typeof a.isSameEntry === 'function' && await a.isSameEntry(b).catch(() => false));

const newFolderId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name
 * @param {Blob|ArrayBuffer|Uint8Array} data
 */
const writeFileIn = async (dir, name, data) => {
  const fileHandle = await dir.getFileHandle(name, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();
};

/**
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name
 * @returns {Promise<File|null>}
 */
const readFileIn = async (dir, name) => {
  try {
    const file = await (await dir.getFileHandle(name)).getFile();
    // `writeFileIn` creates the file before its writable opens, so a zero-byte file is a write that has not finished.
    // Nothing under `dataDir` is written empty.
    return file.size ? file : null;
  } catch {
    return null;
  }
};

/**
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name
 */
const deleteFileIn = async (dir, name) => {
  try {
    await dir.removeEntry(name);
  } catch { /* Already gone. */ }
};

/**
 * Return null for a `NotFoundError` and rethrow any other error.
 * @param {unknown} err
 * @returns {null}
 */
const nullIfAbsent = (err) => {
  if (err instanceof DOMException && err.name === 'NotFoundError') return null;
  throw err;
};

/**
 * First unused file name in `dir`, either `name` itself or a numbered variant of it.
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name
 */
const freeNameIn = async (dir, name) => {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 2; n < 1000; n++) {
    try {
      await dir.getFileHandle(candidate);
    } catch {
      return candidate;
    }
    candidate = `${stem} (${n})${ext}`;
  }
  throw new Error(`Couldn't find a free name for “${name}” — 999 numbered copies already exist.`);
};

/**
 * First unused folder name in `dir`, either `base` itself or a numbered variant of it.
 * Entries of both handle kinds count as collisions.
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} base
 */
const freeFolderNameIn = async (dir, base) => {
  let candidate = base;
  for (let n = 2; n < 1000; n++) {
    const taken = await dir.getFileHandle(candidate).then(() => true, () => false)
      || await dir.getDirectoryHandle(candidate).then(() => true, () => false);
    if (!taken) return candidate;
    candidate = `${base} (${n})`;
  }
  throw new Error(`Couldn't find a free name for “${base}” — 999 numbered copies already exist.`);
};

/**
 * @param {?FileSystemDirectoryHandle} dir
 * @param {Set<string>} [skip]
 * @returns {Promise<number>}
 */
const sizeOfDir = async (dir, skip = new Set()) => {
  if (!dir) return 0;
  let total = 0;
  // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
  for await (const [name, handle] of dir.entries()) {
    if (skip.has(name)) continue;
    // An indexing run can replace or remove an entry between its listing and its read.
    const size = handle.kind === 'directory' ? await sizeOfDir(handle).catch(nullIfAbsent) : (await handle.getFile().catch(nullIfAbsent))?.size;
    total += size ?? 0;
  }
  return total;
};

/**
 * Desktop-shell IPC methods for managing saved-work directories and files by root folder id.
 * @typedef {Object} ShellSavedWork
 * @property {(id: string, name: string) => Promise<void>} opened
 * @property {(id: string, name: string, bytes: ArrayBuffer) => Promise<void>} write
 * @property {(id: string, name: string) => Promise<void>} delete
 * @property {(id: string) => Promise<Array<{name: string, size: number}>>} list
 * @property {() => Promise<Array<{id: string, name: ?string, path: ?string, lastOpened: number, files: Array<{name: string, size: number}>}>>} dirs
 * @property {(id: string) => Promise<void>} remove
 */

/**
 * Subset of `window.electronAPI` used by the document library store.
 * @typedef {Object} ShellBridge
 * @property {ShellSavedWork} [savedWork]
 * @property {() => void} [folderPickBegin]
 * @property {() => void} [folderPickCancel]
 * @property {(folder: {id: ?string, freshId: string, name: string, listing: ?{count: number, head: Array<[string, number]>}}) =>
 *   Promise<{id: string, path: ?string, dir: ?string, needsListing?: boolean}>} [bindFolder]
 * @property {(fromId: string, toId: string) => Promise<{path: ?string, dir: ?string}>} [rebindFolder]
 */

/**
 * Desktop-shell bridge on `globalThis.electronAPI`, or `undefined` in a browser.
 * @returns {ShellBridge|undefined}
 */
const shellBridge = () => /** @type {{electronAPI?: ShellBridge}} */ (/** @type {unknown} */ (globalThis)).electronAPI;

/**
 * Read/write store for one root folder's saved-work files.
 * @typedef {Object} DocsDir
 * @property {(name: string, head?: boolean) => Promise<?Blob>} read - Null when the file is absent or empty.
 *    With `head` set, the returned Blob may contain only the file's head.
 * @property {(name: string, data: Blob|ArrayBuffer|Uint8Array) => Promise<void>} write
 * @property {(name: string) => Promise<void>} remove - Rejects when the file exists and cannot be removed.
 * @property {() => Promise<Array<{name: string, size: number}>>} list
 * @property {(name: string) => Promise<boolean>} has - Whether the file exists and is non-empty.
 * @property {() => Promise<Array<string>>} names
 */

/**
 * Wrap a `FileSystemDirectoryHandle` as a `DocsDir`.
 * @param {FileSystemDirectoryHandle} dir
 * @returns {DocsDir}
 */
export const handleDocs = (dir) => ({
  read: (name) => readFileIn(dir, name),
  write: (name, data) => writeFileIn(dir, name, data),
  remove: async (name) => { await dir.removeEntry(name).catch(nullIfAbsent); },
  list: async () => {
    const out = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== 'file') continue;
      // A file can vanish between its listing and its read.
      const file = await handle.getFile().catch(nullIfAbsent);
      if (file) out.push({ name, size: file.size });
    }
    return out;
  },
  has: async (name) => !!(await readFileIn(dir, name)),
  names: async () => {
    const out = [];
    for await (const [name, handle] of dir.entries()) if (handle.kind === 'file') out.push(name);
    return out;
  },
});

/**
 * Wrap one root folder's desktop-shell saved-work files as a `DocsDir`.
 * @param {ShellSavedWork} files
 * @param {string} id
 * @returns {DocsDir}
 */
const shellDocs = (files, id) => {
  /**
   * Cached file names in the root folder's saved-work directory.
   * @type {?Promise<Set<string>>}
   */
  let names = null;
  // Only this DocsDir mutates the directory while its root folder is open, so the set stays current in memory.
  const known = () => {
    names = names ?? files.list(id).then((list) => new Set(list.map((f) => f.name)));
    return names;
  };
  return {
    read: async (name, head) => {
      // The details file is read past the cache, since another program may write it while the folder is open.
      if (name !== DETAILS_FILE && !(await known()).has(name)) return null;
      /**
       * Fetch the file, or its first `end` bytes when `end` is given.
       * @param {number} [end] - One past the last byte wanted, or omitted for the whole file.
       */
      const get = async (end) => {
        const res = await fetch(`/_saved-work/${id}/${name}`, end === undefined ? undefined : { headers: { Range: `bytes=0-${end - 1}` } });
        return res.ok ? res.blob() : null;
      };
      let blob = await get(head ? SAVED_PREAMBLE : undefined);
      if (head && blob?.size === SAVED_PREAMBLE) blob = await get(savedHeadLength(new DataView(await blob.arrayBuffer())));
      return blob?.size ? blob : null;
    },
    write: async (name, data) => {
      await files.write(id, name, await new Blob([data]).arrayBuffer());
      (await known()).add(name);
    },
    remove: async (name) => {
      await files.delete(id, name);
      (await known()).delete(name);
    },
    list: () => files.list(id),
    has: async (name) => (await known()).has(name),
    names: async () => [...await known()],
  };
};

/**
 * Copy every file of `dirs` into `dest`, numbering a name that is taken there.
 * @param {Array<?DocsDir>} dirs
 * @param {FileSystemDirectoryHandle} dest
 * @returns {Promise<number>} How many files were written.
 */
const copyDocs = async (dirs, dest) => {
  let n = 0;
  for (const dir of dirs) {
    if (!dir) continue;
    for (const { name } of await dir.list()) {
      const file = await dir.read(name);
      if (!file) continue;
      await writeFileIn(dest, await freeNameIn(dest, name), file);
      n++;
    }
  }
  return n;
};

/**
 * Present document keys and first path per hash from a manifest's `docs` map.
 * @param {Object<string, LibraryDocEntry>} docs
 */
const docsHere = (docs) => {
  const paths = new Set();
  /** @type {Map<string, string>} */
  const hashToPath = new Map();
  for (const [relPath, entry] of Object.entries(docs)) {
    if (entry.status === 'missing') continue;
    const key = canonicalKey(relPath);
    paths.add(key);
    if (entry.hash && !hashToPath.has(entry.hash)) hashToPath.set(entry.hash, key);
  }
  return { paths, hashToPath };
};

export class LibraryStore {
  /**
   * @param {FileSystemDirectoryHandle} rootHandle
   * @param {{id?: string, notesBeside?: ?boolean}} [known] - What the recents list records for the folder.
   */
  constructor(rootHandle, { id = '', notesBeside = null } = {}) {
    this.root = rootHandle;
    /** The root folder's 16-hex registry id. */
    this.id = id || newFolderId();
    /**
     * Whether the sidecars live in the folder's hidden `.scribe/docs` rather than in the site's storage.
     * @type {?boolean}
     */
    this.notesBeside = notesBeside;
    /** @type {?FileSystemDirectoryHandle} */
    this.folderDataDir = null;
    /** Whether this root folder opened with neither an existing registry record nor a relinked desktop saved-work directory. */
    this.unrecorded = false;
    this.persistAsked = false;
    /** @type {?FileSystemDirectoryHandle} */
    this.dataDir = null;
    /** @type {?DocsDir} */
    this.docsDir = null;
    /**
     * The docs directory of the other setting, when it exists.
     * A move that stopped partway leaves notes in both, so reads consult both.
     * @type {?DocsDir}
     */
    this.otherDocsDir = null;
    /**
     * The details of the folder's documents, read from and written to `details.json` in the docs directory.
     * @type {?DocDetails}
     */
    this.details = null;
    /** @type {?FileSystemDirectoryHandle} */
    this.thumbsDir = null;
    /** @type {?FileSystemDirectoryHandle} */
    this.pagesDir = null;
    /**
     * Running byte total of the stored page rasters.
     * Null while the total is unknown, which makes a trim due.
     * @type {?number}
     */
    this.rasterBytes = null;
    /** @type {number} */
    this.rasterBudget = RASTER_BUDGET_BYTES;
    /** Whether a trim is due at the ingest's next idle. */
    this.trimDue = false;
    /** @type {?() => Promise<unknown>} Awaited before each manifest write. */
    this.beforeManifestWrite = null;
  }

  static isSupported() {
    return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
  }

  /**
   * @typedef {{handle: FileSystemDirectoryHandle, id?: string, notesBeside?: boolean, listed?: boolean}} RecentRecord
   * @returns {Promise<RecentRecord[]>}
   */
  static async recentRecords() {
    try {
      const list = await idbOp('readonly', (s) => s.get(RECENTS_KEY));
      return Array.isArray(list) ? list.filter((r) => r && r.handle) : [];
    } catch {
      return [];
    }
  }

  /**
   * Records of the root folders shown in the Recent list.
   * @returns {Promise<RecentRecord[]>}
   */
  static async recentFolders() {
    return (await LibraryStore.recentRecords()).filter((r) => r.listed !== false).slice(0, RECENTS_MAX);
  }

  /**
   * @param {FileSystemDirectoryHandle} handle
   * @returns {Promise<?RecentRecord>}
   */
  static async recordFor(handle) {
    for (const r of await LibraryStore.recentRecords()) if (await sameEntry(r.handle, handle)) return r;
    return null;
  }

  /**
   * A store for a remembered folder, carrying what the recents list records for it.
   * @param {FileSystemDirectoryHandle} handle
   */
  static async forHandle(handle) {
    const rec = await LibraryStore.recordFor(handle);
    // A record has no notesBeside boolean until init() opens the root folder.
    return new LibraryStore(handle, { id: rec?.id ?? '', notesBeside: typeof rec?.notesBeside === 'boolean' ? rec.notesBeside : null });
  }

  /**
   * Record `handle` as the folder opened most recently and listed, keeping what its record already holds.
   * @param {FileSystemDirectoryHandle} handle
   * @param {{id?: string, notesBeside?: boolean}} [patch]
   */
  static persistHandle(handle, patch = {}) {
    return withRegistry(async () => {
      try {
        /** @type {?RecentRecord} */
        let own = null;
        /** @type {RecentRecord[]} */
        const kept = [];
        for (const r of await LibraryStore.recentRecords()) {
          if (await sameEntry(r.handle, handle)) own = own ?? r;
          // Drop any stale handle record whose id was relinked to this root folder.
          else if (!patch.id || r.id !== patch.id) kept.push(r);
        }
        // Every record stays, so a folder that leaves the Recent list keeps the id of its saved work.
        // Assign the id before opening the root folder so every window keys the folder lock by the same id.
        const list = [{
          ...(own ?? {}), ...patch, id: patch.id || own?.id || newFolderId(), handle, listed: true,
        }, ...kept];
        await idbOp('readwrite', (s) => s.put(list, RECENTS_KEY));
      } catch { /* Private mode or blocked storage. */ }
    });
  }

  /**
   * Set record fields for a remembered folder without moving it in the list.
   * @param {FileSystemDirectoryHandle} handle
   * @param {{id?: string, notesBeside?: boolean}} patch
   */
  static updateRecord(handle, patch) {
    return withRegistry(async () => {
      try {
        const list = await LibraryStore.recentRecords();
        let found = false;
        for (let i = 0; i < list.length; i++) {
          if (!(await sameEntry(list[i].handle, handle))) continue;
          list[i] = { ...list[i], ...patch };
          found = true;
        }
        if (found) await idbOp('readwrite', (s) => s.put(list, RECENTS_KEY));
      } catch { /* Private mode or blocked storage. */ }
    });
  }

  /**
   * Whether a remembered folder is still on disk.
   * Only a missing directory counts as gone.
   * @param {FileSystemDirectoryHandle} handle
   * @returns {Promise<boolean>}
   */
  static async folderExists(handle) {
    try {
      const entries = handle.keys();
      await entries.next();
      await entries.return?.();
      return true;
    } catch (err) {
      return !(err instanceof DOMException && err.name === 'NotFoundError');
    }
  }

  /**
   * Drop a folder's record.
   * Call it only when the site's storage holds nothing for the folder.
   * @param {FileSystemDirectoryHandle} handle
   */
  static forgetFolder(handle) {
    return withRegistry(async () => {
      try {
        const kept = [];
        for (const r of await LibraryStore.recentRecords()) if (!(await sameEntry(r.handle, handle))) kept.push(r);
        await idbOp('readwrite', (s) => s.put(kept, RECENTS_KEY));
      } catch { /* Private mode or blocked storage. */ }
    });
  }

  /** Empty the recents list. */
  static clearRecentFolders() {
    return withRegistry(async () => {
      try {
        await idbOp('readwrite', (s) => s.put([], RECENTS_KEY));
      } catch { /* Private mode or blocked storage. */ }
    });
  }

  /**
   * Ask the user for a folder.
   * Must run within a user gesture.
   * @returns {Promise<FileSystemDirectoryHandle>}
   */
  static async pickDirectory() {
    const shell = shellBridge();
    // Opening only reads the folder, so the browser's prompt asks to view it, and each action that writes asks to edit.
    // The desktop shell grants the picker's write request without a prompt and learns the folder's path from it, so there the picker still asks to edit.
    const mode = shell ? 'readwrite' : 'read';
    // The shell counts the permission requests of this window from here to the next bind as this pick's.
    shell?.folderPickBegin?.();
    try {
      // @ts-ignore - showDirectoryPicker is Chromium-only and absent from lib.dom.
      return await window.showDirectoryPicker({ mode });
    } catch (err) {
      shell?.folderPickCancel?.();
      throw err;
    }
  }

  /**
   * Bind `handle` to the data kept under `id`, as the folder's new place.
   * @param {FileSystemDirectoryHandle} handle
   * @param {string} id
   * @param {?string} [from] - A fresh id the handle was bound under by the pick that found it, whose binding moves to `id`.
   * @returns {Promise<?string>} The folder's directory as the desktop shell shows it, or null in a browser.
   */
  static async relink(handle, id, from = null) {
    const rebind = shellBridge()?.rebindFolder;
    // A second bind has no pick to learn the path from, so the first bind's path moves over instead.
    const bound = from && rebind ? await rebind(from, id) : await LibraryStore.bindFolder(handle, id);
    const old = (await LibraryStore.recentRecords()).find((r) => r.id === id);
    // Recent records without a boolean notesBeside are skipped as uninitialized.
    const notesBeside = typeof old?.notesBeside === 'boolean' ? old.notesBeside
      : !!(await handle.getDirectoryHandle(DATA_DIR).then((d) => d.getDirectoryHandle('docs')).catch(() => null));
    await LibraryStore.persistHandle(handle, { id, notesBeside });
    return bound?.dir ?? null;
  }

  /**
   * Prompt the user to pick a root folder for the document library.
   * Must run within a user gesture.
   * @returns {Promise<LibraryStore>}
   */
  static async connectNew() {
    const handle = await LibraryStore.pickDirectory();
    const known = await LibraryStore.recordFor(handle);
    const bound = await LibraryStore.bindFolder(handle, known?.id ?? null);
    await LibraryStore.persistHandle(handle, bound ? { id: bound.id } : {});
    const store = await LibraryStore.forHandle(handle);
    store.unrecorded = !known && (!bound || bound.id === bound.freshId);
    return store;
  }

  /**
   * Bind a root folder handle to its OS path in the desktop shell and resolve its registry id.
   * @param {FileSystemDirectoryHandle} handle
   * @param {?string} id - Existing registry id, or null when the root folder has no record.
   * @returns {Promise<?{id: string, freshId: string, path: ?string, dir: ?string}>} Null in a browser.
   *    `id` is the given id, a relinked saved-work id for the same OS path, or `freshId`.
   */
  static async bindFolder(handle, id) {
    const bind = shellBridge()?.bindFolder;
    if (!bind) return null;
    const folder = {
      id, freshId: newFolderId(), name: handle.name, listing: /** @type {?{count: number, head: Array<[string, number]>}} */ (null),
    };
    let bound = await bind(folder);
    if (bound.needsListing) {
      const entries = [];
      for await (const [name, entry] of handle.entries()) entries.push({ name: name.normalize('NFC'), entry });
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      /** @type {Array<[string, number]>} */
      const head = [];
      for (const { name, entry } of entries.slice(0, 200)) head.push([name, entry.kind === 'file' ? (await entry.getFile()).size : -1]);
      bound = await bind({ ...folder, listing: { count: entries.length, head } });
    }
    return { ...bound, freshId: folder.freshId };
  }

  /** @returns {'read'|'readwrite'} */
  openMode() {
    return this.notesBeside ? 'readwrite' : 'read';
  }

  /**
   * @param {'read'|'readwrite'} [mode]
   * @returns {Promise<'granted'|'prompt'|'denied'>}
   */
  async permissionState(mode = this.openMode()) {
    // Handles without the permission API, such as OPFS, are always writable.
    // @ts-ignore - queryPermission is Chromium-only.
    if (!this.root.queryPermission) return 'granted';
    // @ts-ignore
    return this.root.queryPermission({ mode });
  }

  /**
   * @param {'read'|'readwrite'} [mode]
   * @returns {Promise<'granted'|'prompt'|'denied'>} Must run within a user gesture.
   */
  async requestPermission(mode = this.openMode()) {
    // @ts-ignore - requestPermission is Chromium-only.
    if (!this.root.requestPermission) return 'granted';
    // @ts-ignore
    return this.root.requestPermission({ mode });
  }

  /**
   * Whether the folder may be written to, asking the user when it may not yet be.
   * Must run within a user gesture, at the start of the action that writes.
   * @returns {Promise<boolean>}
   */
  async ensureWritable() {
    try {
      if ((await this.permissionState('readwrite')) === 'granted') return true;
      return (await this.requestPermission('readwrite')) === 'granted';
    } catch {
      return false;
    }
  }

  /**
   * Open the folder's data directories in the site's storage, and its docs directory where the notes live.
   * Nothing is written into the folder, so a folder picked read-only opens.
   * @throws {DOMException} When the root folder is gone or cannot be listed.
   */
  async init() {
    // Verify the root folder is readable up front, since the .scribe lookup below catches all errors and would swallow a missing or unreadable root.
    const entries = this.root.keys();
    await entries.next();
    await entries.return?.();
    const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR, { create: true });
    this.dataDir = await appRoot.getDirectoryHandle(this.id, { create: true });
    this.thumbsDir = await this.dataDir.getDirectoryHandle('thumbs', { create: true });
    this.pagesDir = await this.dataDir.getDirectoryHandle('pages', { create: true });
    this.folderDataDir = await this.root.getDirectoryHandle(DATA_DIR).catch(() => null);
    const besideHandle = this.folderDataDir ? await this.folderDataDir.getDirectoryHandle('docs').catch(() => null) : null;
    const besideDocs = besideHandle ? handleDocs(besideHandle) : null;
    // The record that holds this setting lives in one browser profile, so a folder opened without one keeps its notes beside its documents if they already live there.
    if (this.notesBeside === null) this.notesBeside = !!besideDocs;
    await shellBridge()?.savedWork?.opened(this.id, this.root.name);
    const appDocs = await LibraryStore.appDocs(this.id, !this.notesBeside);
    this.docsDir = this.notesBeside ? besideDocs : appDocs;
    this.otherDocsDir = this.notesBeside ? appDocs : besideDocs;
    this.details = new DocDetails({
      read: async () => {
        for (const dir of [this.docsDir, this.otherDocsDir]) {
          const file = dir ? await dir.read(DETAILS_FILE) : null;
          if (file) return file.text();
        }
        return null;
      },
      write: async (text) => { await (await this.docsDirForWrite()).write(DETAILS_FILE, new Blob([text])); },
    });
    await writeFileIn(this.dataDir, FOLDER_FILE, new Blob([JSON.stringify({ name: this.root.name, lastOpened: Date.now() })]));
    await LibraryStore.updateRecord(this.root, { id: this.id, notesBeside: this.notesBeside });
    try {
      // The previews must leave room in the site's storage quota for the notes and the index.
      const estimate = await navigator.storage.estimate();
      if (estimate.quota) this.rasterBudget = Math.min(RASTER_BUDGET_BYTES, Math.floor(estimate.quota / 4));
    } catch { /* The fixed budget stands. */ }
  }

  /**
   * Open a root folder's "In this app" saved-work store by registry id.
   * @param {string} id
   * @param {boolean} create
   * @returns {Promise<?DocsDir>} Null when nothing is stored there and `create` is false.
   */
  static async appDocs(id, create) {
    const files = shellBridge()?.savedWork;
    if (files) return create || (await files.list(id)).length ? shellDocs(files, id) : null;
    const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR, { create }).catch(nullIfAbsent);
    const dataDir = appRoot ? await appRoot.getDirectoryHandle(id, { create }).catch(nullIfAbsent) : null;
    const dir = dataDir ? await dataDir.getDirectoryHandle('docs', { create }).catch(nullIfAbsent) : null;
    return dir ? handleDocs(dir) : null;
  }

  /**
   * The docs directory of the "Beside the documents" setting, created in the root folder when it is missing.
   * @returns {Promise<DocsDir>}
   */
  async #besideDocs() {
    this.folderDataDir = this.folderDataDir ?? await this.root.getDirectoryHandle(DATA_DIR, { create: true });
    return handleDocs(await this.folderDataDir.getDirectoryHandle('docs', { create: true }));
  }

  /**
   * The docs directory for a write, created when it is missing.
   * @returns {Promise<DocsDir>}
   */
  async docsDirForWrite() {
    this.docsDir = this.docsDir ?? (this.notesBeside ? await this.#besideDocs() : await LibraryStore.appDocs(this.id, true));
    return /** @type {DocsDir} */ (this.docsDir);
  }

  /**
   * Parsed manifest, or a fresh empty one when the file is missing or unreadable.
   * @returns {Promise<LibraryManifest>}
   */
  async readManifest() {
    const file = await readFileIn(/** @type {FileSystemDirectoryHandle} */ (this.dataDir), MANIFEST_FILE);
    if (file) {
      try {
        const parsed = JSON.parse(await file.text());
        if (parsed && parsed.version === MANIFEST_VERSION && parsed.docs) return parsed;
      } catch { /* Corrupt manifest. */ }
    }
    return { version: MANIFEST_VERSION, docs: {} };
  }

  /**
   * @param {LibraryManifest} manifest
   * @param {{flush?: boolean}} [options] - Pass `flush: false` to skip the `beforeManifestWrite` index flush.
   *   When skipping the flush, the caller must record in `manifest` any documents that may be missing from the search index.
   */
  async writeManifest(manifest, { flush = true } = {}) {
    if (flush) await this.beforeManifestWrite?.();
    await writeFileIn(/** @type {FileSystemDirectoryHandle} */ (this.dataDir), MANIFEST_FILE, new Blob([JSON.stringify(manifest)]));
  }

  /**
   * Walk the library folder, yielding every subdirectory and file and skipping dot-directories.
   * Entries of kind 'other' are for listing only and must never be ingested.
   * A subfolder or PDF that cannot be read is yielded as kind 'unread', and a subfolder deleted mid-walk as kind 'gone'.
   * For a subfolder, either comes after its own 'dir' entry.
   * @returns {AsyncGenerator<WalkEntry>}
   * @throws {DOMException} When the root folder itself cannot be listed.
   */
  async* listFiles() {
    /**
     * @param {FileSystemDirectoryHandle} dir
     * @param {string} prefix
     * @returns {AsyncGenerator<WalkEntry>}
     */
    async function* walk(dir, prefix) {
      // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
      for await (const [name, handle] of dir.entries()) {
        if (name.startsWith('.')) continue;
        const relPath = `${prefix}${name}`;
        if (handle.kind === 'directory') {
          yield { relPath, name, kind: 'dir' };
          try {
            yield* walk(handle, `${relPath}/`);
          } catch (err) {
            yield err instanceof DOMException && err.name === 'NotFoundError' ? { relPath, name, kind: 'gone' } : {
              relPath, name, kind: 'unread', error: err,
            };
          }
        } else if (name.toLowerCase().endsWith('.pdf')) {
          let file;
          try {
            file = await handle.getFile();
          } catch (err) {
            if (!(err instanceof DOMException && err.name === 'NotFoundError')) {
              yield {
                relPath, name, kind: 'unread', error: err,
              };
            }
            continue;
          }
          yield {
            relPath, name, kind: 'file', size: file.size, mtime: file.lastModified,
          };
        } else {
          yield { relPath, name, kind: 'other' };
        }
      }
    }
    yield* walk(this.root, '');
  }

  /**
   * @param {string} relDir - Directory path relative to the root, '' for the root itself.
   * @returns {Promise<FileSystemDirectoryHandle>}
   */
  async dirAt(relDir) {
    let dir = this.root;
    for (const segment of relDir ? relDir.split('/') : []) dir = await dir.getDirectoryHandle(segment);
    return dir;
  }

  /**
   * Copy a document into the library folder.
   * A name collision gets a numbered suffix rather than overwriting the existing file.
   * @param {string} name
   * @param {Blob} data
   * @param {string} [destDir] - Destination directory relative to the root; the root when omitted.
   * @returns {Promise<string>} The relative path of the created file.
   */
  async importSourceFile(name, data, destDir = '') {
    const dir = await this.dirAt(destDir);
    const candidate = await freeNameIn(dir, name);
    await writeFileIn(dir, candidate, data);
    return destDir ? `${destDir}/${candidate}` : candidate;
  }

  /**
   * Delete a source document from the folder.
   * Only copies the app itself made may be deleted this way.
   * @param {string} relPath
   */
  async deleteSourceFile(relPath) {
    const cut = relPath.lastIndexOf('/');
    const dir = await this.dirAt(cut < 0 ? '' : relPath.slice(0, cut));
    await dir.removeEntry(relPath.slice(cut + 1));
  }

  /**
   * Move a source document into another directory of the library folder.
   * A collision in the destination gets a numbered suffix rather than overwriting the existing file.
   * @param {string} relPath
   * @param {string} destDir - Destination directory relative to the root, '' for the root itself.
   * @returns {Promise<{relPath: string, mtime?: number}>} The new path, and the file's new timestamp when it had to be copied.
   *    A moved file keeps its timestamp, so none is returned for it.
   */
  async moveFile(relPath, destDir) {
    const cut = relPath.lastIndexOf('/');
    const srcDir = await this.dirAt(cut < 0 ? '' : relPath.slice(0, cut));
    const name = relPath.slice(cut + 1);
    const dest = await this.dirAt(destDir);
    const candidate = await freeNameIn(dest, name);
    const newRel = destDir ? `${destDir}/${candidate}` : candidate;
    const handle = await srcDir.getFileHandle(name);
    if (typeof handle.move === 'function') {
      try {
        await handle.move(dest, candidate);
        return { relPath: newRel };
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'NotSupportedError')) throw err;
      }
    }
    await writeFileIn(dest, candidate, await handle.getFile());
    const written = await (await dest.getFileHandle(candidate)).getFile();
    await srcDir.removeEntry(name);
    return { relPath: newRel, mtime: written.lastModified };
  }

  /**
   * Create a new subdirectory in the library folder.
   * A name collision gets a numbered suffix rather than resolving the existing entry.
   * @param {string} name
   * @param {string} [parentRel] - Parent directory relative to the root; the root when omitted.
   * @returns {Promise<string>} The relative path of the created directory.
   */
  async createDir(name, parentRel = '') {
    const problem = folderNameProblem(name);
    if (problem) throw new Error(problem);
    const parent = await this.dirAt(parentRel);
    const candidate = await freeFolderNameIn(parent, name);
    await parent.getDirectoryHandle(candidate, { create: true });
    return parentRel ? `${parentRel}/${candidate}` : candidate;
  }

  /**
   * Rename or move a directory, transferring its entire contents to the new path.
   * An interrupted transfer can duplicate files but never lose them.
   * @param {string} oldRel
   * @param {string} newRel
   * @returns {Promise<Map<string, number>>} Timestamp of every file that had to be copied, keyed by its new relative path.
   *    A moved file keeps its timestamp and is left out.
   */
  async renameDir(oldRel, newRel) {
    const oldCut = oldRel.lastIndexOf('/');
    const newCut = newRel.lastIndexOf('/');
    const oldName = oldRel.slice(oldCut + 1);
    const newName = newRel.slice(newCut + 1);
    const problem = folderNameProblem(newName);
    if (problem) throw new Error(problem);
    const oldParent = await this.dirAt(oldCut < 0 ? '' : oldRel.slice(0, oldCut));
    const newParent = await this.dirAt(newCut < 0 ? '' : newRel.slice(0, newCut));
    const src = await oldParent.getDirectoryHandle(oldName);
    if (await newParent.getFileHandle(newName).then(() => true, () => false)) throw new Error('a file with that name already exists');
    const existing = await newParent.getDirectoryHandle(newName).then((h) => h, () => null);
    if (existing && !(await existing.isSameEntry(src))) throw new Error('a folder with that name already exists');
    if (existing) {
      // A case-insensitive filesystem resolved the source itself, so creating the new name would transfer the tree into itself.
      // The temp name stays visible to the folder walk, so an interrupted hop cannot hide files.
      const tempName = await freeFolderNameIn(oldParent, `${newName}.renaming`);
      const prefix = oldCut < 0 ? '' : `${oldRel.slice(0, oldCut)}/`;
      await this.renameDir(oldRel, `${prefix}${tempName}`);
      return this.renameDir(`${prefix}${tempName}`, newRel);
    }
    const dest = await newParent.getDirectoryHandle(newName, { create: true });
    /** @type {Map<string, number>} */
    const moved = new Map();
    /** @type {Array<{srcDir: FileSystemDirectoryHandle, destDir: FileSystemDirectoryHandle, name: string, viaMove: boolean}>} */
    const placed = [];
    /** @type {?boolean} Whether file handles support move() here, decided by the first file. */
    let canMove = null;
    // The desktop app skips the per-move quarantine work that serializes moves in Chrome, so running eight moves at once is about three times faster there.
    const movesAtOnce = shellBridge() ? 8 : 1;
    /** @type {Set<Promise<void>>} Moves started and not yet settled. */
    const pending = new Set();
    /** @type {{error: unknown}} First error from an in-flight move, rethrown by the transfer loop. */
    const failure = { error: null };
    // The walk reads raw entries() rather than listFiles, so dot-files the library skips still travel with the folder.
    /**
     * @param {FileSystemDirectoryHandle} from
     * @param {FileSystemDirectoryHandle} to
     * @param {string} prefix
     */
    const transfer = async (from, to, prefix) => {
      // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
      for await (const [name, handle] of from.entries()) {
        if (handle.kind === 'directory') {
          await transfer(handle, await to.getDirectoryHandle(name, { create: true }), `${prefix}${name}/`);
          continue;
        }
        if (canMove === true && movesAtOnce > 1) {
          // Record rejections in failure.error instead of letting them propagate, because .finally() can drop a failed move from pending before Promise.race or Promise.all sees it.
          const move = /** @type {Promise<void>} */ (handle.move(to)).then(() => {
            placed.push({
              srcDir: from, destDir: to, name, viaMove: true,
            });
          }, (err) => {
            failure.error ??= err;
          }).finally(() => pending.delete(move));
          pending.add(move);
          if (pending.size >= movesAtOnce) await Promise.race(pending);
          if (failure.error) throw failure.error;
          continue;
        }
        let viaMove = false;
        if (canMove !== false && typeof handle.move === 'function') {
          try {
            await handle.move(to);
            canMove = true;
            viaMove = true;
          } catch (err) {
            if (canMove === true || !(err instanceof DOMException && err.name === 'NotSupportedError')) throw err;
            canMove = false;
          }
        } else if (canMove === null) canMove = false;
        if (!viaMove) {
          await writeFileIn(to, name, await handle.getFile());
          moved.set(`${prefix}${name}`, (await (await to.getFileHandle(name)).getFile()).lastModified);
        }
        placed.push({
          srcDir: from, destDir: to, name, viaMove,
        });
      }
      await Promise.all(pending);
      if (failure.error) throw failure.error;
    };
    try {
      await transfer(src, dest, `${newRel}/`);
    } catch (err) {
      await Promise.allSettled(pending);
      let allBack = true;
      for (const p of placed.reverse()) {
        try {
          if (p.viaMove) await /** @type {any} */ (await p.destDir.getFileHandle(p.name)).move(p.srcDir);
          else await deleteFileIn(p.destDir, p.name);
        } catch {
          allBack = false;
        }
      }
      if (allBack) await newParent.removeEntry(newName, { recursive: true }).catch(() => {});
      throw err;
    }
    await oldParent.removeEntry(oldName, { recursive: true });
    return moved;
  }

  /**
   * Move a directory into another directory of the library folder.
   * A collision in the destination gets a numbered suffix.
   * @param {string} relPath
   * @param {string} destDir - Destination directory relative to the root, '' for the root itself.
   * @param {string} [name] - The name to take in the destination.
   * @returns {Promise<{relPath: string, mtimes: Map<string, number>}>} The new path, and the timestamp of every transferred file keyed by its new relative path.
   */
  async moveDir(relPath, destDir, name = relPath.slice(relPath.lastIndexOf('/') + 1)) {
    const candidate = await freeFolderNameIn(await this.dirAt(destDir), name);
    const newRel = destDir ? `${destDir}/${candidate}` : candidate;
    return { relPath: newRel, mtimes: await this.renameDir(relPath, newRel) };
  }

  /**
   * @param {string} relPath
   * @returns {Promise<File>}
   */
  async readFile(relPath) {
    const cut = relPath.lastIndexOf('/');
    const dir = await this.dirAt(cut < 0 ? '' : relPath.slice(0, cut));
    return (await dir.getFileHandle(relPath.slice(cut + 1))).getFile();
  }

  /**
   * Cached origin PDF keys referenced by each document's active `.work` sidecar, keyed by document hash.
   * @type {Map<string, Set<string>>}
   */
  #originKeys = new Map();

  /**
   * Promise chain serializing sidecar, backup, and origin PDF mutations.
   * @type {Promise<unknown>}
   */
  #sidecarTurn = Promise.resolve();

  /**
   * Run a sidecar, backup, or origin PDF mutation after earlier queued mutations finish.
   * Concurrent sidecar and backup cleanups could each spare an origin PDF still referenced by the file the other is deleting.
   * @template T
   * @param {() => Promise<T>} change
   * @returns {Promise<T>}
   */
  #inSidecarTurn(change) {
    const turn = this.#sidecarTurn.then(change);
    this.#sidecarTurn = turn.catch(() => {});
    return turn;
  }

  /**
   * Read the origin PDF keys referenced by a saved sidecar or backup file.
   * @param {string} name
   * @returns {Promise<?Set<string>>} Null when the file is absent or empty.
   * @throws When the saved-file header is invalid or uses an unsupported format version.
   */
  async #originKeysIn(name) {
    for (const dir of [this.docsDir, this.otherDocsDir]) {
      const head = dir ? await dir.read(name, true) : null;
      if (!head) continue;
      /** @type {Array<{key: string}>} */
      const origins = (await readSavedHead(head, true)).blocks.session?.origins ?? [];
      return new Set(origins.map((origin) => origin.key));
    }
    return null;
  }

  /**
   * Delete stored origin PDFs for `hash` in `keys` that are not referenced by `name`.
   * Does nothing when `name` exists but cannot be parsed.
   * @param {string} hash
   * @param {Iterable<string>} keys
   * @param {string} name - Remaining sidecar or backup filename that may still reference the origin PDFs.
   */
  async #dropOrigins(hash, keys, name) {
    let named;
    try {
      named = await this.#originKeysIn(name);
    } catch {
      return;
    }
    for (const key of keys) {
      if (named?.has(key)) continue;
      for (const dir of [this.docsDir, this.otherDocsDir]) if (dir) await dir.remove(`${hash}.${key}.pdf`).catch(() => {});
    }
  }

  /**
   * Write a document's incremental `.work` sidecar and any new origin PDFs it references.
   * @param {string} hash
   * @param {ArrayBuffer|Uint8Array|Blob} data
   * @param {Array<{key: string, bytes: () => Promise<?(Uint8Array|Blob)>}>} [origins] - Origin PDFs referenced by `data`, loaded lazily only when not already stored.
   *   When `bytes()` resolves to null, writing that PDF file is skipped while `key` remains tracked.
   */
  async writeSidecar(hash, data, origins = []) {
    await this.#inSidecarTurn(async () => {
      const dir = await this.docsDirForWrite();
      const before = this.#originKeys.get(hash) ?? await this.#originKeysIn(`${hash}.work`).catch(() => null) ?? new Set();
      // Finish writing new origin PDFs before writing the sidecar so an interrupted save cannot leave the sidecar referencing an unwritten PDF.
      // Any unreferenced origin PDF left by an interrupted save is later deleted by sweepOrigins.
      for (const origin of origins) {
        if (await this.hasOrigin(hash, origin.key)) continue;
        const pdf = await origin.bytes();
        if (pdf) await dir.write(`${hash}.${origin.key}.pdf`, pdf);
      }
      await dir.write(`${hash}.work`, data);
      const now = new Set(origins.map((origin) => origin.key));
      this.#originKeys.set(hash, now);
      await this.#dropOrigins(hash, [...before].filter((key) => !now.has(key)), `${hash}.work.bak`);
    });
    if (!this.notesBeside && !this.persistAsked) {
      this.persistAsked = true;
      navigator.storage.persist?.().catch(() => {});
    }
  }

  /**
   * Read a document's `.work` sidecar as a Blob, or null when none exists.
   * @param {string} hash
   * @param {boolean} [head] - When true, the returned Blob may contain only the file's head.
   * @returns {Promise<?Blob>}
   */
  async sidecarBlob(hash, head = false) {
    for (const dir of [this.docsDir, this.otherDocsDir]) {
      const file = dir ? await dir.read(`${hash}.work`, head) : null;
      if (file) return file;
    }
    return null;
  }

  /** @param {string} hash @returns {Promise<?ArrayBuffer>} */
  async readSidecar(hash) {
    const file = await this.sidecarBlob(hash);
    return file ? file.arrayBuffer() : null;
  }

  /**
   * Whether origin PDF `key` is stored for document `hash`.
   * @param {string} hash
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async hasOrigin(hash, key) {
    const name = `${hash}.${key}.pdf`;
    return !!(await this.docsDir?.has(name)) || !!(await this.otherDocsDir?.has(name));
  }

  /**
   * Read a document's stored origin PDF for `key` as a Blob, or null when none exists.
   * @param {string} hash
   * @param {string} key
   * @returns {Promise<?Blob>}
   */
  async originBlob(hash, key) {
    for (const dir of [this.docsDir, this.otherDocsDir]) {
      const file = dir ? await dir.read(`${hash}.${key}.pdf`) : null;
      if (file) return file;
    }
    return null;
  }

  /**
   * Delete a document's sidecar and any origin PDFs it references that the backup does not.
   * @param {string} hash
   */
  async deleteSidecar(hash) {
    await this.#inSidecarTurn(async () => {
      const named = await this.#originKeysIn(`${hash}.work`).catch(() => null);
      for (const dir of [this.docsDir, this.otherDocsDir]) if (dir) await dir.remove(`${hash}.work`).catch(() => {});
      this.#originKeys.delete(hash);
      await this.#dropOrigins(hash, named ?? [], `${hash}.work.bak`);
    });
  }

  /**
   * @param {string} hash
   * @returns {Promise<boolean>}
   */
  async backupSidecar(hash) {
    return this.#inSidecarTurn(async () => {
      const file = await this.sidecarBlob(hash);
      if (!file) return false;
      await (await this.docsDirForWrite()).write(`${hash}.work.bak`, file);
      return true;
    });
  }

  /**
   * Put the backed-up sidecar back in place and drop the backup.
   * @param {string} hash
   * @returns {Promise<boolean>} Whether a backup existed.
   */
  async restoreSidecarBackup(hash) {
    return this.#inSidecarTurn(async () => {
      const dir = await this.docsDirForWrite();
      const file = await dir.read(`${hash}.work.bak`);
      if (!file) return false;
      const replaced = await this.#originKeysIn(`${hash}.work`).catch(() => null);
      await dir.write(`${hash}.work`, file);
      await dir.remove(`${hash}.work.bak`).catch(() => {});
      this.#originKeys.delete(hash);
      await this.#dropOrigins(hash, replaced ?? [], `${hash}.work`);
      return true;
    });
  }

  /**
   * Delete a document's sidecar backup and any origin PDFs it references that the sidecar does not.
   * @param {string} hash
   */
  async deleteSidecarBackup(hash) {
    await this.#inSidecarTurn(async () => {
      const named = await this.#originKeysIn(`${hash}.work.bak`).catch(() => null);
      for (const dir of [this.docsDir, this.otherDocsDir]) if (dir) await dir.remove(`${hash}.work.bak`).catch(() => {});
      await this.#dropOrigins(hash, named ?? [], `${hash}.work`);
    });
  }

  /** Delete every stored origin PDF not referenced by its document's sidecar or sidecar backup. */
  async sweepOrigins() {
    await this.#inSidecarTurn(async () => {
      /** @type {Map<string, ?Set<string>>} Origin keys referenced by each document's sidecar and backup, or null when either cannot be read. */
      const named = new Map();
      for (const dir of [this.docsDir, this.otherDocsDir]) {
        for (const name of dir ? await dir.names() : []) {
          const origin = ORIGIN_FILE.exec(name);
          if (!origin) continue;
          const [, hash, key] = origin;
          if (!named.has(hash)) {
            named.set(hash, await Promise.all([this.#originKeysIn(`${hash}.work`), this.#originKeysIn(`${hash}.work.bak`)])
              .then(([work, backup]) => new Set([...work ?? [], ...backup ?? []]), () => null));
          }
          const keys = named.get(hash);
          if (keys && !keys.has(key)) await /** @type {DocsDir} */ (dir).remove(name).catch(() => {});
        }
      }
    });
  }

  /**
   * Write a document's base `.bin` records file.
   * @param {string} hash
   * @param {Blob} blob
   */
  async writeRecords(hash, blob) {
    const dir = await /** @type {FileSystemDirectoryHandle} */ (this.dataDir).getDirectoryHandle('records', { create: true });
    await writeFileIn(dir, `${hash}.bin`, blob);
  }

  /** @param {string} hash @returns {Promise<?File>} */
  async recordsBlob(hash) {
    const dir = await /** @type {FileSystemDirectoryHandle} */ (this.dataDir).getDirectoryHandle('records').catch(() => null);
    return dir ? readFileIn(dir, `${hash}.bin`) : null;
  }

  /** @param {string} hash */
  async deleteRecords(hash) {
    const dir = await /** @type {FileSystemDirectoryHandle} */ (this.dataDir).getDirectoryHandle('records').catch(() => null);
    if (dir) await deleteFileIn(dir, `${hash}.bin`);
  }

  /** @param {string} hash @param {Blob} blob */
  async writeThumb(hash, blob) {
    await writeFileIn(/** @type {FileSystemDirectoryHandle} */ (this.thumbsDir), `${hash}.jpg`, blob);
  }

  /** @param {string} hash @returns {Promise<?Blob>} */
  async readThumb(hash) {
    return readFileIn(/** @type {FileSystemDirectoryHandle} */ (this.thumbsDir), `${hash}.jpg`);
  }

  /** @param {string} hash */
  async deleteThumb(hash) {
    await deleteFileIn(/** @type {FileSystemDirectoryHandle} */ (this.thumbsDir), `${hash}.jpg`);
  }

  /**
   * @param {string} hash
   * @param {string} name
   * @param {Blob} blob
   */
  async #writePageFile(hash, name, blob) {
    const dir = await /** @type {FileSystemDirectoryHandle} */ (this.pagesDir).getDirectoryHandle(hash, { create: true });
    const replaced = await readFileIn(dir, name);
    await writeFileIn(dir, name, blob);
    if (this.rasterBytes !== null) {
      this.rasterBytes += blob.size - (replaced?.size ?? 0);
      if (this.rasterBytes > this.rasterBudget) this.trimDue = true;
    }
  }

  /**
   * @param {string} hash
   * @param {string} name
   * @returns {Promise<?File>}
   */
  async #readPageFile(hash, name) {
    try {
      const dir = await /** @type {FileSystemDirectoryHandle} */ (this.pagesDir).getDirectoryHandle(hash);
      return await readFileIn(dir, name);
    } catch {
      return null;
    }
  }

  /**
   * First capture-group match for every file in `hash`'s page directory matching `pattern`.
   * @param {string} hash
   * @param {RegExp} pattern
   * @returns {Promise<Set<string>>}
   */
  async #listPageFiles(hash, pattern) {
    /** @type {Set<string>} */
    const out = new Set();
    const dir = await /** @type {FileSystemDirectoryHandle} */ (this.pagesDir).getDirectoryHandle(hash).catch(() => null);
    if (!dir) return out;
    // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
    for await (const [name, handle] of dir.entries()) {
      const m = pattern.exec(name);
      if (m && handle.kind === 'file') out.add(m[1]);
    }
    return out;
  }

  /**
   * Store a page preview for `sourcePageN` and optional edit `key`.
   * @param {string} hash
   * @param {number} sourcePageN
   * @param {Blob} blob
   * @param {string} [key]
   */
  async writePageRaster(hash, sourcePageN, blob, key = '') {
    await this.#writePageFile(hash, `${key ? 'e' : 'p'}-${previewId(sourcePageN, key)}.webp`, blob);
  }

  /** @param {string} hash @param {number} sourcePageN @param {string} [key] @returns {Promise<?Blob>} */
  async readPageRaster(hash, sourcePageN, key = '') {
    return this.#readPageFile(hash, `${key ? 'e' : 'p'}-${previewId(sourcePageN, key)}.webp`);
  }

  /**
   * Delete a stored page preview.
   * @param {string} hash
   * @param {number} sourcePageN
   * @param {string} key
   */
  async deletePageRaster(hash, sourcePageN, key) {
    const dir = await /** @type {FileSystemDirectoryHandle} */ (this.pagesDir).getDirectoryHandle(hash).catch(() => null);
    if (!dir) return;
    const name = `${key ? 'e' : 'p'}-${previewId(sourcePageN, key)}.webp`;
    const file = await readFileIn(dir, name);
    if (!file) return;
    await deleteFileIn(dir, name);
    if (this.rasterBytes !== null) this.rasterBytes -= file.size;
  }

  /**
   * Stored page-preview ids for `hash`.
   * @param {string} hash
   * @returns {Promise<Set<string>>}
   */
  async listPageRasters(hash) {
    return this.#listPageFiles(hash, /^[pe]-(\d+(?:-[0-9a-f]+)?)\.webp$/);
  }

  /**
   * @param {string} hash
   * @param {number} sourcePageN
   * @param {Blob} blob
   */
  async writePageThumb(hash, sourcePageN, blob) {
    // A page thumbnail lives beside the document's page rasters, so the raster budget, the trim and the clearing of previews cover it with them.
    await this.#writePageFile(hash, `t-${sourcePageN}.jpg`, blob);
  }

  /** @param {string} hash @param {number} sourcePageN @returns {Promise<?Blob>} */
  async readPageThumb(hash, sourcePageN) {
    return this.#readPageFile(hash, `t-${sourcePageN}.jpg`);
  }

  /**
   * The source pages of `hash` that have a stored thumbnail.
   * @param {string} hash
   * @returns {Promise<Set<number>>}
   */
  async listPageThumbs(hash) {
    return new Set([...await this.#listPageFiles(hash, /^t-(\d+)\.jpg$/)].map(Number));
  }

  /**
   * @param {string} hash
   */
  async deletePageRasters(hash) {
    const pagesDir = /** @type {FileSystemDirectoryHandle} */ (this.pagesDir);
    const dir = await pagesDir.getDirectoryHandle(hash).catch(() => null);
    if (!dir) return;
    let bytes = 0;
    // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
    for await (const [, handle] of dir.entries()) if (handle.kind === 'file') bytes += (await handle.getFile()).size;
    try {
      await pagesDir.removeEntry(hash, { recursive: true });
      if (this.rasterBytes !== null) this.rasterBytes -= bytes;
    } catch { /* A directory that would not go still counts. */ }
  }

  /**
   * Byte totals of what the app keeps for the folder.
   * `index` covers the manifest, the search index and the covers.
   * @returns {Promise<{previews: number, index: number, searchAndCovers: number, notes: number, details: number}>}
   */
  async measure() {
    const index = await sizeOfDir(this.dataDir, new Set(['pages', 'docs', FOLDER_FILE]));
    const manifestFile = await readFileIn(/** @type {FileSystemDirectoryHandle} */ (this.dataDir), MANIFEST_FILE);
    let notes = 0;
    let details = 0;
    for (const dir of [this.docsDir, this.otherDocsDir]) {
      for (const file of dir ? await dir.list() : []) {
        if (file.name === DETAILS_FILE) details += file.size;
        else notes += file.size;
      }
    }
    return {
      previews: await sizeOfDir(this.pagesDir),
      index,
      searchAndCovers: index - (manifestFile?.size ?? 0),
      notes,
      details,
    };
  }

  /**
   * Every root folder the app keeps data for, whether the registry lists it or its data outlived its record.
   * A root folder without a record has a null `handle`, and the name its data directory recorded, when it recorded one.
   * `docs` is its manifest's document count, or null without a manifest, and `path` is where the desktop shell last saw it.
   * @returns {Promise<Array<{id: string, handle: ?FileSystemDirectoryHandle, name: ?string, listed: boolean, available: boolean,
   *   notesBeside: boolean, sizes: {previews: number, index: number, notes: number, details: number},
   *   work: {files: number, edited: number, recognized: number, details: number, detailsFile: boolean, unknown: boolean, docs: ?number},
   *   docs: ?number, lastOpened: number, path: ?string}>>}
   */
  static async inventory() {
    const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR).catch(() => null);
    /** @type {Set<string>} */
    const dirs = new Set();
    // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
    if (appRoot) for await (const [name, handle] of appRoot.entries()) if (handle.kind === 'directory') dirs.add(name);
    // On the desktop a root folder's saved work sits outside the site's storage, and can outlive everything kept there.
    /** @type {Map<string, {name: ?string, path: ?string, lastOpened: number}>} */
    const shellRecords = new Map();
    for (const dir of await shellBridge()?.savedWork?.dirs() ?? []) shellRecords.set(dir.id, { name: dir.name, path: dir.path ?? null, lastOpened: dir.lastOpened ?? 0 });
    /**
     * @param {string} id
     * @param {?FileSystemDirectoryHandle} handle
     * @param {{listed: boolean, available: boolean, notesBeside: boolean}} state
     */
    const item = async (id, handle, state) => {
      const record = await LibraryStore.folderRecordIn(id);
      const shellRecord = shellRecords.get(id);
      const work = await LibraryStore.savedWorkIn(id);
      return {
        id,
        handle,
        name: handle?.name ?? shellRecord?.name ?? record.name,
        ...state,
        sizes: await LibraryStore.sizesIn(id),
        work,
        docs: work.docs,
        lastOpened: record.lastOpened || shellRecord?.lastOpened || 0,
        path: shellRecord?.path ?? null,
      };
    };
    const out = [];
    const recorded = new Set();
    for (const r of await LibraryStore.recentRecords()) {
      // A record whose root folder never finished opening has no notesBeside setting and no stored data.
      if (!r.id || typeof r.notesBeside !== 'boolean') continue;
      recorded.add(r.id);
      out.push(await item(r.id, r.handle, { listed: r.listed !== false, available: await LibraryStore.folderExists(r.handle), notesBeside: r.notesBeside }));
    }
    for (const id of new Set([...dirs, ...shellRecords.keys()])) {
      if (!recorded.has(id)) out.push(await item(id, null, { listed: false, available: false, notesBeside: false }));
    }
    return out;
  }

  /**
   * The manifest kept for a root folder, open or closed.
   * @param {string} id
   * @returns {Promise<?LibraryManifest>} Null when none is stored or it cannot be read.
   */
  static async manifestIn(id) {
    if (!id) return null;
    const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR).catch(nullIfAbsent);
    const dataDir = appRoot ? await appRoot.getDirectoryHandle(id).catch(nullIfAbsent) : null;
    const file = dataDir ? await readFileIn(dataDir, MANIFEST_FILE) : null;
    if (!file) return null;
    try {
      const manifest = JSON.parse(await file.text());
      return manifest && typeof manifest === 'object' && manifest.docs ? manifest : null;
    } catch {
      return null;
    }
  }

  /**
   * The name and last opening a root folder's data directory recorded.
   * @param {string} id
   * @returns {Promise<{name: ?string, lastOpened: number}>}
   */
  static async folderRecordIn(id) {
    const none = { name: null, lastOpened: 0 };
    if (!id) return none;
    const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR).catch(nullIfAbsent);
    const dataDir = appRoot ? await appRoot.getDirectoryHandle(id).catch(nullIfAbsent) : null;
    const file = dataDir ? await readFileIn(dataDir, FOLDER_FILE) : null;
    if (!file) return none;
    try {
      const record = JSON.parse(await file.text());
      return { name: typeof record?.name === 'string' ? record.name : null, lastOpened: typeof record?.lastOpened === 'number' ? record.lastOpened : 0 };
    } catch {
      return none;
    }
  }

  /**
   * Byte totals of what the app keeps for a root folder, open or closed.
   * @param {string} id
   * @returns {Promise<{previews: number, index: number, notes: number, details: number}>}
   */
  static async sizesIn(id) {
    const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR).catch(nullIfAbsent);
    const dir = appRoot && id ? await appRoot.getDirectoryHandle(id).catch(nullIfAbsent) : null;
    let notes = 0;
    let details = 0;
    try {
      for (const file of await (await LibraryStore.appDocs(id, false))?.list() ?? []) {
        if (file.name === DETAILS_FILE) details += file.size;
        else notes += file.size;
      }
    } catch { /* A directory that cannot be read counts as nothing, and `savedWorkIn` reports it as not counted. */ }
    return {
      previews: await sizeOfDir(dir ? await dir.getDirectoryHandle('pages').catch(() => null) : null),
      index: await sizeOfDir(dir, new Set(['pages', 'docs', FOLDER_FILE])),
      notes,
      details,
    };
  }

  /**
   * How far a folder matches the documents a manifest lists.
   * Up to 30 documents spread through the manifest are looked for at their recorded paths with their recorded sizes.
   * When most are not there, the folder's first 2,000 entries are searched for the rest by name and size, which finds documents moved within it.
   * @param {FileSystemDirectoryHandle} handle
   * @param {LibraryManifest} manifest
   * @returns {Promise<{checked: number, found: number, moved: number}>}
   */
  static async matchFolder(handle, manifest) {
    const entries = Object.entries(manifest.docs).filter(([, e]) => e && e.size > 0);
    const step = Math.max(1, Math.floor(entries.length / 30));
    /** @type {typeof entries} */
    const sample = [];
    for (let i = 0; i < entries.length && sample.length < 30; i += step) sample.push(entries[i]);
    /** @type {Map<string, number>} Documents not at their recorded paths, by name and size. */
    const missing = new Map();
    let found = 0;
    for (const [relPath, e] of sample) {
      const parts = relPath.split('/');
      const name = /** @type {string} */ (parts.pop());
      try {
        let dir = handle;
        for (const part of parts) dir = await dir.getDirectoryHandle(part);
        if ((await (await dir.getFileHandle(name)).getFile()).size === e.size) {
          found++;
          continue;
        }
      } catch { /* Not at its recorded path. */ }
      const key = `${name}\u0000${e.size}`;
      missing.set(key, (missing.get(key) ?? 0) + 1);
    }
    let moved = 0;
    if (missing.size && found < Math.ceil(sample.length * 0.8)) {
      const names = new Set([...missing.keys()].map((key) => key.slice(0, key.indexOf('\u0000'))));
      const stack = [handle];
      let seen = 0;
      while (stack.length && seen < 2000) {
        const dir = /** @type {{entries(): AsyncIterable<[string, FileSystemDirectoryHandle | FileSystemFileHandle]>}} */ (/** @type {unknown} */ (stack.pop()));
        try {
          for await (const [name, h] of dir.entries()) {
            if (++seen > 2000) break;
            if (name.startsWith('.')) continue;
            if (h.kind === 'directory') stack.push(h);
            else if (names.has(name)) {
              const key = `${name}\u0000${(await h.getFile()).size}`;
              const left = missing.get(key) ?? 0;
              if (left) {
                moved++;
                missing.set(key, left - 1);
              }
            }
          }
        } catch { /* A folder that cannot be listed holds nothing to match. */ }
      }
    }
    return { checked: sample.length, found, moved };
  }

  /**
   * Copy a closed root folder's in-app saved work into `dest` as plain files.
   * @param {string} id
   * @param {FileSystemDirectoryHandle} dest
   * @returns {Promise<number>} How many files were written.
   */
  static async exportNotes(id, dest) {
    return copyDocs([await LibraryStore.appDocs(id, false)], dest);
  }

  /**
   * Copy this root folder's saved work into `dest` as plain files.
   * @param {FileSystemDirectoryHandle} dest
   * @returns {Promise<number>} How many files were written.
   */
  async exportNotes(dest) {
    return copyDocs([this.docsDir, this.otherDocsDir], dest);
  }

  /**
   * Document hashes in `hashes` that have saved work in `from` and none in this root folder.
   * @param {DocsDir} from
   * @param {Set<string>} hashes
   * @returns {Promise<string[]>}
   */
  async savedWorkToTake(from, hashes) {
    const own = new Set();
    for (const dir of [this.docsDir, this.otherDocsDir]) for (const file of dir ? await dir.list() : []) own.add(file.name);
    const out = [];
    for (const { name } of await from.list()) {
      const hash = /^([0-9a-f]{16})\.work$/.exec(name)?.[1];
      if (hash && hashes.has(hash) && !own.has(name)) out.push(hash);
    }
    return out;
  }

  /**
   * Copy or move sidecars and their referenced origin PDFs for `hashes` from `from` into this root folder.
   * @param {DocsDir} from
   * @param {string[]} hashes
   * @param {boolean} move
   */
  async takeSavedWork(from, hashes, move) {
    const names = move ? await from.names() : [];
    for (const hash of hashes) {
      const file = await from.read(`${hash}.work`);
      if (!file) continue;
      /** @type {Array<{key: string}>} */
      let origins = [];
      try {
        origins = (await readSavedHead(file, true)).blocks.session?.origins ?? [];
      } catch { /* A sidecar this build cannot read is taken as it is. */ }
      await this.writeSidecar(hash, file, origins.map(({ key }) => ({ key, bytes: () => from.read(`${hash}.${key}.pdf`) })));
      if (!move) continue;
      // `.work.bak` is an undo backup from a finished session and is not transferred.
      // Delete it and all origin PDFs for `hash` so `from` does not stay listed as having saved work.
      for (const name of names) {
        if (name === `${hash}.work` || name === `${hash}.work.bak` || ORIGIN_FILE.exec(name)?.[1] === hash) await from.remove(name).catch(() => {});
      }
    }
  }

  /**
   * How many documents here would gain details from the details file in `from`.
   * @param {DocsDir} from
   * @param {Object<string, LibraryDocEntry>} docs - The manifest's documents.
   * @returns {Promise<number>}
   */
  async detailsToTake(from, docs) {
    const file = await from.read(DETAILS_FILE);
    if (!file) return 0;
    const details = /** @type {DocDetails} */ (this.details);
    await details.refresh();
    return importRecords(structuredClone(details.data), parseDetails(await file.text()), docsHere(docs)).taken;
  }

  /**
   * Bring the details `from` holds for documents here, matched by path and then by hash, filling the fields that are empty here.
   * On a move, the records brought leave `from`, and its file goes with the last of them.
   * @param {DocsDir} from
   * @param {Object<string, LibraryDocEntry>} docs - The manifest's documents.
   * @param {boolean} move
   * @returns {Promise<number>} How many documents gained details.
   */
  async takeDetails(from, docs, move) {
    const file = await from.read(DETAILS_FILE);
    if (!file) return 0;
    const source = parseDetails(await file.text());
    const details = /** @type {DocDetails} */ (this.details);
    await details.refresh();
    const { taken, matched } = importRecords(details.data, source, docsHere(docs));
    await details.save();
    if (move && matched.length) {
      for (const key of matched) delete source.docs[key];
      if (Object.keys(source.docs).length) await from.write(DETAILS_FILE, new Blob([serializeDetails(source)]));
      else await from.remove(DETAILS_FILE).catch(() => {});
    }
    return taken;
  }

  /** Delete the details of every document, in both docs directories. */
  async deleteDetails() {
    await /** @type {DocDetails} */ (this.details).clear(async () => {
      for (const dir of [this.docsDir, this.otherDocsDir]) if (dir) await dir.remove(DETAILS_FILE);
    });
  }

  /**
   * Whether the folder holds saved work, and how much, how many documents have details, and whether a details file exists at all.
   * A caller treats a result with `unknown` set as saved work present, since nothing may be deleted on a count that failed.
   * @param {LibraryManifest} manifest
   * @returns {Promise<{files: number, edited: number, recognized: number, details: number, detailsFile: boolean, unknown: boolean}>}
   */
  async savedWork(manifest) {
    const entries = Object.values(manifest.docs);
    const edited = entries.filter((e) => e && e.editedAt).length;
    const recognized = entries.filter((e) => e && e.recognizedAt).length;
    let files = 0;
    let details = 0;
    let detailsFile = false;
    try {
      await /** @type {DocDetails} */ (this.details).refresh();
      details = Object.keys(/** @type {DocDetails} */ (this.details).docs).length;
    } catch { /* Corrupt details.json. */ }
    try {
      for (const dir of [this.docsDir, this.otherDocsDir]) {
        for (const file of dir ? await dir.list() : []) {
          if (file.name.endsWith('.work')) files++;
          else if (file.name === DETAILS_FILE) detailsFile = true;
        }
      }
    } catch {
      return {
        files, edited, recognized, details, detailsFile, unknown: true,
      };
    }
    return {
      files, edited, recognized, details, detailsFile, unknown: false,
    };
  }

  /**
   * Document hashes with a sidecar, sidecar backup, or stored origin PDF in either docs directory.
   * @returns {Promise<Set<string>>}
   */
  async savedWorkHashes() {
    const out = new Set();
    for (const dir of [this.docsDir, this.otherDocsDir]) {
      for (const file of dir ? await dir.list() : []) {
        const m = /^([0-9a-f]{16})\.work(?:\.bak)?$/.exec(file.name) ?? ORIGIN_FILE.exec(file.name);
        if (m) out.add(m[1]);
      }
    }
    return out;
  }

  async clearPreviews() {
    const pagesDir = /** @type {FileSystemDirectoryHandle} */ (this.pagesDir);
    const names = [];
    // @ts-ignore - keys() is missing from lib.dom's FileSystemDirectoryHandle.
    for await (const name of pagesDir.keys()) names.push(name);
    for (const name of names) await pagesDir.removeEntry(name, { recursive: true }).catch(() => {});
    this.rasterBytes = null;
  }

  /** Delete the regenerable files of the open root folder while keeping the `search` directory in place. */
  async deleteCaches() {
    const dataDir = /** @type {FileSystemDirectoryHandle} */ (this.dataDir);
    // Removing `search` invalidates the directory handle held by the open search worker, breaking subsequent index writes.
    await LibraryStore.deleteCachesUnder(dataDir, true);
    this.thumbsDir = await dataDir.getDirectoryHandle('thumbs', { create: true });
    this.pagesDir = await dataDir.getDirectoryHandle('pages', { create: true });
    this.rasterBytes = null;
  }

  /**
   * @param {FileSystemDirectoryHandle} dataDir
   * @param {boolean} [keepSearch] - Keep the `search` directory in place.
   */
  static async deleteCachesUnder(dataDir, keepSearch = false) {
    const names = [];
    // @ts-ignore - keys() is missing from lib.dom's FileSystemDirectoryHandle.
    for await (const name of dataDir.keys()) if (name !== 'docs' && name !== MANIFEST_FILE && name !== FOLDER_FILE && !(keepSearch && name === 'search')) names.push(name);
    for (const name of names) await dataDir.removeEntry(name, { recursive: true }).catch(() => {});
  }

  /**
   * Delete the regenerable data of a closed folder.
   * @param {string} id
   */
  static async deleteCachesIn(id) {
    if (!id) return;
    try {
      const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR);
      await LibraryStore.deleteCachesUnder(await appRoot.getDirectoryHandle(id));
    } catch { /* Nothing stored. */ }
  }

  /**
   * Delete everything the app keeps for this root folder, plus any `docs` directory in its `.scribe` folder.
   * Removing that directory needs write access to the root folder, without which it silently stays.
   */
  async deleteAll() {
    await LibraryStore.deleteAppData(this.id);
    // Only the docs directory goes, since other programs keep their own data in `.scribe`.
    if (this.folderDataDir) await this.folderDataDir.removeEntry('docs', { recursive: true }).catch(() => {});
    this.docsDir = null;
    this.otherDocsDir = null;
  }

  /**
   * Delete a root folder's site-storage directory and desktop saved-work directory.
   * @param {string} id
   */
  static async deleteAppData(id) {
    if (!id) return;
    await shellBridge()?.savedWork?.remove(id);
    try {
      const appRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle(APP_DATA_DIR);
      await appRoot.removeEntry(id, { recursive: true });
    } catch { /* Nothing stored. */ }
  }

  /**
   * Whether a closed folder holds saved work in the app, how many documents its details file covers, and whether that file exists at all.
   * A caller treats a result with `unknown` set as saved work present, since nothing may be deleted on a count that failed.
   * `docs` is the manifest's document count, or null without a manifest.
   * @param {string} id
   * @returns {Promise<{files: number, edited: number, recognized: number, details: number, detailsFile: boolean, unknown: boolean, docs: ?number}>}
   */
  static async savedWorkIn(id) {
    try {
      const docs = await LibraryStore.appDocs(id, false);
      const names = docs ? await docs.list() : [];
      const files = names.filter((f) => f.name.endsWith('.work')).length;
      const detailsFile = names.some((f) => f.name === DETAILS_FILE);
      let details = 0;
      const text = docs && detailsFile ? await docs.read(DETAILS_FILE) : null;
      if (text) {
        try {
          details = Object.keys(parseDetails(await text.text()).docs).length;
        } catch { /* Corrupt details.json. */ }
      }
      const manifest = await LibraryStore.manifestIn(id);
      const entries = Object.values(manifest?.docs ?? {});
      return {
        files,
        edited: entries.filter((e) => e && e.editedAt).length,
        recognized: entries.filter((e) => e && e.recognizedAt).length,
        details,
        detailsFile,
        unknown: false,
        docs: manifest ? entries.length : null,
      };
    } catch {
      return {
        files: 0, edited: 0, recognized: 0, details: 0, detailsFile: false, unknown: true, docs: null,
      };
    }
  }

  /**
   * Move the sidecars into the root folder's hidden `.scribe/docs` directory, or back into the app.
   * Both directions write into the root folder, so both require write access to it.
   * @param {boolean} beside
   */
  async setNotesBeside(beside) {
    if (beside === this.notesBeside) return;
    const from = this.docsDir;
    const to = beside ? await this.#besideDocs() : /** @type {DocsDir} */ (await LibraryStore.appDocs(this.id, true));
    // Reads find the files already moved, even when the move stops partway.
    this.otherDocsDir = to;
    // The move takes its turn among the details session's reads and writes, so a save under way cannot land in the directory being emptied.
    await /** @type {DocDetails} */ (this.details).inTurn(async () => {
      const names = (from ? await from.list() : []).map((file) => file.name);
      const there = new Map((await to.list()).map((file) => [file.name, file.size]));
      // A same-named file at the destination is a conflict unless it is empty or holds the same bytes, which a move that stopped partway leaves behind.
      const waiting = [];
      const copied = new Set();
      /** Merged `details.json` text when both directories have one, with the moving copy's fields winning. @type {?string} */
      let mergedDetails = null;
      for (const name of names) {
        if (!there.get(name)) continue;
        const source = await /** @type {DocsDir} */ (from).read(name);
        const dest = await to.read(name);
        if (name === DETAILS_FILE) {
          if (source && dest) mergedDetails = serializeDetails(mergeDetails(emptyDetails(), parseDetails(await source.text()), parseDetails(await dest.text())));
          copied.add(name);
          continue;
        }
        if (source && dest && dest.size === source.size && (await hashBytes(await dest.arrayBuffer())) === (await hashBytes(await source.arrayBuffer()))) copied.add(name);
        else waiting.push(name);
      }
      if (waiting.length) {
        throw new Error(`${waiting.length} file${waiting.length === 1 ? '' : 's'} with the same name ${waiting.length === 1 ? 'is' : 'are'} already where the notes would go.`);
      }
      for (const name of names) {
        if (name === DETAILS_FILE && mergedDetails) await to.write(name, new Blob([mergedDetails]));
        const source = copied.has(name) ? null : await /** @type {DocsDir} */ (from).read(name);
        if (source) await to.write(name, source);
        // A source that cannot be removed stops the move here, so the setting never flips while files remain.
        await /** @type {DocsDir} */ (from).remove(name);
      }
      this.docsDir = to;
      this.otherDocsDir = from;
      this.notesBeside = beside;
      if (!beside && this.folderDataDir) {
        // Only the docs directory goes, since other programs keep their own data in `.scribe`.
        await this.folderDataDir.removeEntry('docs', { recursive: true }).catch(() => {});
        this.otherDocsDir = null;
      }
    });
    await LibraryStore.updateRecord(this.root, { notesBeside: beside });
    await /** @type {DocDetails} */ (this.details).refresh().catch(() => {});
  }

  /**
   * Delete the thumbnails and page previews no manifest entry references, evict previews past the budget, and record the total.
   * Also delete stored origin PDFs not referenced by a sidecar or sidecar backup.
   * @param {LibraryManifest} manifest
   */
  async trimCaches(manifest) {
    await this.sweepOrigins().catch(() => {});
    const entries = Object.values(manifest.docs);
    const inUse = new Set(entries.map((e) => e.hash));
    const settled = !entries.some((e) => e.status === 'pending');
    const { thumbsDir, pagesDir } = this;
    // Yield a macrotask every 256 entries, since for-await alone stays on the microtask queue when iterator batches are already resolved.
    if (settled && thumbsDir) {
      const names = [];
      let seen = 0;
      // @ts-ignore - keys() is missing from lib.dom's FileSystemDirectoryHandle.
      for await (const name of thumbsDir.keys()) {
        if (name.endsWith('.jpg')) names.push(name);
        if (++seen % 256 === 0) await new Promise((resolve) => { setTimeout(resolve); });
      }
      for (const name of names) if (!inUse.has(name.slice(0, -4))) await deleteFileIn(thumbsDir, name);
    }
    const recordsDir = settled ? await /** @type {FileSystemDirectoryHandle} */ (this.dataDir).getDirectoryHandle('records').catch(() => null) : null;
    if (recordsDir) {
      const names = [];
      let seen = 0;
      for await (const name of recordsDir.keys()) {
        if (name.endsWith('.bin')) names.push(name);
        if (++seen % 256 === 0) await new Promise((resolve) => { setTimeout(resolve); });
      }
      for (const name of names) {
        if (!inUse.has(name.slice(0, -4))) await deleteFileIn(recordsDir, name);
      }
    }
    if (!pagesDir) return;
    /** @type {Map<string, number>} */
    const lastUse = new Map();
    for (const e of entries) if (e.hash) lastUse.set(e.hash, Math.max(lastUse.get(e.hash) || 0, e.lastOpened || 0, e.added || 0));
    /** @type {Array<[string, FileSystemDirectoryHandle]>} */
    const dirs = [];
    // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
    for await (const [hash, handle] of pagesDir.entries()) if (handle.kind === 'directory') dirs.push([hash, handle]);
    /** @type {Array<{hash: string, bytes: number, use: number}>} */
    const kept = [];
    let total = 0;
    for (const [hash, handle] of dirs) {
      if (settled && !inUse.has(hash)) {
        await pagesDir.removeEntry(hash, { recursive: true }).catch(() => {});
        continue;
      }
      let bytes = 0;
      /** @type {Array<[string, number]>} */
      const obsolete = [];
      const live = liveEditPreviewIds(entries, hash);
      // @ts-ignore - entries() is missing from lib.dom's FileSystemDirectoryHandle.
      for await (const [name, fileHandle] of handle.entries()) {
        if (fileHandle.kind !== 'file') continue;
        const { size } = await fileHandle.getFile();
        bytes += size;
        // Matching exact `t-`, `p-`, and `e-` names also sweeps legacy `<n>.webp`, `r<v>-<n>.webp`, and `[tpe]<v>-*` cache files.
        const edit = /^e-(\d+-[0-9a-f]+)\.webp$/.exec(name)?.[1];
        const current = edit !== undefined ? live === null || live.has(edit) : /^(?:t-\d+\.jpg|p-\d+\.webp)$/.test(name);
        if (!current) obsolete.push([name, size]);
      }
      for (const [name, size] of obsolete) {
        try {
          await handle.removeEntry(name);
          bytes -= size;
        } catch { /* A file that would not go still counts. */ }
      }
      // A directory no entry references may belong to a pending entry, so it is evicted last.
      kept.push({ hash, bytes, use: lastUse.get(hash) ?? Infinity });
      total += bytes;
    }
    kept.sort((a, b) => a.use - b.use);
    for (const rec of kept) {
      if (total <= this.rasterBudget) break;
      try {
        await pagesDir.removeEntry(rec.hash, { recursive: true });
        total -= rec.bytes;
      } catch { /* A directory that would not go still counts. */ }
    }
    this.rasterBytes = total;
  }
}
