// The library store's method surface over a PDF portfolio's embedded files, held in memory while the portfolio is open.
// The library view, its ingest and its preview panes call these methods without knowing the files live inside another PDF, so this surface has to stay in step with LibraryStore.
import { RASTER_BUDGET_BYTES, previewId, liveEditPreviewIds } from './libraryStore.js';

/**
 * @typedef {Object} PortfolioMember
 * @property {string} relPath - The path the library keys the file by: its folder path and display name, made unique within the folder.
 * @property {import('../../js/pdf/parseAttachments.js').AttachmentFile} file
 */

/** @param {import('../../js/pdf/parseAttachments.js').AttachmentFile} file */
const mtimeOf = (file) => (file.modDate ? Date.parse(file.modDate) || 0 : 0);

export class PortfolioStore {
  /**
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc - The portfolio document, whose worker serves the members' bytes.
   * @param {string} name - The portfolio's display name.
   */
  constructor(doc, name) {
    this.doc = doc;
    /** Stands in for `LibraryStore.root`, the folder handle, of which the library reads only the name. */
    this.root = { name };
    /** @type {?number} */
    this.rasterBytes = null;
    this.rasterBudget = RASTER_BUDGET_BYTES;
    this.trimDue = false;
    /** @type {?() => Promise<unknown>} Unused, since a portfolio writes no manifest. */
    this.beforeManifestWrite = null;
    /** @type {Map<string, PortfolioMember>} */
    this.members = new Map();
    /** @type {Map<string, Promise<ArrayBuffer>>} Decoded bytes by attachment key, so ingest, preview and open decode each member once. */
    this.bytes = new Map();
    /** @type {Map<string, ArrayBuffer>} */
    this.sidecars = new Map();
    /** @type {Map<string, ArrayBuffer>} */
    this.sidecarBackups = new Map();
    /** @type {Map<string, Uint8Array|Blob>} Origin PDFs holding pages inserted from other sources, keyed by `${hash}.${key}`. */
    this.origins = new Map();
    /** @type {Map<string, Array<string>>} Origin keys referenced by each member's sidecar, keyed by member hash. */
    this.sidecarOrigins = new Map();
    /** @type {Map<string, Array<string>>} Origin keys referenced by each member's sidecar backup, keyed by member hash. */
    this.backupOrigins = new Map();
    /** @type {Map<string, Blob>} */
    this.recordFiles = new Map();
    /** @type {Map<string, Blob>} */
    this.thumbs = new Map();
    /** @type {Map<string, Map<number, Blob>>} */
    this.rasters = new Map();
    /** @type {Map<string, Map<number, Blob>>} */
    this.pageThumbs = new Map();

    const { files, collection } = doc.attachments;
    /** @type {Array<string>} The collection's folders as the paths the library keys its subdirectories by, parent-first. */
    this.folders = [];
    /** @type {Map<number, string>} */
    const pathOfFolder = new Map();
    for (const f of collection?.folders ?? []) {
      // A slash inside a name would read as a path separator in the library's keys, so it becomes the division slash.
      const parent = pathOfFolder.get(f.parentId);
      const path = (parent ? `${parent}/` : '') + (f.name.replace(/\//g, '\u2215') || `Folder ${f.id}`);
      pathOfFolder.set(f.id, path);
      this.folders.push(path);
    }
    files.forEach((file) => {
      const base = (file.name || file.key).replace(/\//g, '\u2215');
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : '';
      const dir = file.folderId != null ? pathOfFolder.get(file.folderId) : undefined;
      const prefix = dir ? `${dir}/` : '';
      let relPath = `${prefix}${base}`;
      // One folder's members can share a display name, because the name tree keys them uniquely but their `/UF` names need not differ.
      for (let n = 2; this.members.has(relPath); n++) relPath = `${prefix}${stem} (${n})${ext}`;
      this.members.set(relPath, { relPath, file });
    });
  }

  /** @param {string} relPath */
  memberOf(relPath) {
    return this.members.get(relPath)?.file ?? null;
  }

  /** @param {string} key - An attachment key, as `doc.attachments.collection.initial` names one. */
  relPathOfKey(key) {
    for (const m of this.members.values()) if (m.file.key === key) return m.relPath;
    return null;
  }

  /** Clear the in-memory caches held for the portfolio. */
  dispose() {
    this.bytes.clear();
    this.sidecars.clear();
    this.sidecarBackups.clear();
    this.origins.clear();
    this.sidecarOrigins.clear();
    this.backupOrigins.clear();
    this.recordFiles.clear();
    this.thumbs.clear();
    this.rasters.clear();
    this.pageThumbs.clear();
    this.rasterBytes = 0;
  }

  // --- The LibraryStore surface -------------------------------------------

  // eslint-disable-next-line class-methods-use-this
  async permissionState() {
    return 'granted';
  }

  // eslint-disable-next-line class-methods-use-this
  async requestPermission() {
    return 'granted';
  }

  // eslint-disable-next-line class-methods-use-this
  async init() { /* Nothing to create: everything lives in memory. */ }

  /** @returns {Promise<import('./libraryStore.js').LibraryManifest>} A fresh manifest, because a portfolio's records live only while it is open. */
  // eslint-disable-next-line class-methods-use-this
  async readManifest() {
    return {
      version: 1, docs: {}, dirs: [], others: [],
    };
  }

  // eslint-disable-next-line class-methods-use-this, no-unused-vars
  async writeManifest(manifest) { /* The instance holds the one manifest object. */ }

  /**
   * Every folder, then every member, PDFs as documents and the rest as other files, in name-tree order.
   * @returns {AsyncGenerator<{relPath: string, name: string, kind: 'dir' | 'other'} | {relPath: string, name: string, kind: 'file', size: number, mtime: number}>}
   */
  async* listFiles() {
    for (const path of this.folders) yield { relPath: path, name: path.split('/').pop() || path, kind: 'dir' };
    for (const m of this.members.values()) {
      const name = m.relPath.split('/').pop() || m.relPath;
      // The library's rule for what is a document, kept the same here so both surfaces list the same kinds of file.
      if (name.toLowerCase().endsWith('.pdf')) {
        yield {
          relPath: m.relPath, name, kind: 'file', size: m.file.size ?? 0, mtime: mtimeOf(m.file),
        };
      } else {
        yield { relPath: m.relPath, name, kind: 'other' };
      }
    }
  }

  /**
   * A member's bytes as a `File` named after it, decoded by the portfolio's worker once and held for the surface's life.
   * @param {string} relPath
   * @returns {Promise<File>}
   */
  async readFile(relPath) {
    const m = this.members.get(relPath);
    if (!m) throw new Error(`No file in the portfolio is named “${relPath}”.`);
    let pending = this.bytes.get(m.file.key);
    if (!pending) {
      pending = this.doc.getAttachmentBytes(m.file.key);
      this.bytes.set(m.file.key, pending);
      pending.catch(() => this.bytes.delete(m.file.key));
    }
    const buf = await pending;
    return new File([buf], m.relPath, { type: m.file.mimeType || 'application/octet-stream', lastModified: mtimeOf(m.file) });
  }

  /**
   * Delete origin PDFs for `hash` that are not referenced by the member's sidecar or sidecar backup.
   * @param {string} hash
   */
  #dropUnnamedOrigins(hash) {
    const named = new Set([...this.sidecarOrigins.get(hash) ?? [], ...this.backupOrigins.get(hash) ?? []]);
    for (const name of [...this.origins.keys()]) {
      if (name.startsWith(`${hash}.`) && !named.has(name.slice(hash.length + 1))) this.origins.delete(name);
    }
  }

  /**
   * @param {string} hash
   * @param {ArrayBuffer|Blob} data
   * @param {Array<{key: string, bytes: () => Promise<?(Uint8Array|Blob)>}>} [origins] - Origin PDFs referenced by the sidecar.
   */
  async writeSidecar(hash, data, origins = []) {
    for (const origin of origins) {
      if (this.origins.has(`${hash}.${origin.key}`)) continue;
      const pdf = await origin.bytes();
      if (pdf) this.origins.set(`${hash}.${origin.key}`, pdf);
    }
    this.sidecars.set(hash, data instanceof Blob ? await data.arrayBuffer() : data);
    this.sidecarOrigins.set(hash, origins.map((origin) => origin.key));
    this.#dropUnnamedOrigins(hash);
  }

  /** @param {string} hash @returns {Promise<?ArrayBuffer>} */
  async readSidecar(hash) {
    return this.sidecars.get(hash) ?? null;
  }

  /** @param {string} hash @returns {Promise<?Blob>} */
  async sidecarBlob(hash) {
    const data = this.sidecars.get(hash);
    return data ? new Blob([data]) : null;
  }

  /** @param {string} hash @param {string} key @returns {Promise<boolean>} */
  async hasOrigin(hash, key) {
    return this.origins.has(`${hash}.${key}`);
  }

  /** @param {string} hash @param {string} key @returns {Promise<?Blob>} */
  async originBlob(hash, key) {
    const pdf = this.origins.get(`${hash}.${key}`);
    return pdf ? new Blob([pdf]) : null;
  }

  /** @param {string} hash */
  async deleteSidecar(hash) {
    this.sidecars.delete(hash);
    this.sidecarOrigins.delete(hash);
    this.#dropUnnamedOrigins(hash);
  }

  /** @param {string} hash @returns {Promise<boolean>} Whether there was a sidecar to back up. */
  async backupSidecar(hash) {
    const data = this.sidecars.get(hash);
    if (!data) return false;
    this.sidecarBackups.set(hash, data);
    this.backupOrigins.set(hash, this.sidecarOrigins.get(hash) ?? []);
    return true;
  }

  /** @param {string} hash @returns {Promise<boolean>} Whether a backup existed. */
  async restoreSidecarBackup(hash) {
    const data = this.sidecarBackups.get(hash);
    if (!data) return false;
    this.sidecars.set(hash, data);
    this.sidecarOrigins.set(hash, this.backupOrigins.get(hash) ?? []);
    this.sidecarBackups.delete(hash);
    this.backupOrigins.delete(hash);
    this.#dropUnnamedOrigins(hash);
    return true;
  }

  /** @param {string} hash */
  async deleteSidecarBackup(hash) {
    this.sidecarBackups.delete(hash);
    this.backupOrigins.delete(hash);
    this.#dropUnnamedOrigins(hash);
  }

  /** @param {string} hash @param {Blob} blob */
  async writeRecords(hash, blob) {
    this.recordFiles.set(hash, blob);
  }

  /** @param {string} hash @returns {Promise<?Blob>} */
  async recordsBlob(hash) {
    return this.recordFiles.get(hash) ?? null;
  }

  /** @param {string} hash */
  async deleteRecords(hash) {
    this.recordFiles.delete(hash);
  }

  /** @param {string} hash @param {Blob} blob */
  async writeThumb(hash, blob) {
    this.thumbs.set(hash, blob);
  }

  /** @param {string} hash @returns {Promise<?Blob>} */
  async readThumb(hash) {
    return this.thumbs.get(hash) ?? null;
  }

  /** @param {string} hash */
  async deleteThumb(hash) {
    this.thumbs.delete(hash);
  }

  /**
   * @template {number|string} K
   * @param {Map<string, Map<K, Blob>>} byHash
   * @param {string} hash
   * @param {K} n
   * @param {Blob} blob
   */
  #writePageBlob(byHash, hash, n, blob) {
    let pages = byHash.get(hash);
    if (!pages) {
      pages = new Map();
      byHash.set(hash, pages);
    }
    this.rasterBytes = (this.rasterBytes ?? 0) - (pages.get(n)?.size ?? 0) + blob.size;
    if (this.rasterBytes > this.rasterBudget) this.trimDue = true;
    pages.set(n, blob);
  }

  /** @param {string} hash @param {number} sourcePageN @param {Blob} blob @param {string} [key] */
  async writePageRaster(hash, sourcePageN, blob, key = '') {
    this.#writePageBlob(this.rasters, hash, previewId(sourcePageN, key), blob);
  }

  /** @param {string} hash @param {number} sourcePageN @param {string} [key] @returns {Promise<?Blob>} */
  async readPageRaster(hash, sourcePageN, key = '') {
    return this.rasters.get(hash)?.get(previewId(sourcePageN, key)) ?? null;
  }

  /** @param {string} hash @param {number} sourcePageN @param {string} key */
  async deletePageRaster(hash, sourcePageN, key) {
    const pages = this.rasters.get(hash);
    const blob = pages?.get(previewId(sourcePageN, key));
    if (!pages || !blob) return;
    pages.delete(previewId(sourcePageN, key));
    this.rasterBytes = (this.rasterBytes ?? 0) - blob.size;
  }

  /** @param {string} hash @returns {Promise<Set<string>>} Stored page-preview ids for `hash`. */
  async listPageRasters(hash) {
    return new Set(this.rasters.get(hash)?.keys());
  }

  /** @param {string} hash @param {number} sourcePageN @param {Blob} blob */
  async writePageThumb(hash, sourcePageN, blob) {
    this.#writePageBlob(this.pageThumbs, hash, sourcePageN, blob);
  }

  /** @param {string} hash @param {number} sourcePageN @returns {Promise<?Blob>} */
  async readPageThumb(hash, sourcePageN) {
    return this.pageThumbs.get(hash)?.get(sourcePageN) ?? null;
  }

  /** @param {string} hash @returns {Promise<Set<number>>} The source pages of `hash` that have a stored thumbnail. */
  async listPageThumbs(hash) {
    return new Set(this.pageThumbs.get(hash)?.keys());
  }

  /** @param {string} hash */
  async deletePageRasters(hash) {
    for (const byHash of [this.rasters, this.pageThumbs]) {
      for (const blob of byHash.get(hash)?.values() ?? []) this.rasterBytes = (this.rasterBytes ?? 0) - blob.size;
      byHash.delete(hash);
    }
  }

  /** @param {import('./libraryStore.js').LibraryManifest} manifest */
  async trimCaches(manifest) {
    const entries = Object.values(manifest.docs);
    const inUse = new Set(entries.map((e) => e.hash));
    if (!entries.some((e) => e.status === 'pending')) {
      for (const map of [this.thumbs, this.rasters, this.pageThumbs, this.recordFiles]) {
        for (const hash of [...map.keys()]) {
          if (!inUse.has(hash)) map.delete(hash);
        }
      }
    }
    for (const [hash, pages] of this.rasters) {
      const live = liveEditPreviewIds(entries, hash);
      if (!live) continue;
      for (const id of [...pages.keys()]) {
        if (id.includes('-') && !live.has(id)) pages.delete(id);
      }
    }
    /** @type {Map<string, number>} */
    const lastUse = new Map();
    for (const e of entries) if (e.hash) lastUse.set(e.hash, Math.max(lastUse.get(e.hash) || 0, e.lastOpened || 0, e.added || 0));
    const kept = [...new Set([...this.rasters.keys(), ...this.pageThumbs.keys()])].map((hash) => {
      let bytes = 0;
      for (const byHash of [this.rasters, this.pageThumbs]) for (const blob of byHash.get(hash)?.values() ?? []) bytes += blob.size;
      return { hash, bytes, use: lastUse.get(hash) ?? Infinity };
    });
    kept.sort((a, b) => a.use - b.use);
    let total = kept.reduce((acc, r) => acc + r.bytes, 0);
    for (const rec of kept) {
      if (total <= this.rasterBudget) break;
      this.rasters.delete(rec.hash);
      this.pageThumbs.delete(rec.hash);
      total -= rec.bytes;
    }
    this.rasterBytes = total;
  }

  /**
   * A portfolio folder as a stand-in for a `FileSystemDirectoryHandle`.
   * It implements only the methods the ingest calls.
   * @param {string} relDir
   */
  async dirAt(relDir) {
    if (relDir && !this.folders.includes(relDir)) throw new Error(`No folder in the portfolio is named “${relDir}”.`);
    const inDir = [...this.members.values()].filter((m) => (m.relPath.includes('/') ? m.relPath.slice(0, m.relPath.lastIndexOf('/')) : '') === relDir);
    const nameOf = (/** @type {PortfolioMember} */ m) => m.relPath.slice(m.relPath.lastIndexOf('/') + 1);
    return {
      keys: async function* keys() {
        for (const m of inDir) yield nameOf(m);
      },
      getFileHandle: async (/** @type {string} */ name) => {
        const m = inDir.find((x) => nameOf(x) === name);
        if (!m) throw new Error(`No file in the portfolio is named “${name}”.`);
        return { getFile: () => this.readFile(m.relPath) };
      },
    };
  }

  // A portfolio holds what its author put in it, so the folder operations throw.

  // eslint-disable-next-line class-methods-use-this
  async importSourceFile() {
    throw new Error('A portfolio is read-only.');
  }

  // eslint-disable-next-line class-methods-use-this
  async moveFile() {
    throw new Error('A portfolio is read-only.');
  }

  // eslint-disable-next-line class-methods-use-this
  async createDir() {
    throw new Error('A portfolio is read-only.');
  }

  // eslint-disable-next-line class-methods-use-this
  async renameDir() {
    throw new Error('A portfolio is read-only.');
  }
}
