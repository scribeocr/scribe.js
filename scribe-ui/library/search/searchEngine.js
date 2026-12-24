import { compareHits, evaluate } from './searchEvaluator.js';
import {
  encodePageBlocks, joinPageBlocks, readPageBoxes, readPageRecord,
} from './searchPageRecords.js';
import {
  PAGE_KEY_SPAN, compareBytes, openSegment, readAllPostings, writeSegment,
} from './searchSegment.js';
import { HEAP_STRING, HEAP_TYPED_ARRAY, utf8Encode } from './searchBytes.js';
import { MARKER_TERM, TOKENIZER_DEFAULTS, tokenizePage } from './searchTokenizer.js';

/**
 * The engine's settings.
 * A timing harness outside this repository changes them one at a time against these defaults, so a setting the app never changes is still in use.
 */
export const ENGINE_DEFAULTS = Object.freeze({
  /** The number of hit pages at which the exact answer's sweep stops. */
  bound: 100,
  cacheBytes: 16 << 20,
  /**
   * How many files stay open between reads.
   * A file a read is using is never closed, so a query may open more.
   */
  maxOpenFiles: 48,
  mergeTarget: 30,
  mergeFactor: 10,
  /** The most documents the engine holds before it writes them as one batch. */
  batchDocs: 100,
  /** The most word positions the engine holds before it writes the batch. */
  batchPositions: 1000000,
  /**
   * The last word is read as a prefix too.
   * The pages holding a longer word in its place follow the pages holding it as typed.
   */
  prefixLastWord: true,
  fallbackTiers: true,
  /** How many pages the ranked pass keeps, the best. */
  tierBound: 100,
  /**
   * Whether the fallback tiers are skipped for a query whose exact answer stopped at its bound.
   * On a large library, running them for such a query visits every page holding its common terms and delays the next query's first paint.
   */
  tiersSkipBounded: true,
  sweepByCost: true,
  seekCostBytes: 16,
  rankSpan: false,
  firstScreenDocs: 20,
  firstScreenPages: 4,
  /** How far before its first match an excerpt starts, in characters, when no sentence starts nearer. */
  snippetLead: 24,
  /** How far after its first match an excerpt runs, in characters. */
  snippetReach: 200,
  /**
   * The tokenizer rules an empty index is built under.
   * An index that holds documents keeps its own.
   */
  tokenizer: TOKENIZER_DEFAULTS,
  /**
   * @type {'varint'|'packed'}
   */
  encoding: 'packed',
});

const CHUNK = 1 << 16;

/** How far before its first match an excerpt looks for the start of the sentence that holds it, in characters. */
const SNIPPET_SENTENCE_LOOKBACK = 36;
/**
 * The most characters an excerpt's cut gives up to land between two words.
 * A longer word is cut where the reach ends.
 */
const SNIPPET_WORD_SNAP = 20;
const CLOSING_MARKS = '"”’\')]';
/** Words that a period follows without ending a sentence, as filings and citations print them. */
const SNIPPET_ABBREVIATIONS = new Set([
  'v', 'vs', 'no', 'nos', 'inc', 'co', 'corp', 'ltd', 'mr', 'mrs', 'ms', 'dr', 'jr', 'sr', 'st', 'cal', 'cir', 'fed', 'supp', 'app', 'civ', 'proc', 'rptr',
  'id', 'cf', 'etc', 'al', 'sec', 'art', 'ex', 'dkt', 'doc', 'p', 'pp', 'ed', 'u.s', 'u.s.c', 'e.g', 'i.e',
]);

/**
 * Where the sentence ended by the mark at `i` stops, past any closing quotes and brackets, or -1 when the mark ends no sentence.
 * A mark ends one when a space and then a capital, a digit or an opening mark follow it, or the text ends there.
 * @param {string} text
 * @param {number} i
 */
const sentenceEndAt = (text, i) => {
  const mark = text[i];
  if (mark !== '.' && mark !== '!' && mark !== '?') return -1;
  if (mark === '.' && (text[i - 1] === '.' || text[i + 1] === '.')) return -1;
  let end = i + 1;
  while (end < text.length && CLOSING_MARKS.includes(text[end])) end++;
  if (end < text.length && !/\s/.test(text[end])) return -1;
  let next = end;
  while (next < text.length && /\s/.test(text[next])) next++;
  if (next < text.length && !/[\p{Lu}0-9“"‘([§]/u.test(text[next])) return -1;
  if (mark === '.') {
    let wordStart = i;
    while (wordStart > 0 && /[A-Za-z.]/.test(text[wordStart - 1])) wordStart--;
    const word = text.slice(wordStart, i).toLowerCase();
    // An initial, as in a name or "J. App.", ends no sentence either.
    if (word.length === 1 || SNIPPET_ABBREVIATIONS.has(word)) return -1;
  }
  return end;
};

/**
 * @typedef {Object} SearchStorage
 * @property {() => Promise<string[]>} list
 * @property {(name: string) => Promise<{size: number, read: (offset: number, length: number) => Uint8Array, close: () => void}>} open
 * @property {(name: string, bytes: Uint8Array) => Promise<void>} write
 * @property {(name: string) => Promise<void>} remove
 */

/**
 * @returns {SearchStorage}
 */
export const memoryStorage = () => {
  /** @type {Map<string, Uint8Array>} */
  const files = new Map();
  return {
    list: async () => [...files.keys()],
    open: async (name) => {
      const bytes = files.get(name);
      if (!bytes) throw new Error(`NotFoundError: ${name}`);
      return { size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length), close: () => {} };
    },
    write: async (name, bytes) => {
      files.set(name, bytes.slice());
    },
    remove: async (name) => {
      files.delete(name);
    },
  };
};

/**
 * @typedef {Object} ManifestSegment
 * @property {string} name
 * @property {number} bytes
 * @property {Array<{hash: string, pages: number, records: string, recordBytes?: number, ingestSeq: number}>} docs
 * @property {number[]} dead
 */

/**
 * @param {SearchStorage} storage
 * @param {Partial<typeof ENGINE_DEFAULTS>} [settings]
 */
export const createSearchEngine = (storage, settings = {}) => {
  const options = { ...ENGINE_DEFAULTS, ...settings, tokenizer: { ...TOKENIZER_DEFAULTS, ...(settings.tokenizer || {}) } };
  if (options.encoding !== 'varint' && options.encoding !== 'packed') throw new Error(`Unknown postings encoding ${JSON.stringify(options.encoding)}`);

  /** @type {Map<string, Uint8Array>} */
  const chunks = new Map();
  let cacheBytes = 0;
  /**
   * @type {Map<string, {handle: {size: number, read: (offset: number, length: number) => Uint8Array, close: () => void},
   *   view: {size: number, read: (offset: number, length: number) => Uint8Array}}>}
   */
  const open = new Map();
  /** @type {Map<string, number>} */
  const pins = new Map();
  let reads = 0;
  let markerSkips = 0;
  let readBytes = 0;
  const planned = {
    queries: 0, segments: 0, advanced: 0, sought: 0, rangeMerged: 0,
  };
  /**
   * A file's cached view.
   * It reads through whichever handle the file has open, so a segment reader outlives a close and a reopen of its file.
   * Only read through it while the file is acquired.
   * @param {string} name
   * @param {number} size
   */
  const viewOf = (name, size) => ({
    size,
    read: (offset, length) => {
      if (length <= 0) return new Uint8Array(0);
      const end = Math.min(size, offset + length);
      const first = Math.floor(offset / CHUNK);
      const last = Math.floor((end - 1) / CHUNK);
      const chunkOf = (c) => {
        const key = `${name}#${c}`;
        let bytes = chunks.get(key);
        if (bytes) {
          chunks.delete(key);
          chunks.set(key, bytes);
          return bytes;
        }
        const entry = open.get(name);
        if (!entry) throw new Error(`read of ${name}, which is not open`);
        const at = c * CHUNK;
        const want = Math.min(CHUNK, size - at);
        bytes = entry.handle.read(at, want);
        if (bytes.length !== want) throw new Error(`short read of ${name} at ${at}: ${bytes.length} of ${want} bytes`);
        reads++;
        readBytes += bytes.length;
        chunks.set(key, bytes);
        cacheBytes += bytes.length;
        while (cacheBytes > options.cacheBytes && chunks.size > 1) {
          const oldest = /** @type {[string, Uint8Array]} */ (chunks.entries().next().value);
          chunks.delete(oldest[0]);
          cacheBytes -= oldest[1].length;
        }
        return bytes;
      };
      if (first === last) {
        const c = chunkOf(first);
        return c.subarray(offset - first * CHUNK, end - first * CHUNK);
      }
      const out = new Uint8Array(end - offset);
      let at = 0;
      for (let c = first; c <= last; c++) {
        const bytes = chunkOf(c);
        const from = c === first ? offset - c * CHUNK : 0;
        const to = c === last ? end - c * CHUNK : bytes.length;
        out.set(bytes.subarray(from, to), at);
        at += to - from;
      }
      return out;
    },
  });
  /** @type {Map<string, Promise<NonNullable<ReturnType<typeof open.get>>>>} */
  const opening = new Map();
  const evict = () => {
    for (const segmentsToo of [false, true]) {
      for (const [name, entry] of open) {
        if (open.size <= options.maxOpenFiles) return;
        if (pins.has(name) || (!segmentsToo && readers.has(name))) continue;
        open.delete(name);
        entry.handle.close();
      }
    }
  };
  /** @param {string} name */
  const release = (name) => {
    const left = (pins.get(name) || 1) - 1;
    if (left) pins.set(name, left);
    else pins.delete(name);
    evict();
  };
  /**
   * Open a file, or take its open handle, for a read.
   * The file is pinned from this call until its matching `release`, so no eviction can close it under the read.
   * @param {string} name
   */
  const acquire = async (name) => {
    pins.set(name, (pins.get(name) || 0) + 1);
    try {
      let entry = open.get(name);
      if (entry) {
        open.delete(name);
        open.set(name, entry);
      } else {
        let pending = opening.get(name);
        if (!pending) {
          pending = storage.open(name).then((handle) => {
            const opened = { handle, view: viewOf(name, handle.size) };
            open.set(name, opened);
            return opened;
          });
          opening.set(name, pending);
          pending.then(() => opening.delete(name), () => opening.delete(name));
        }
        entry = await pending;
      }
      return entry.view;
    } catch (err) {
      release(name);
      throw err;
    }
  };
  /** @param {string} name */
  const closeFile = (name) => {
    const have = open.get(name);
    if (have) {
      have.handle.close();
      open.delete(name);
    }
    for (const key of chunks.keys()) {
      if (key.startsWith(`${name}#`)) {
        cacheBytes -= /** @type {Uint8Array} */ (chunks.get(key)).length;
        chunks.delete(key);
      }
    }
  };
  /** @param {string} name */
  const removeFile = async (name) => {
    closeFile(name);
    await storage.remove(name).catch(() => {});
  };

  /**
   * @type {{generation: number, next: number, nextIngestSeq: number, segments: ManifestSegment[], tokenizer?: import('./searchTokenizer.js').TokenizerRules}}
   */
  let manifest = {
    generation: 0, next: 1, nextIngestSeq: 0, segments: [],
  };
  /** @type {Map<string, {reader: ReturnType<typeof openSegment>, dead: Set<number>}>} */
  const readers = new Map();
  let manifestBytes = 0;
  /**
   * The tokenizer rules the index is built under.
   * All of its pages and queries must share them, so this session's rules apply only while the index is empty.
   * @type {import('./searchTokenizer.js').TokenizerRules}
   */
  let indexRules = { ...options.tokenizer };
  let collection = { pages: 0, positions: 0 };
  const recount = () => {
    let pages = 0;
    let positions = 0;
    for (const s of manifest.segments) {
      const r = readers.get(s.name);
      if (!r) continue;
      for (let i = 0; i < r.reader.docs.length; i++) {
        if (r.dead.has(i)) continue;
        pages += r.reader.docs[i].pageCount;
        positions += r.reader.docs[i].positions;
      }
    }
    collection = { pages, positions };
  };

  const writeManifest = async () => {
    manifest.generation++;
    manifest.tokenizer = indexRules;
    const bytes = new TextEncoder().encode(JSON.stringify(manifest));
    manifestBytes = bytes.length;
    await storage.write(`gen-${String(manifest.generation).padStart(6, '0')}.json`, bytes);
    // Opening the index removes every generation but the one it reads, so the previous one is the only other on disk.
    if (manifest.generation > 1) await storage.remove(`gen-${String(manifest.generation - 1).padStart(6, '0')}.json`).catch(() => {});
  };
  /** @param {ManifestSegment} seg */
  const readerOf = async (seg) => {
    let r = readers.get(seg.name);
    if (!r) {
      const file = await acquire(seg.name);
      try {
        r = { reader: openSegment(file), dead: new Set(seg.dead) };
      } finally {
        release(seg.name);
      }
      readers.set(seg.name, r);
    } else {
      r.dead = new Set(seg.dead);
    }
    return r;
  };
  const liveSegments = () => manifest.segments.filter((s) => s.dead.length < s.docs.length);
  /** @param {string} hash */
  const findLive = (hash) => {
    for (const seg of manifest.segments) {
      const ord = seg.docs.findIndex((d, i) => d.hash === hash && !seg.dead.includes(i));
      if (ord >= 0) return { seg, ord };
    }
    return null;
  };

  const loadIndex = async () => {
    manifest = {
      generation: 0, next: 1, nextIngestSeq: 0, segments: [],
    };
    const names = await storage.list();
    let best = 0;
    for (const n of names) {
      const m = /^gen-(\d+)\.json$/.exec(n);
      if (m && Number(m[1]) > best) best = Number(m[1]);
    }
    if (best) {
      const genName = `gen-${String(best).padStart(6, '0')}.json`;
      const f = await acquire(genName);
      try {
        manifest = JSON.parse(new TextDecoder().decode(f.read(0, f.size)));
        manifestBytes = f.size;
      } catch {
        manifest = {
          generation: best, next: 1, nextIngestSeq: 0, segments: [],
        };
      } finally {
        release(genName);
      }
      closeFile(genName);
      const present = new Set(names);
      manifest.segments = manifest.segments.filter((s) => present.has(s.name));
    }
    indexRules = manifest.segments.length ? { ...manifest.tokenizer } : { ...options.tokenizer };
    const referenced = new Set();
    for (const s of manifest.segments) {
      referenced.add(s.name);
      for (const d of s.docs) referenced.add(d.records);
    }
    for (const n of names) {
      if (/^(seg|pr)-\d+\.bin$/.test(n) && !referenced.has(n)) await storage.remove(n).catch(() => {});
      const m = /^gen-(\d+)\.json$/.exec(n);
      if (m && Number(m[1]) !== manifest.generation) await storage.remove(n).catch(() => {});
    }
    for (const s of manifest.segments) await readerOf(s);
    recount();
  };
  /** @type {?Promise<void>} */
  let opened = null;
  const openIndex = () => {
    if (!opened) {
      opened = loadIndex().catch((err) => {
        opened = null;
        throw err;
      });
    }
    return opened;
  };

  const mergeDown = async () => {
    while (liveSegments().length > options.mergeTarget) {
      const sources = liveSegments().sort((a, b) => a.bytes - b.bytes).slice(0, options.mergeFactor);
      /** @type {Array<{seg: ManifestSegment, reader: ReturnType<typeof openSegment>, dead: Set<number>, remap: Map<number, number>}>} */
      const inputs = [];
      /** @type {Array<{input: number, ordinal: number, doc: ManifestSegment['docs'][number], pageLengths: Uint16Array}>} */
      const live = [];
      for (const seg of sources) {
        const { reader, dead } = await readerOf(seg);
        seg.docs.forEach((d, i) => {
          if (!dead.has(i)) {
            live.push({
              input: inputs.length, ordinal: i, doc: d, pageLengths: reader.docs[i].pageLengths,
            });
          }
        });
        inputs.push({
          seg, reader, dead, remap: new Map(),
        });
      }
      // Documents go in ingest order, as in every segment, so the exact sweep's early stop keeps the same pages however the merges fall.
      live.sort((a, b) => a.doc.ingestSeq - b.doc.ingestSeq);
      /** @type {ManifestSegment['docs']} */
      const docs = [];
      const docTable = [];
      for (const x of live) {
        inputs[x.input].remap.set(x.ordinal, docs.length);
        docs.push(x.doc);
        docTable.push({ hash: x.doc.hash, pageCount: x.doc.pages, pageLengths: x.pageLengths });
      }
      /** @type {string[]} */
      const held = [];
      let written;
      try {
        for (const s of sources) {
          await acquire(s.name);
          held.push(s.name);
        }
        const iters = inputs.map((inp) => inp.reader.terms());
        const heads = iters.map((it) => it.next());
        const merged = function* mergedTerms() {
          while (heads.some((h) => !h.done)) {
            let best = -1;
            for (let i = 0; i < heads.length; i++) {
              if (heads[i].done) continue;
              if (best < 0 || compareBytes(heads[i].value.bytes, heads[best].value.bytes) < 0) best = i;
            }
            const { bytes } = heads[best].value;
            const entries = [];
            let holders = 0;
            for (let i = 0; i < heads.length; i++) {
              if (heads[i].done || compareBytes(heads[i].value.bytes, bytes) !== 0) continue;
              const { remap, reader } = inputs[i];
              for (const pe of readAllPostings(reader, heads[i].value)) {
                const ord = Math.floor(pe.key / PAGE_KEY_SPAN);
                const to = remap.get(ord);
                if (to === undefined) continue;
                entries.push({ key: to * PAGE_KEY_SPAN + (pe.key % PAGE_KEY_SPAN), values: pe.values });
              }
              holders++;
              heads[i] = iters[i].next();
            }
            // Each source's entries come in the merged key order, but the sources' documents interleave in it.
            if (holders > 1) entries.sort((a, b) => a.key - b.key);
            if (entries.length) yield { bytes, entries };
          }
        };
        written = writeSegment(docTable, merged(), options.encoding);
      } finally {
        for (const name of held) release(name);
      }
      const name = `seg-${manifest.next++}.bin`;
      await storage.write(name, written);
      const sourceNames = new Set(sources.map((s) => s.name));
      manifest.segments = manifest.segments.filter((s) => !sourceNames.has(s.name));
      manifest.segments.push({
        name, bytes: written.length, docs, dead: [],
      });
      await writeManifest();
      for (const s of sources) {
        readers.delete(s.name);
        await removeFile(s.name);
      }
      await readerOf(/** @type {ManifestSegment} */ (manifest.segments[manifest.segments.length - 1]));
    }
    const dropped = manifest.segments.filter((s) => s.dead.length >= s.docs.length);
    if (dropped.length) {
      manifest.segments = manifest.segments.filter((s) => s.dead.length < s.docs.length);
      await writeManifest();
      for (const s of dropped) {
        readers.delete(s.name);
        await removeFile(s.name);
      }
    }
  };

  /**
   * Mark a document's live copy dead.
   * Remove its page-record file only once a generation that no longer names it is written.
   * @param {string} hash
   * @returns {?string} The dead copy's page-record file.
   */
  const tombstone = (hash) => {
    const live = findLive(hash);
    if (!live) return null;
    live.seg.dead.push(live.ord);
    const r = readers.get(live.seg.name);
    if (r) r.dead.add(live.ord);
    return live.seg.docs[live.ord].records;
  };

  /**
   * @param {string} hash
   * @param {number} page
   * @returns {Promise<{rec: ?import('./searchPageRecords.js').PageRecord, boxes: ?{dims: {width: number, height: number}, boxes: Array<import('./searchPageRecords.js').Box>}}>}
   */
  const readPage = async (hash, page) => {
    const live = findLive(hash);
    if (!live) return { rec: null, boxes: null };
    const name = live.seg.docs[live.ord].records;
    const file = await acquire(name);
    try {
      const rec = await readPageRecord(file, page);
      return { rec, boxes: rec ? await readPageBoxes(file, page) : null };
    } finally {
      release(name);
    }
  };

  /**
   * @param {import('./searchPageRecords.js').PageRecord} rec
   * @returns {(v: number) => number}
   */
  const tokenIndexOf = (rec) => {
    const values = rec.pos.map((p, i) => (p << 1) | rec.span[i]);
    // Emission order is not value order: a joined hyphenation (2p + 1) comes before its first half (2p).
    const order = values.map((v, i) => i).sort((a, b) => values[a] - values[b]);
    return (v) => {
      let lo = 0;
      let hi = order.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (values[order[mid]] < v) lo = mid + 1;
        else hi = mid;
      }
      return lo < order.length && values[order[lo]] === v ? order[lo] : -1;
    };
  };

  /**
   * Return the 0-based page-wide word indices for each occurrence.
   * @param {import('./searchPageRecords.js').PageRecord} rec
   * @param {Array<[number, number]>} marks - (position << 1 | span) values of each occurrence's first and last token.
   * @param {(v: number) => number} indexOf
   * @returns {Array<Array<number>>}
   */
  const wordsOf = (rec, marks, indexOf) => {
    const groups = [];
    // A word with no token, such as a line number right after a line-end hyphenation, lies inside an occurrence's range without being part of it.
    const tokenWords = new Set(rec.wordIndex);
    for (const [a, b] of marks) {
      const i = indexOf(a);
      const j = indexOf(b);
      if (i < 0 || j < 0) continue;
      const from = rec.wordIndex[i];
      // A joined hyphenation's second half is the token two after the joined one, and its word need not be the next word.
      const to = rec.span[j] && j + 2 < rec.wordIndex.length ? rec.wordIndex[j + 2] : rec.wordIndex[j];
      const group = [];
      for (let k = from; k <= to; k++) if (tokenWords.has(k)) group.push(k);
      if (group.length) groups.push(group);
    }
    return groups;
  };

  /**
   * Return the word bounding boxes for each occurrence.
   * @param {import('./searchPageRecords.js').PageRecord} rec
   * @param {Array<import('./searchPageRecords.js').Box>} boxes
   * @param {Array<[number, number]>} marks
   * @param {(v: number) => number} indexOf
   */
  const rectsOf = (rec, boxes, marks, indexOf) => wordsOf(rec, marks, indexOf)
    .map((group) => group.filter((place) => place < boxes.length).map((place) => boxes[place]))
    .filter((group) => group.length);

  /**
   * Build a snippet around the page's first match.
   * @param {import('./searchPageRecords.js').PageRecord} rec
   * @param {Array<[number, number]>} marks - (position << 1 | span) values of each occurrence's first and last token.
   * @param {(v: number) => number} indexOf
   */
  const snippetOf = (rec, marks, indexOf) => {
    // Runs of leader dots and form blanks are left out of the excerpt.
    /** @type {Array<[number, number]>} */
    const runs = [];
    const text = rec.text.replace(/[._]{4,}/g, (run, offset) => {
      runs.push([offset, run.length]);
      return ' ';
    });
    const cleanOffset = (/** @type {number} */ offset) => {
      let shift = 0;
      for (const [runOffset, runLength] of runs) {
        if (runOffset >= offset) break;
        shift += runLength - 1;
      }
      return offset - shift;
    };
    const ranges = [];
    for (const [a, b] of marks) {
      const i = indexOf(a);
      const j = indexOf(b);
      if (i < 0 || j < 0) continue;
      ranges.push([cleanOffset(rec.charStart[i]), cleanOffset(rec.charEnd[j])]);
    }
    ranges.sort((x, y) => x[0] - y[0]);

    // Either cut moves to the nearest gap between words, unless that gives up the word holding the match or more than the snap allows.
    let start = 0;
    if (ranges.length) {
      const matchStart = ranges[0][0];
      start = -1;
      for (let i = matchStart - 1; i >= Math.max(0, matchStart - SNIPPET_SENTENCE_LOOKBACK) && start < 0; i--) {
        const sentenceEnd = sentenceEndAt(text, i);
        if (sentenceEnd < 0 || sentenceEnd > matchStart) continue;
        start = sentenceEnd;
        while (start < matchStart && /\s/.test(text[start])) start++;
      }
      if (start < 0 && matchStart <= SNIPPET_SENTENCE_LOOKBACK) start = 0;
      if (start < 0) {
        const lead = Math.max(0, matchStart - options.snippetLead);
        start = lead;
        if (lead > 0 && !/\s/.test(text[lead - 1]) && !/\s/.test(text[lead])) while (start < text.length && !/\s/.test(text[start])) start++;
        if (start - lead > SNIPPET_WORD_SNAP || start > matchStart) start = lead;
        else while (start < matchStart && /\s/.test(text[start])) start++;
      }
    }

    const matchEnd = ranges.length ? ranges[0][1] : 0;
    const reach = ranges.length ? matchEnd + options.snippetReach : options.snippetLead + options.snippetReach;
    let end = Math.min(text.length, reach);
    if (end < text.length) {
      if (!/\s/.test(text[end - 1]) && !/\s/.test(text[end])) while (end > matchEnd && !/\s/.test(text[end - 1])) end--;
      if (reach - end > SNIPPET_WORD_SNAP || end <= matchEnd) end = reach;
    }
    while (end > start && /\s/.test(text[end - 1])) end--;

    let last = end - 1;
    while (last >= 0 && CLOSING_MARKS.includes(text[last])) last--;
    return {
      text: text.slice(start, end),
      marks: ranges.filter(([s]) => s < end).map(([s, e]) => [s - start, Math.min(e, end) - start]),
      before: start > 0 && !/\s/.test(text[start - 1]) && !/\s/.test(text[start]),
      after: end < text.length && (last < 0 || sentenceEndAt(text, last) < 0),
    };
  };

  const tierRuns = {
    runs: 0, cancelled: 0, pages: 0, ms: 0,
  };
  /**
   * @param {string} query
   * @param {number} bound
   * @param {boolean} lower
   * @param {{cancelled: boolean, pause?: () => Promise<void>}} [job]
   * @param {?string[]} [hashes] - The documents the answer may hold, or null for every document.
   */
  const answer = async (query, bound, lower, job, hashes = null) => {
    await openIndex();
    await writeBatch();
    const t0 = performance.now();
    /** @type {string[]} */
    const held = [];
    try {
      const segs = [];
      const allowedSet = hashes ? new Set(hashes) : null;
      for (const s of liveSegments()) {
        await acquire(s.name);
        held.push(s.name);
        const { reader, dead } = await readerOf(s);
        segs.push({
          reader,
          dead,
          allowed: allowedSet ? Uint8Array.from(s.docs, (d) => (allowedSet.has(d.hash) ? 1 : 0)) : null,
          pageLength: (/** @type {number} */ ord, /** @type {number} */ page) => reader.docs[ord].pageLengths[page] || 1,
          ingestSeq: (/** @type {number} */ ord) => s.docs[ord].ingestSeq,
        });
      }
      const result = await evaluate(segs, query, {
        bound,
        prefixLastWord: options.prefixLastWord,
        lower,
        rankSpan: options.rankSpan,
        sweepByCost: options.sweepByCost,
        seekCostBytes: options.seekCostBytes,
        tokenizer: indexRules,
        collection: { pages: collection.pages, avgLength: collection.pages ? collection.positions / collection.pages : 1 },
      }, job);
      if (result.cancelled) return null;
      const sweepMs = performance.now() - t0;
      if (!lower) {
        markerSkips += result.skips;
        if (result.plan) {
          planned.queries++;
          for (const [k, v] of Object.entries(result.plan)) planned[/** @type {keyof typeof planned} */ (k)] += v;
        }
      }
      /** @type {Map<string, {hash: string, pages: Array<import('./searchEvaluator.js').Hit>}>} */
      const byDoc = new Map();
      for (const h of result.hits) {
        let d = byDoc.get(h.hash);
        if (!d) {
          d = { hash: h.hash, pages: [] };
          byDoc.set(h.hash, d);
        }
        d.pages.push(h);
      }
      const docs = [...byDoc.values()];
      for (const d of docs) d.pages.sort((a, b) => compareHits(a, b, options.rankSpan));
      docs.sort((a, b) => compareHits(a.pages[0], b.pages[0], options.rankSpan));
      const t1 = performance.now();
      /** @type {Map<import('./searchEvaluator.js').Hit, ?ReturnType<typeof snippetOf>>} */
      const snippets = new Map();
      /** @type {Map<import('./searchEvaluator.js').Hit, ?{dims: {width: number, height: number}, rects: Array<Array<import('./searchPageRecords.js').Box>>}>} */
      const rects = new Map();
      // The results view fetches the other pages' snippets as it shows them.
      await Promise.all(docs.slice(0, options.firstScreenDocs).map(async (d) => {
        await Promise.all(d.pages.slice(0, options.firstScreenPages).map(async (h) => {
          const { rec, boxes } = await readPage(h.hash, h.page);
          if (!rec) {
            snippets.set(h, null);
            return;
          }
          const indexOf = tokenIndexOf(rec);
          snippets.set(h, snippetOf(rec, h.marks, indexOf));
          if (boxes) rects.set(h, { dims: boxes.dims, rects: rectsOf(rec, boxes.boxes, h.marks, indexOf) });
        }));
      }));
      return {
        query,
        terms: result.terms,
        units: result.units,
        quoted: result.quoted,
        matches: result.matches,
        bounded: result.bounded,
        partial: result.partial,
        bound,
        candidates: result.candidates,
        skips: result.skips,
        plan: result.plan,
        docs: docs.map((d) => ({
          hash: d.hash,
          total: d.pages.reduce((sum, h) => sum + (h.tier === 5 ? 1 : h.count), 0),
          pages: d.pages.map((h) => ({
            page: h.page, tier: h.tier, count: h.count, score: h.score, marks: h.marks, snippet: snippets.get(h) ?? null, rects: rects.get(h)?.rects ?? null, dims: rects.get(h)?.dims ?? null,
          })),
        })),
        ms: { sweep: sweepMs, snippets: performance.now() - t1, total: performance.now() - t0 },
        ...(lower ? { found: result.found, exactPages: result.exactPages } : { fallbackTiers: options.fallbackTiers }),
      };
    } finally {
      for (const name of held) release(name);
    }
  };

  /**
   * Documents whose postings are held and not yet written, by hash, in the order they were added.
   * A document's page-record file is written when the document is added, so `records` names a file no manifest lists yet.
   * @type {Map<string, {hash: string, pageCount: number, pageLengths: number[], positions: number, byTerm: Map<string, Map<number, number[]>>, records: string, recordBytes: number}>}
   */
  const batch = new Map();
  let batchedPositions = 0;
  /** @type {Promise<number>} The batch write under way, which the next one waits for. */
  let batchWrite = Promise.resolve(0);
  /**
   * Write the batch as one segment and one manifest.
   * @returns {Promise<number>} The segment's size in bytes, or 0 when no document was held.
   */
  const writeBatch = () => {
    batchWrite = batchWrite.catch(() => 0).then(async () => {
      if (!batch.size) return 0;
      const taken = [...batch.values()];
      batch.clear();
      batchedPositions = 0;
      let recorded = false;
      try {
        const docs = taken.map((d) => {
          const live = findLive(d.hash);
          return { ...d, ingestSeq: live ? live.seg.docs[live.ord].ingestSeq : manifest.nextIngestSeq++ };
        }).sort((a, b) => a.ingestSeq - b.ingestSeq);
        /** @type {Map<string, Array<{key: number, values: number[]}>>} */
        const byTerm = new Map();
        docs.forEach((d, ord) => {
          for (const [term, termPages] of d.byTerm) {
            let entries = byTerm.get(term);
            if (!entries) {
              entries = [];
              byTerm.set(term, entries);
            }
            for (const [page, values] of termPages) entries.push({ key: ord * PAGE_KEY_SPAN + page, values });
          }
        });
        const terms = [...byTerm.keys()].map((term) => ({ term, bytes: utf8Encode(term) })).sort((a, b) => compareBytes(a.bytes, b.bytes));
        const termEntries = function* batchTerms() {
          for (const { term, bytes } of terms) yield { bytes, entries: /** @type {Array<{key: number, values: number[]}>} */ (byTerm.get(term)) };
        };
        const segment = writeSegment(docs.map((d) => ({ hash: d.hash, pageCount: d.pageCount, pageLengths: d.pageLengths })), termEntries(), options.encoding);
        const segName = `seg-${manifest.next++}.bin`;
        await storage.write(segName, segment);
        const oldRecords = docs.map((d) => tombstone(d.hash)).filter(Boolean);
        manifest.segments.push({
          name: segName,
          bytes: segment.length,
          docs: docs.map((d) => ({
            hash: d.hash, pages: d.pageCount, records: d.records, recordBytes: d.recordBytes, ingestSeq: d.ingestSeq,
          })),
          dead: [],
        });
        recorded = true;
        await writeManifest();
        for (const name of oldRecords) await removeFile(/** @type {string} */ (name));
        await readerOf(manifest.segments[manifest.segments.length - 1]);
        await mergeDown();
        recount();
        return segment.length;
      } catch (err) {
        if (!recorded) {
          for (const d of taken) {
            if (batch.has(d.hash)) continue;
            batch.set(d.hash, d);
            batchedPositions += d.positions;
          }
        }
        throw err;
      }
    });
    return batchWrite;
  };

  return {
    options,
    open: openIndex,
    /** Write the documents the engine holds. */
    flush: writeBatch,

    /**
     * Index or replace a document under `hash`.
     * Its page records are written at once and its postings are held in a batch.
     * The batch is written once it holds `batchDocs` documents or `batchPositions` word positions, at `flush`, and before any read of the index.
     * @param {string} hash
     * @param {Iterable<?import('./searchTokenizer.js').PageInput>|AsyncIterable<?import('./searchTokenizer.js').PageInput>} pages - Pages in 0-based order, with null for pages without text.
     * @returns {Promise<{pages: number, positions: number, tokens: number, unpositioned: number, markers: number, segmentBytes: number, recordBytes: number, ms: number}>}
     *   `segmentBytes` is 0 unless this call wrote the batch.
     */
    async addDoc(hash, pages) {
      await openIndex();
      const t0 = performance.now();
      if (!manifest.segments.length) indexRules = { ...options.tokenizer };
      /** @type {Map<string, Map<number, number[]>>} */
      const byTerm = new Map();
      let positions = 0;
      let tokens = 0;
      let unpositioned = 0;
      let markers = 0;
      /** @type {Array<{tokens: ?Uint8Array, boxes: ?Uint8Array}>} */
      const blocks = [];
      /** @type {Array<number>} */
      const pageLengths = [];
      for await (const input of pages) {
        const page = blocks.length;
        if (page + 1 >= PAGE_KEY_SPAN) throw new Error(`A document of more than ${page} pages exceeds the page key span.`);
        const s = tokenizePage(input, indexRules);
        blocks.push(await encodePageBlocks(s, input));
        pageLengths.push(s.positions);
        positions += s.positions;
        tokens += s.terms.length;
        unpositioned += s.unpositioned;
        markers += s.markers.length;
        for (let i = 0; i < s.terms.length; i++) {
          let termPages = byTerm.get(s.terms[i]);
          if (!termPages) {
            termPages = new Map();
            byTerm.set(s.terms[i], termPages);
          }
          let values = termPages.get(page);
          if (!values) {
            values = [];
            termPages.set(page, values);
          }
          values.push((s.pos[i] << 1) | s.span[i]);
        }
        if (s.markers.length) {
          let termPages = byTerm.get(MARKER_TERM);
          if (!termPages) {
            termPages = new Map();
            byTerm.set(MARKER_TERM, termPages);
          }
          termPages.set(page, s.markers.map((p) => p << 1));
        }
      }
      const records = joinPageBlocks(blocks);
      const recordsName = `pr-${manifest.next++}.bin`;
      await storage.write(recordsName, records);
      const replaced = batch.get(hash);
      batchedPositions += positions - (replaced?.positions ?? 0);
      batch.set(hash, {
        hash, pageCount: blocks.length, pageLengths, positions, byTerm, records: recordsName, recordBytes: records.length,
      });
      if (replaced) await removeFile(replaced.records);
      const segmentBytes = batch.size >= options.batchDocs || batchedPositions >= options.batchPositions ? await writeBatch() : 0;
      return {
        pages: blocks.length, positions, tokens, unpositioned, markers, segmentBytes, recordBytes: records.length, ms: performance.now() - t0,
      };
    },

    /** @param {string} hash */
    async removeDoc(hash) {
      await openIndex();
      const held = batch.get(hash);
      if (held) {
        batch.delete(hash);
        batchedPositions -= held.positions;
        await removeFile(held.records);
      }
      const oldRecords = tombstone(hash);
      if (!oldRecords) return;
      await writeManifest();
      await removeFile(oldRecords);
      await mergeDown();
      recount();
    },

    /** @param {string} hash */
    hasDoc(hash) {
      return batch.has(hash) || !!findLive(hash);
    },

    /**
     * Answer a query's exact phrase, with snippets for the first screen.
     * @param {string} query
     * @param {{bound?: number, hashes?: string[]}} [opts] - `hashes` keeps the answer to those documents.
     */
    async query(query, opts = {}) {
      return /** @type {NonNullable<Awaited<ReturnType<typeof answer>>>} */ (await answer(query, opts.bound ?? options.bound, false, undefined, opts.hashes ?? null));
    },

    /**
     * Answer a query's looser kinds, the best `tierBound` pages that hold every unit of the query but not its exact phrase.
     * Null when the job was canceled.
     * @param {string} query
     * @param {{cancelled: boolean, pause?: () => Promise<void>}} [job]
     * @param {{hashes?: string[]}} [opts] - `hashes` keeps the answer to those documents.
     */
    async tiers(query, job, opts = {}) {
      const t0 = performance.now();
      const result = await answer(query, options.tierBound, true, job, opts.hashes ?? null);
      if (!result) tierRuns.cancelled++;
      else {
        tierRuns.runs++;
        tierRuns.pages += result.docs.reduce((sum, d) => sum + d.pages.length, 0);
        tierRuns.ms += performance.now() - t0;
      }
      return result;
    },

    /**
     * @param {string} hash
     * @param {Array<{page: number, marks: Array<[number, number]>}>} pages
     */
    async snippets(hash, pages) {
      await openIndex();
      await writeBatch();
      return Promise.all(pages.map(async (p) => {
        const { rec, boxes } = await readPage(hash, p.page);
        if (!rec) {
          return {
            page: p.page, snippet: null, rects: null, dims: null,
          };
        }
        const indexOf = tokenIndexOf(rec);
        return {
          page: p.page,
          snippet: snippetOf(rec, p.marks, indexOf),
          rects: boxes ? rectsOf(rec, boxes.boxes, p.marks, indexOf) : null,
          dims: boxes ? boxes.dims : null,
        };
      }));
    },

    /**
     * Find a document's matches for a query, ordered by 0-based page index.
     * Each entry in `matches` lists 0-based word indices across the page as indexed.
     * @param {string} hash
     * @param {string} query
     * @param {Array<{page: number, tier: number, count: number, marks: Array<[number, number]>}>} [near] - Fallback-tier hits to include for pages with no exact or prefix match.
     * @returns {Promise<{pages: Array<{page: number, count: number, matches: Array<Array<number>>}>}>}
     */
    async find(hash, query, near = []) {
      await openIndex();
      await writeBatch();
      const live = findLive(hash);
      if (!live) return { pages: [] };
      const { seg } = live;
      await acquire(seg.name);
      /** @type {Awaited<ReturnType<typeof evaluate>>} */
      let result;
      try {
        const { reader, dead } = await readerOf(seg);
        result = await evaluate([{
          reader,
          dead,
          pageLength: (/** @type {number} */ ord, /** @type {number} */ page) => reader.docs[ord].pageLengths[page] || 1,
          ingestSeq: (/** @type {number} */ ord) => seg.docs[ord].ingestSeq,
        }], query, {
          bound: Number.POSITIVE_INFINITY,
          doc: live.ord,
          marksPerPage: Number.POSITIVE_INFINITY,
          prefixLastWord: options.prefixLastWord,
          rankSpan: options.rankSpan,
          sweepByCost: options.sweepByCost,
          seekCostBytes: options.seekCostBytes,
          tokenizer: indexRules,
          collection: { pages: collection.pages, avgLength: collection.pages ? collection.positions / collection.pages : 1 },
        });
      } finally {
        release(seg.name);
      }
      const name = seg.docs[live.ord].records;
      const file = await acquire(name);
      try {
        const listed = new Set(result.hits.map((h) => h.page));
        const wanted = [
          ...result.hits.map((h) => ({
            page: h.page, count: h.count, marks: h.marks, whole: false,
          })),
          ...near.filter((p) => !listed.has(p.page)).map((p) => ({
            page: p.page, count: p.tier === 5 ? 1 : p.count, marks: p.marks, whole: p.tier === 5,
          })),
        ].sort((a, b) => a.page - b.page);
        const pages = [];
        for (const h of wanted) {
          const rec = await readPageRecord(file, h.page);
          if (!rec) continue;
          const groups = wordsOf(rec, h.marks, tokenIndexOf(rec));
          pages.push({ page: h.page, count: h.count, matches: h.whole ? [groups.flat()] : groups });
        }
        return { pages };
      } finally {
        release(name);
      }
    },

    /**
     * The engine's own account of what it holds in memory, and the index's shape.
     * A timing harness outside this repository reads it, so a field the app never reads is still in use.
     */
    stats() {
      let readerBytes = 0;
      let docs = 0;
      let pages = 0;
      let terms = 0;
      for (const [, r] of readers) {
        readerBytes += r.reader.residentBytes;
        terms += r.reader.termCount;
      }
      let bytes = 0;
      let recordBytes = 0;
      /** @type {Record<string, number>} */
      const encodings = {};
      for (const s of liveSegments()) {
        bytes += s.bytes;
        const r = readers.get(s.name);
        if (r) encodings[r.reader.encoding] = (encodings[r.reader.encoding] || 0) + 1;
        for (let i = 0; i < s.docs.length; i++) {
          if (s.dead.includes(i)) continue;
          docs++;
          pages += s.docs[i].pages;
          recordBytes += s.docs[i].recordBytes || 0;
        }
      }
      const chunkHeap = chunks.size * (HEAP_TYPED_ARRAY + HEAP_STRING + 40);
      const mismatch = [...new Set([...Object.keys(indexRules), ...Object.keys(options.tokenizer)])].filter((rule) => indexRules[rule] !== options.tokenizer[rule]);
      return {
        residentBytes: cacheBytes + chunkHeap + readerBytes + manifestBytes,
        cacheBytes,
        dictionaryBytes: readerBytes,
        manifestBytes,
        segments: liveSegments().length,
        generation: manifest.generation,
        heldDocs: batch.size,
        docs,
        pages,
        terms,
        segmentBytes: bytes,
        recordBytes,
        encodings,
        openFiles: open.size,
        pinnedFiles: pins.size,
        reads,
        readBytes,
        markerSkips,
        tokenizer: options.tokenizer,
        indexTokenizer: indexRules,
        tokenizerMismatch: mismatch,
        sweepByCost: options.sweepByCost,
        seekCostBytes: options.seekCostBytes,
        planned: { ...planned },
        tiers: { ...tierRuns, ms: Math.round(tierRuns.ms) },
        settings: Object.fromEntries(Object.entries(options).filter(([name]) => name !== 'tokenizer')),
      };
    },

    async reset() {
      await batchWrite.catch(() => {});
      batch.clear();
      batchedPositions = 0;
      for (const name of [...open.keys()]) closeFile(name);
      readers.clear();
      // A file closed to stay under the cap keeps its bytes cached, and the files written from here on take the same names.
      chunks.clear();
      cacheBytes = 0;
      for (const n of await storage.list()) await storage.remove(n).catch(() => {});
      manifest = {
        generation: 0, next: 1, nextIngestSeq: 0, segments: [],
      };
      manifestBytes = 0;
      indexRules = { ...options.tokenizer };
      recount();
      opened = Promise.resolve();
    },

    /** Write the documents the engine holds, then close its files. */
    async close() {
      if (opened) await writeBatch();
      for (const name of [...open.keys()]) closeFile(name);
      readers.clear();
      chunks.clear();
      cacheBytes = 0;
      opened = null;
    },
  };
};
